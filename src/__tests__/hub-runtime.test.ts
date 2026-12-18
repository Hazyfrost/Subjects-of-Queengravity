/**
 * Slice A runtime tests — hub drivers, quota drivers, task manager, HTTP routes
 * and the runtime factory (Contract v1 §1-§4).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';

import {
  applyThinkingLevel,
  packContextFiles,
  runApiAgentTask,
  ApiAgentError,
} from '../hub/drivers/apiAgent';
import {
  refreshBalanceApiQuota,
  refreshOpenRouterQuota,
  parseRateLimitHeaders,
  computeRateLimitCooldown,
  rateLimitSnapshot,
  RateLimitTracker,
  LocalLedger,
  estimateCostUsd,
  QuotaManager,
} from '../hub/quota';
import { HubStateStore } from '../hub/stateStore';
import { TaskManager, TaskManagerError } from '../hub/taskManager';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import type { ProviderConfig, ProviderModelSpec } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-hub-runtime-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function model(id: string, extra: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id, context_window: 100000, ...extra };
}

function provider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    base_url: 'https://example.invalid/v1',
    api_key_ref: `env:${id.toUpperCase()}_KEY`,
    models: [model(`${id}-model`)],
    ...overrides,
  };
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

describe('hub/drivers/apiAgent — applyThinkingLevel', () => {
  it('model_switch maps off/low/medium/high and falls back sensibly', () => {
    const mapping = { kind: 'model_switch' as const, off: 'm-off', low: 'm-low', high: 'm-high' };
    const body: Record<string, unknown> = {};
    expect(applyThinkingLevel(mapping, 'off', body, 'base')).toBe('m-off');
    expect(applyThinkingLevel(mapping, 'low', body, 'base')).toBe('m-low');
    // medium is undefined -> falls back to high
    expect(applyThinkingLevel(mapping, 'medium', body, 'base')).toBe('m-high');
    expect(applyThinkingLevel(mapping, 'high', body, 'base')).toBe('m-high');
    expect(body).toEqual({});
  });

  it('model_switch without low falls back to off', () => {
    const mapping = { kind: 'model_switch' as const, off: 'm-off', high: 'm-high' };
    expect(applyThinkingLevel(mapping, 'low', {}, 'base')).toBe('m-off');
  });

  it('openai field mapping strips an extra_body. prefix and writes a dot path', () => {
    const mapping = {
      kind: 'field' as const,
      field: 'extra_body.reasoning.effort',
      map: { off: 'none', low: 'low', medium: 'medium', high: 'high' },
    };
    const body: Record<string, unknown> = {};
    const returned = applyThinkingLevel(mapping, 'high', body, 'base-model', 'openai');
    expect(returned).toBe('base-model');
    expect(body).toEqual({ reasoning: { effort: 'high' } });
    expect((body as any).extra_body).toBeUndefined();
  });

  it('openai field mapping preserves an existing nested object', () => {
    const mapping = {
      kind: 'field' as const,
      field: 'reasoning.effort',
      map: { off: 'none', low: 'low', medium: 'medium', high: 'high' },
    };
    const body: Record<string, unknown> = { reasoning: { effort: 'low', keep: true } };
    applyThinkingLevel(mapping, 'medium', body, 'm', 'openai');
    expect(body).toEqual({ reasoning: { effort: 'medium', keep: true } });
  });

  it('google field mapping nests under generationConfig.thinkingConfig.thinkingBudget', () => {
    const mapping = {
      kind: 'field' as const,
      field: 'thinkingConfig.thinkingBudget',
      map: { off: 0, low: 1024, medium: 4096, high: 8192 },
    };
    const body: Record<string, unknown> = { generationConfig: {} };
    applyThinkingLevel(mapping, 'medium', body, 'gemini', 'google');
    expect(body).toEqual({ generationConfig: { thinkingConfig: { thinkingBudget: 4096 } } });
  });

  it('google field mapping does not double-prefix generationConfig', () => {
    const mapping = {
      kind: 'field' as const,
      field: 'generationConfig.thinkingConfig.thinkingBudget',
      map: { off: 0, low: 1024, medium: 4096, high: 8192 },
    };
    const body: Record<string, unknown> = {};
    applyThinkingLevel(mapping, 'low', body, 'gemini', 'google');
    expect(body).toEqual({ generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } });
  });

  it('none / undefined mappings leave the body and model untouched', () => {
    const body: Record<string, unknown> = { a: 1 };
    expect(applyThinkingLevel(undefined, 'high', body, 'm')).toBe('m');
    expect(applyThinkingLevel({ kind: 'none' }, 'high', body, 'm')).toBe('m');
    expect(body).toEqual({ a: 1 });
  });

  it('field mapping with a missing level value is a no-op', () => {
    const mapping = { kind: 'field' as const, field: 'reasoning_effort', map: { off: 'none' } as any };
    const body: Record<string, unknown> = {};
    expect(applyThinkingLevel(mapping, 'high', body, 'm')).toBe('m');
    expect(body).toEqual({});
  });
});

describe('hub/drivers/apiAgent — packContextFiles', () => {
  let root: string;

  beforeEach(() => {
    root = makeTempDir('agy-pack-');
  });

  it('returns an empty string for undefined/empty file lists', () => {
    expect(packContextFiles(undefined, { cwd: root })).toBe('');
    expect(packContextFiles([], { cwd: root })).toBe('');
  });

  it('packs cwd-bound text files with relative headers', () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'const a = 1;\n', 'utf8');
    const packed = packContextFiles(['src/a.ts'], { cwd: root });
    expect(packed).toContain('--- src/a.ts ---');
    expect(packed).toContain('const a = 1;');
  });

  it('rejects .. traversal escaping the cwd', () => {
    const outside = makeTempDir('agy-outside-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope', 'utf8');
    const packed = packContextFiles([path.join('..', path.basename(outside), 'secret.txt')], { cwd: root });
    expect(packed).toBe('');
    expect(packed).not.toContain('nope');
  });

  it('rejects .env, key-like names and secrets/ directories', () => {
    fs.writeFileSync(path.join(root, '.env'), 'TOKEN=abc', 'utf8');
    fs.writeFileSync(path.join(root, 'api.key'), 'k', 'utf8');
    fs.mkdirSync(path.join(root, 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'secrets', 'note.md'), 'hidden', 'utf8');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'ok.md'), 'visible', 'utf8');

    const packed = packContextFiles(['.env', 'api.key', 'secrets/note.md', 'src/ok.md'], { cwd: root });
    expect(packed).not.toContain('TOKEN=abc');
    expect(packed).not.toContain('hidden');
    expect(packed).toContain('visible');
  });

  it('rejects binary extensions and NUL-containing files', () => {
    fs.writeFileSync(path.join(root, 'logo.png'), 'not-really', 'utf8');
    fs.writeFileSync(path.join(root, 'blob.txt'), Buffer.from([0x41, 0x00, 0x42]));
    fs.writeFileSync(path.join(root, 'fine.txt'), 'fine', 'utf8');
    const packed = packContextFiles(['logo.png', 'blob.txt', 'fine.txt'], { cwd: root });
    expect(packed).not.toContain('not-really');
    expect(packed).toContain('fine');
  });

  it('skips missing files and directories silently', () => {
    fs.mkdirSync(path.join(root, 'dir'), { recursive: true });
    expect(packContextFiles(['missing.txt', 'dir'], { cwd: root })).toBe('');
  });

  it('honours the maxBytes cap', () => {
    fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(500), 'utf8');
    const packed = packContextFiles(['big.txt'], { cwd: root, maxBytes: 10 });
    expect(packed.length).toBeLessThan(200);
    expect(packed).toContain('--- big.txt ---');
  });
});

describe('hub/drivers/apiAgent — runApiAgentTask', () => {
  const API_KEY = 'sk-super-secret-key';

  it('throws a config error when base_url is missing', async () => {
    const p = provider('alpha', { base_url: undefined });
    await expect(
      runApiAgentTask({ provider: p, model: p.models[0], apiKey: API_KEY, prompt: 'hi' }),
    ).rejects.toMatchObject({ code: 'config' });
  });

  it('openai: posts to /chat/completions with a Bearer header and parses text + usage', async () => {
    const p = provider('alpha', { base_url: 'https://api.example/v1' });
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse(
        {
          choices: [{ message: { content: 'hello openai' } }],
          usage: {
            prompt_tokens: 11,
            completion_tokens: 7,
            prompt_tokens_details: { cached_tokens: 3 },
            completion_tokens_details: { reasoning_tokens: 2 },
          },
        },
        { headers: { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '99' } },
      ),
    );
    const result = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      context: 'ctx',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.text).toBe('hello openai');
    expect(result.model).toBe('alpha-model');
    expect(result.usage).toEqual({ input: 11, output: 7, cached: 3, reasoning: 2 });
    expect(result.rateLimit).toEqual({
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '99',
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${API_KEY}`);
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('alpha-model');
    expect(body.messages[0].content).toBe('ctx\n\nhi');
  });

  it('anthropic: posts to /v1/messages with x-api-key and joins text parts', async () => {
    const p = provider('beta', { api_format: 'anthropic', base_url: 'https://api.example' });
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        content: [
          { type: 'text', text: 'part-a ' },
          { type: 'tool_use', id: 'x' },
          { type: 'text', text: 'part-b' },
        ],
        usage: { input_tokens: 5, output_tokens: 9, cache_read_input_tokens: 4 },
      }),
    );
    const result = await runApiAgentTask({
      provider: p,
      model: model('claude-x'),
      apiKey: API_KEY,
      prompt: 'hi',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.text).toBe('part-a part-b');
    expect(result.usage).toEqual({ input: 5, output: 9, cached: 4 });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example/v1/messages');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe(API_KEY);
    expect(headers['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(init.body as string);
    expect(body.max_tokens).toBe(4096);
  });

  it('google: posts to :generateContent with x-goog-api-key and parses usageMetadata', async () => {
    const p = provider('gamma', { api_format: 'google', base_url: 'https://gen.example' });
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        candidates: [{ content: { parts: [{ text: 'gem' }, { text: 'ini' }] } }],
        usageMetadata: {
          promptTokenCount: 8,
          candidatesTokenCount: 6,
          cachedContentTokenCount: 1,
          thoughtsTokenCount: 2,
        },
      }),
    );
    const result = await runApiAgentTask({
      provider: p,
      model: model('gemini-2.5-flash'),
      apiKey: API_KEY,
      prompt: 'hi',
      thinkingLevel: 'high',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.text).toBe('gemini');
    expect(result.usage).toEqual({ input: 8, output: 6, cached: 1, reasoning: 2 });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gen.example/v1beta/models/gemini-2.5-flash:generateContent');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(API_KEY);
  });

  it('applies thinking mapping to the outgoing body and switches the model', async () => {
    const p = provider('alpha', {
      base_url: 'https://api.example/v1',
      thinking_mapping: { kind: 'model_switch', off: 'a-off', high: 'a-high' },
    });
    const fetchMock = vi.fn(async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    const result = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      thinkingLevel: 'high',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.model).toBe('a-high');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string).model).toBe('a-high');
  });

  it('classifies 429 as rate_limit with retryAfterSec and never leaks the key', async () => {
    const p = provider('alpha');
    const fetchMock = vi.fn(async () =>
      new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } }),
    );
    const error = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      fetch: fetchMock as unknown as typeof fetch,
    }).catch((e) => e as ApiAgentError);

    expect(error).toBeInstanceOf(ApiAgentError);
    expect(error.code).toBe('rate_limit');
    expect(error.status).toBe(429);
    expect(error.retryAfterSec).toBe(5);
    expect(error.message).not.toContain(API_KEY);
    expect(JSON.stringify({ message: error.message, code: error.code })).not.toContain(API_KEY);
  });

  it('classifies 503 as http and 402 as quota_exhausted, 413 as context', async () => {
    const p = provider('alpha');
    for (const [status, code] of [
      [503, 'http'],
      [402, 'quota_exhausted'],
      [413, 'context'],
      [408, 'timeout'],
    ] as const) {
      const fetchMock = vi.fn(async () => new Response('boom', { status }));
      const error = await runApiAgentTask({
        provider: p,
        model: p.models[0],
        apiKey: API_KEY,
        prompt: 'hi',
        fetch: fetchMock as unknown as typeof fetch,
      }).catch((e) => e as ApiAgentError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).not.toContain(API_KEY);
    }
  });

  it('classifies an aborted fetch caused by the timeout as timeout', async () => {
    const p = provider('alpha');
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const error = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      timeoutMs: 10,
      fetch: fetchMock as unknown as typeof fetch,
    }).catch((e) => e as ApiAgentError);
    expect(error.code).toBe('timeout');
    expect(error.message).not.toContain(API_KEY);
  });

  it('classifies a network failure as network without leaking the key', async () => {
    const p = provider('alpha');
    const fetchMock = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1:443');
    });
    const error = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      fetch: fetchMock as unknown as typeof fetch,
    }).catch((e) => e as ApiAgentError);
    expect(error.code).toBe('network');
    expect(error.message).not.toContain(API_KEY);
  });

  it('rejects immediately when the caller signal is already aborted', async () => {
    const p = provider('alpha');
    const controller = new AbortController();
    controller.abort();
    const error = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      signal: controller.signal,
      fetch: (async () => jsonResponse({})) as unknown as typeof fetch,
    }).catch((e) => e as ApiAgentError);
    expect(error.code).toBe('aborted');
  });

  it('throws http for a non-JSON 200 response', async () => {
    const p = provider('alpha');
    const fetchMock = vi.fn(async () => new Response('not json', { status: 200 }));
    const error = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      fetch: fetchMock as unknown as typeof fetch,
    }).catch((e) => e as ApiAgentError);
    expect(error.code).toBe('http');
  });

  it('omits usage and rateLimit when the provider sends neither', async () => {
    const p = provider('alpha');
    const fetchMock = vi.fn(async () => jsonResponse({ choices: [{ message: { content: 'x' } }] }));
    const result = await runApiAgentTask({
      provider: p,
      model: p.models[0],
      apiKey: API_KEY,
      prompt: 'hi',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(result.usage).toBeUndefined();
    expect(result.rateLimit).toBeUndefined();
  });
});

describe('hub/quota — balanceApi', () => {
  it('OpenRouter: reads /credits and prefers /key limit_remaining', async () => {
    const p = provider('openrouter_free', { quota_driver: 'balance_api' });
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.endsWith('/credits')) {
        return { status: 200, body: JSON.stringify({ data: { total_credits: 10, total_usage: 2 } }) };
      }
      return {
        status: 200,
        body: JSON.stringify({ data: { limit_remaining: 4.5, currency: 'EUR' } }),
      };
    });
    const snap = await refreshOpenRouterQuota(p, 'sk-or', fetchImpl as never);
    expect(calls).toEqual([
      'https://openrouter.ai/api/v1/credits',
      'https://openrouter.ai/api/v1/key',
    ]);
    expect(snap.balance).toBe(4.5);
    expect(snap.currency).toBe('EUR');
    expect(snap.status).toBe('ok');
    expect(snap.source).toBe('openrouter');
    expect(JSON.stringify(snap)).not.toContain('sk-or');
  });

  it('OpenRouter: derives balance from credits when /key fails', async () => {
    const p = provider('openrouter_free');
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/credits')) {
        return { status: 200, body: JSON.stringify({ data: { total_credits: 10, total_usage: 3.25 } }) };
      }
      throw new Error('boom');
    });
    const snap = await refreshOpenRouterQuota(p, 'sk-or', fetchImpl as never);
    expect(snap.balance).toBe(6.75);
    expect(snap.status).toBe('ok');
  });

  it('OpenRouter: unconfigured without a key, warn when both endpoints fail', async () => {
    const p = provider('openrouter_free');
    expect((await refreshOpenRouterQuota(p, undefined, (async () => ({ status: 200, body: '{}' })) as never)).status).toBe(
      'unconfigured',
    );
    const failing = vi.fn(async () => {
      throw new Error('offline');
    });
    const snap = await refreshOpenRouterQuota(p, 'sk-or', failing as never);
    expect(snap.status).toBe('warn');
    expect(snap.balance).toBeUndefined();
  });

  it('refreshBalanceApiQuota routes openrouter_free and reports generic providers', async () => {
    const or = provider('openrouter_free');
    const fetchImpl = vi.fn(async () => ({ status: 200, body: JSON.stringify({ data: { total_credits: 1 } }) }));
    expect((await refreshBalanceApiQuota(or, 'k', fetchImpl as never)).source).toBe('openrouter');

    const generic = provider('zhipu', { quota_driver: 'balance_api' });
    expect((await refreshBalanceApiQuota(generic, 'k', fetchImpl as never)).status).toBe('ok');
    expect((await refreshBalanceApiQuota(generic, undefined, fetchImpl as never)).status).toBe('unconfigured');
  });
});

describe('hub/quota — rateLimit', () => {
  it('parses x-ratelimit-* and retry-after headers', () => {
    const now = Date.parse('2025-01-01T00:00:00.000Z');
    const parsed = parseRateLimitHeaders(
      {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '20',
        'x-ratelimit-reset-requests': '30',
        'retry-after': '5',
      },
      now,
    );
    expect(parsed.limit).toBe(100);
    expect(parsed.remaining).toBe(20);
    expect(parsed.resetAt).toBe(now + 30_000);
    expect(parsed.retryAfterSec).toBe(5);
  });

  it('supports generic header names, array values and HTTP-date resets', () => {
    const now = Date.parse('2025-01-01T00:00:00.000Z');
    const parsed = parseRateLimitHeaders(
      {
        'x-ratelimit-limit': ['7'],
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': 'Wed, 01 Jan 2025 01:00:00 GMT',
      },
      now,
    );
    expect(parsed.limit).toBe(7);
    expect(parsed.remaining).toBe(0);
    expect(parsed.resetAt).toBe(Date.parse('2025-01-01T01:00:00.000Z'));
  });

  it('cooldown uses retry-after, defaults to 60s, and rolls to UTC midnight when exhausted', () => {
    const now = Date.parse('2025-01-01T23:00:00.000Z');
    expect(computeRateLimitCooldown({ retryAfterSec: 5 }, now)).toMatchObject({
      reason: 'rate_limit',
      retryAfterSec: 5,
      until: new Date(now + 5000).toISOString(),
    });
    expect(computeRateLimitCooldown({}, now)).toMatchObject({ reason: 'rate_limit', retryAfterSec: 60 });

    const daily = computeRateLimitCooldown({ remaining: 0 }, now);
    expect(daily.reason).toBe('daily_limit');
    expect(daily.until).toBe('2025-01-02T00:00:00.000Z');
    expect(daily.retryAfterSec).toBe(3600);
  });

  it('rateLimitSnapshot derives remaining from limit minus usage and flags cooldown', () => {
    const p = provider('alpha');
    const ok = rateLimitSnapshot(p, { limit: 10 }, 3);
    expect(ok.remainingToday).toBe(7);
    expect(ok.dailyLimit).toBe(10);
    expect(ok.status).toBe('ok');

    const warn = rateLimitSnapshot(p, { limit: 10, remaining: 3 }, 0);
    expect(warn.status).toBe('warn');

    const out = rateLimitSnapshot(p, { limit: 10, remaining: 0 }, 0);
    expect(out.status).toBe('cooldown');
    expect(out.cooldownReason).toBe('daily_limit');
    expect(out.cooldownUntil).toBeTruthy();
  });

  it('RateLimitTracker counts per UTC day and rolls over', () => {
    let now = Date.parse('2025-01-01T23:59:00.000Z');
    const tracker = new RateLimitTracker(() => now);
    expect(tracker.record('alpha')).toBe(1);
    expect(tracker.record('alpha')).toBe(2);
    expect(tracker.countToday('alpha')).toBe(2);
    expect(tracker.countToday('beta')).toBe(0);
    now = Date.parse('2025-01-02T00:01:00.000Z');
    expect(tracker.countToday('alpha')).toBe(0);
    expect(tracker.record('alpha')).toBe(1);
  });
});

describe('hub/quota — localLedger', () => {
  it('estimateCostUsd uses price_per_1m_in/out', () => {
    expect(estimateCostUsd(model('m', { price_per_1m_in: 2, price_per_1m_out: 10 }), 1_000_000, 500_000)).toBeCloseTo(7, 10);
    expect(estimateCostUsd(model('m'), 1000, 1000)).toBe(0);
  });

  it('records USD spend atomically into ledger.json and reloads it', () => {
    const hubDir = makeTempDir('agy-ledger-');
    const now = Date.parse('2025-01-01T12:00:00.000Z');
    const ledger = new LocalLedger(hubDir, () => now);
    const m = model('m', { price_per_1m_in: 1_000_000, price_per_1m_out: 2_000_000 });
    const entry = ledger.record('alpha', m, 1, 1);
    expect(entry.spentTodayUsd).toBeCloseTo(3, 10);
    expect(entry.requests).toBe(1);

    const file = path.join(hubDir, 'ledger.json');
    expect(fs.existsSync(file)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.version).toBe(1);
    expect(parsed.providers.alpha.spentMonthUsd).toBeCloseTo(3, 10);
    expect(fs.readdirSync(hubDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    const reloaded = new LocalLedger(hubDir, () => now);
    expect(reloaded.entry('alpha').spentTodayUsd).toBeCloseTo(3, 10);
  });

  it('rolls daily/monthly totals and flags budgetWarnUsd', () => {
    const hubDir = makeTempDir('agy-ledger-');
    let now = Date.parse('2025-01-31T23:00:00.000Z');
    const ledger = new LocalLedger(hubDir, () => now);
    const m = model('m', { price_per_1m_in: 1_000_000, price_per_1m_out: 0 });
    ledger.record('alpha', m, 1, 0); // $1
    const p = provider('alpha', { quota_driver: 'local_ledger' });
    expect(ledger.snapshot(p, 0.5).status).toBe('warn');
    expect(ledger.snapshot(p, 5).status).toBe('ok');
    expect(ledger.snapshot(p, 0.5).budgetWarnUsd).toBe(0.5);

    now = Date.parse('2025-02-01T00:10:00.000Z');
    expect(ledger.entry('alpha').spentTodayUsd).toBe(0);
    expect(ledger.entry('alpha').spentMonthUsd).toBe(0);
  });
});

function seedHubConfigs(
  dataDir: string,
  providers: ProviderConfig[],
  tiers: Record<string, unknown>,
): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }),
    'utf8',
  );
  fs.writeFileSync(path.join(hubDir, 'tiers.json'), JSON.stringify({ version: 1, tiers }), 'utf8');
}

function newStore(dataDir: string, options: Record<string, unknown> = {}): HubStateStore {
  return new HubStateStore({
    dataDir,
    watch: false,
    cliReady: false,
    env: {} as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
    ...options,
  } as never);
}

describe('hub/quota — QuotaManager', () => {
  it('updates store quotas for rate_limit and local_ledger providers', async () => {
    const dataDir = makeTempDir('agy-quota-');
    seedHubConfigs(
      dataDir,
      [
        provider('alpha', { quota_driver: 'rate_limit' }),
        provider('beta', { quota_driver: 'local_ledger' }),
      ],
      { t: { label: 't', chain: ['alpha', 'beta'], fallback_on: ['429'] } },
    );
    const store = newStore(dataDir, { env: { ALPHA_KEY: 'k', BETA_KEY: 'k' } as NodeJS.ProcessEnv });
    const now = Date.parse('2025-01-01T00:00:00.000Z');
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub'), now: () => now });

    const rateSnap = await quota.refreshProvider('alpha');
    expect(rateSnap.driver).toBe('rate_limit');
    expect(store.getState().quotas.alpha).toEqual(rateSnap);

    quota.recordUsage('alpha', model('alpha-model'), 10, 10);
    expect(store.getState().quotas.alpha.remainingToday).toBeUndefined();

    quota.recordUsage('beta', model('beta-model', { price_per_1m_in: 1_000_000 }), 1, 0);
    expect(store.getState().quotas.beta.spentMonthUsd).toBeCloseTo(1, 6);

    const ledgerSnap = await quota.refreshProvider('beta');
    expect(ledgerSnap.driver).toBe('local_ledger');
    expect(store.getState().quotas.beta.source).toBe('local_ledger');
  });

  it('applyRateLimitResponse sets a cooldown entry and updates the snapshot', () => {
    const dataDir = makeTempDir('agy-quota-');
    seedHubConfigs(
      dataDir,
      [provider('alpha', { quota_driver: 'rate_limit' })],
      { t: { label: 't', chain: ['alpha'], fallback_on: ['429'] } },
    );
    const store = newStore(dataDir, { env: { ALPHA_KEY: 'k' } as NodeJS.ProcessEnv });
    const now = Date.parse('2025-01-01T23:00:00.000Z');
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub'), now: () => now });

    quota.applyRateLimitResponse('alpha', {
      'x-ratelimit-limit-requests': '10',
      'x-ratelimit-remaining-requests': '0',
    });
    const cooldown = store.getState().cooldowns['alpha:*'];
    expect(cooldown.reason).toBe('daily_limit');
    expect(cooldown.until).toBe('2025-01-02T00:00:00.000Z');
    expect(store.getState().quotas.alpha.status).toBe('cooldown');
  });

  it('marks unknown providers unconfigured and refreshAll isolates failures', async () => {
    const dataDir = makeTempDir('agy-quota-');
    seedHubConfigs(
      dataDir,
      [provider('alpha', { quota_driver: 'balance_api' })],
      { t: { label: 't', chain: ['alpha'], fallback_on: ['429'] } },
    );
    const store = newStore(dataDir, { env: { ALPHA_KEY: 'k' } as NodeJS.ProcessEnv });
    const quota = new QuotaManager({
      store,
      hubDir: path.join(dataDir, 'hub'),
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as never,
    });

    const missing = await quota.refreshProvider('nope');
    expect(missing.status).toBe('unconfigured');
    expect(store.getState().quotas.nope.driver).toBe('unknown');

    await expect(quota.refreshAll()).resolves.toBeInstanceOf(Array);
  });

  it('never fabricates WorkBuddy quota: unconfigured unless enabled + source set', () => {
    const dataDir = makeTempDir('agy-quota-');
    const wb = provider('workbuddy', {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      api_key_ref: undefined,
      models: [model('workbuddy-default')],
    });
    seedHubConfigs(dataDir, [wb], { t: { label: 't', chain: ['workbuddy'], fallback_on: ['429'] } });
    const store = newStore(dataDir);
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });

    const unconfigured = quota.workbuddySnapshot(wb);
    expect(unconfigured.status).toBe('unconfigured');
    expect(unconfigured.source).toBe('unconfigured');
    expect(unconfigured.balance).toBeUndefined();

    store.setWorkbuddyConfig({
      enabled: true,
      quotaSource: 'local_ledger',
      activeTaskSpentCredits: 5,
      creditFuseLimit: 10,
      expiringSoon: [{ amount: 3, daysLeft: 2 }],
    });
    const ok = quota.workbuddySnapshot(wb);
    expect(ok.status).toBe('ok');
    expect(ok.source).toBe('local_ledger');
    expect(ok.spentMonthUsd).toBe(5);
    expect(ok.budgetWarnUsd).toBe(10);
    expect(ok.expiringSoon).toEqual([{ amount: 3, daysLeft: 2 }]);

    store.setWorkbuddyConfig({ activeTaskSpentCredits: 20 });
    expect(quota.workbuddySnapshot(wb).status).toBe('warn');
  });
});

function newTaskManager(dataDir: string, fetchImpl: typeof fetch, cliReady = false) {
  const store = newStore(dataDir, {
    cliReady,
    env: { ALPHA_KEY: 'sk-alpha', BETA_KEY: 'sk-beta' } as NodeJS.ProcessEnv,
  });
  const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
  const tasks = new TaskManager({
    store,
    quota,
    cliReady,
    resolveDeps: { env: { ALPHA_KEY: 'sk-alpha', BETA_KEY: 'sk-beta' } as NodeJS.ProcessEnv },
    fetch: fetchImpl,
  });
  return { store, quota, tasks };
}

function twoProviderHub(dataDir: string): void {
  seedHubConfigs(
    dataDir,
    [
      provider('alpha', { base_url: 'https://alpha.invalid/v1' }),
      provider('beta', { base_url: 'https://beta.invalid/v1' }),
    ],
    {
      duo: {
        label: 'Duo',
        chain: ['alpha', 'beta'],
        fallback_on: ['rate_limit', 'error', 'timeout', 'quota', 'context'],
      },
    },
  );
}

describe('hub/taskManager — fallback execution', () => {
  it('falls back to the second provider on a 429 and returns a subagent_meta footer', async () => {
    const dataDir = makeTempDir('agy-task-');
    twoProviderHub(dataDir);
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      seen.push(url);
      if (url.includes('alpha.invalid')) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
      }
      return jsonResponse({
        choices: [{ message: { content: 'from beta' } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      });
    });
    const { store, tasks } = newTaskManager(dataDir, fetchImpl as unknown as typeof fetch);

    const result = await tasks.runOffload({ prompt: 'hello', tier: 'duo' });
    expect(result.provider).toBe('beta');
    expect(result.text).toBe('from beta');
    expect(result.metaLine).toContain('[subagent_meta:');
    expect(result.metaLine).toContain('provider="beta"');
    expect(result.tokens).toEqual({ input: 4, output: 2 });
    expect(seen[0]).toContain('alpha.invalid');

    const snapshot = store.getState().tasks.find((t) => t.taskId === result.taskId)!;
    expect(snapshot.status).toBe('completed');
    expect(snapshot.provider).toBe('beta');
    expect(store.getState().cooldowns['alpha:alpha-model']).toBeDefined();
    expect(snapshot.logs.join('\n')).toContain('fallback: alpha:alpha-model -> beta:beta-model');
  });

  it('throws NO_CANDIDATES when no provider in the chain is configured', async () => {
    const dataDir = makeTempDir('agy-task-');
    twoProviderHub(dataDir);
    const store = newStore(dataDir, { env: {} as NodeJS.ProcessEnv });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    const tasks = new TaskManager({ store, quota, resolveDeps: { env: {} as NodeJS.ProcessEnv } });
    await expect(tasks.runOffload({ prompt: 'x', tier: 'duo' })).rejects.toMatchObject({
      code: 'NO_CANDIDATES',
    });
  });

  it('throws CLI_NOT_CONFIGURED when targeting an unavailable WorkBuddy CLI', async () => {
    const dataDir = makeTempDir('agy-task-');
    seedHubConfigs(
      dataDir,
      [
        provider('workbuddy', {
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          api_key_ref: undefined,
          models: [model('workbuddy-default')],
        }),
      ],
      { wb: { label: 'wb', chain: ['workbuddy'], fallback_on: ['429'] } },
    );
    const { tasks } = newTaskManager(dataDir, (async () => jsonResponse({})) as unknown as typeof fetch);
    const error = await tasks.runDelegate({ prompt: 'x', engine: 'workbuddy' }).catch((e) => e);
    expect(error).toBeInstanceOf(TaskManagerError);
    expect((error as TaskManagerError).code).toBe('CLI_NOT_CONFIGURED');
    expect((error as Error).message).toContain('CLI_NOT_CONFIGURED');
  });

  it('abortTask synchronously marks the snapshot aborted and aborts the controller', async () => {
    const dataDir = makeTempDir('agy-task-');
    twoProviderHub(dataDir);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      await gate;
      if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return jsonResponse({ choices: [{ message: { content: 'late' } }] });
    });
    const { store, tasks } = newTaskManager(dataDir, fetchImpl as unknown as typeof fetch);

    const pending = tasks.runOffload({ prompt: 'hello', tier: 'duo' });
    await vi.waitFor(() => {
      expect(store.getState().tasks.some((t) => t.status === 'running')).toBe(true);
    });
    const running = store.getState().tasks.find((t) => t.status === 'running')!;

    const abortResult = tasks.abortTask(running.taskId);
    expect(abortResult).toEqual({ ok: true, taskId: running.taskId, status: 'aborted' });
    // synchronous: state must already be aborted before awaiting anything
    expect(store.getState().tasks.find((t) => t.taskId === running.taskId)!.status).toBe('aborted');

    release?.();
    await expect(pending).rejects.toBeDefined();
    expect(store.getState().tasks.find((t) => t.taskId === running.taskId)!.status).toBe('aborted');
  });

  it('abortTask reports unknown / non-running tasks without throwing', () => {
    const dataDir = makeTempDir('agy-task-');
    twoProviderHub(dataDir);
    const { store, tasks } = newTaskManager(dataDir, (async () => jsonResponse({})) as unknown as typeof fetch);
    expect(tasks.abortTask('missing')).toEqual({ ok: false, taskId: 'missing', status: 'unknown' });

    store.upsertTask({
      taskId: 'done',
      tool: 'offload_fast_task',
      status: 'completed',
      startedAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      logs: [],
    });
    expect(tasks.abortTask('done')).toEqual({ ok: false, taskId: 'done', status: 'completed' });
  });
});

function request(
  port: number,
  options: {
    method?: string;
    path: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openSse(port: number, token: string): { req: http.ClientRequest; events: string[]; waitFor: (name: string) => Promise<void> } {
  const events: string[] = [];
  const waiters: Array<{ name: string; resolve: () => void }> = [];
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'GET',
    path: '/_hub/events',
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
  });
  req.on('response', (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event: ')) events.push(line.slice(7).trim());
      }
      for (const waiter of [...waiters]) {
        if (events.includes(waiter.name)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve();
        }
      }
    });
  });
  req.on('error', () => undefined);
  req.end();

  return {
    req,
    events,
    waitFor: (name: string) =>
      new Promise<void>((resolve, reject) => {
        if (events.includes(name)) return resolve();
        waiters.push({ name, resolve });
        setTimeout(() => reject(new Error(`timeout waiting for SSE event "${name}" (saw: ${events.join(',')})`)), 8000);
      }),
  };
}

describe('hub/index + hub/httpRoutes — loopback runtime', () => {
  let runtime: HubRuntime | null = null;
  let dataDir: string;

  async function boot(fetchImpl?: typeof fetch, cliReady = false): Promise<HubRuntime> {
    dataDir = makeTempDir('agy-runtime-');
    twoProviderHub(dataDir);
    runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady,
      watch: false,
      env: { ALPHA_KEY: 'sk-alpha', BETA_KEY: 'sk-beta' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
      ...(fetchImpl ? { onStateBroadcast: () => undefined } : {}),
    });
    if (fetchImpl) {
      (runtime.tasks as unknown as { fetchImpl?: typeof fetch }).fetchImpl = fetchImpl;
    }
    return runtime;
  }

  afterEach(async () => {
    if (runtime) {
      await runtime.stop();
      runtime = null;
    }
  });

  it('writes runtime.json on boot and removes it on stop', async () => {
    const rt = await boot();
    const file = path.join(dataDir, 'hub', 'runtime.json');
    expect(fs.existsSync(file)).toBe(true);
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(info.version).toBe(1);
    expect(info.port).toBe(rt.port);
    expect(info.instance).toBe(rt.instance);
    expect(info.token).toBe(rt.token);
    expect(rt.token).toMatch(/^[0-9a-f]{64}$/);

    await rt.stop();
    runtime = null;
    expect(fs.existsSync(file)).toBe(false);
  });

  it('rejects any request carrying an Origin header with 403', async () => {
    const rt = await boot();
    const res = await request(rt.port, {
      path: '/_hub/health',
      token: rt.token,
      headers: { origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'origin_not_allowed' });
  });

  it('requires a Bearer token: missing and wrong both return 401', async () => {
    const rt = await boot();
    const missing = await request(rt.port, { path: '/_hub/health' });
    expect(missing.status).toBe(401);
    expect(JSON.parse(missing.body).error).toBe('unauthorized');

    const wrong = await request(rt.port, { path: '/_hub/health', token: 'nope' });
    expect(wrong.status).toBe(401);

    const malformed = await request(rt.port, { path: '/_hub/health', headers: { authorization: rt.token } });
    expect(malformed.status).toBe(401);
  });

  it('GET /_hub/health and /_hub/state return 200 with contract payloads', async () => {
    const rt = await boot();
    const health = await request(rt.port, { path: '/_hub/health', token: rt.token });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true, instance: rt.instance, version: 1 });

    const state = await request(rt.port, { path: '/_hub/state', token: rt.token });
    expect(state.status).toBe(200);
    const snapshot = JSON.parse(state.body);
    expect(snapshot.version).toBe(1);
    expect(snapshot.state.version).toBe(1);
    expect(Array.isArray(snapshot.providers)).toBe(true);
    expect(typeof snapshot.cliReady).toBe('boolean');
    expect(state.body).not.toContain('sk-alpha');
    expect(state.body).not.toContain(rt.token);
  });

  it('GET /_hub/events streams ready then schema_dirty on setRouting', async () => {
    const rt = await boot();
    const sse = openSse(rt.port, rt.token);
    await sse.waitFor('ready');
    rt.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'duo' });
    await sse.waitFor('schema_dirty');
    expect(sse.events).toContain('ready');
    expect(sse.events).toContain('schema_dirty');
    sse.req.destroy();
  });

  it('POST /_hub/offload falls back from a 429 provider and returns [subagent_meta: ...]', async () => {
    const dataDirLocal = makeTempDir('agy-runtime-offload-');
    twoProviderHub(dataDirLocal);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('alpha.invalid')) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
      }
      return jsonResponse({
        choices: [{ message: { content: 'beta answer' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      });
    });
    const rt = await createHubRuntime({
      dataDir: dataDirLocal,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: { ALPHA_KEY: 'sk-alpha', BETA_KEY: 'sk-beta' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtime = rt;
    (rt.tasks as unknown as { fetchImpl?: typeof fetch }).fetchImpl = fetchImpl as unknown as typeof fetch;

    const res = await request(rt.port, {
      method: 'POST',
      path: '/_hub/offload',
      token: rt.token,
      body: { prompt: 'hi', tier: 'duo' },
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.provider).toBe('beta');
    expect(body.text).toBe('beta answer');
    expect(body.metaLine).toContain('[subagent_meta:');
    expect(body.metaLine).toContain('provider="beta"');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(res.body).not.toContain('sk-alpha');
  });

  it('POST /_hub/delegate to unconfigured workbuddy returns CLI_NOT_CONFIGURED', async () => {
    const dataDirLocal = makeTempDir('agy-runtime-delegate-');
    seedHubConfigs(
      dataDirLocal,
      [
        provider('workbuddy', {
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          api_key_ref: undefined,
          models: [model('workbuddy-default')],
        }),
      ],
      { wb: { label: 'wb', chain: ['workbuddy'], fallback_on: ['429'] } },
    );
    const rt = await createHubRuntime({
      dataDir: dataDirLocal,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtime = rt;

    const res = await request(rt.port, {
      method: 'POST',
      path: '/_hub/delegate',
      token: rt.token,
      body: { prompt: 'do heavy work', engine: 'workbuddy' },
    });
    expect(res.status).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(false);
    expect(body.code).toBe('CLI_NOT_CONFIGURED');
    expect(body.error).toContain('CLI_NOT_CONFIGURED');
  });

  it('POST /_hub/abort synchronously marks a running task aborted', async () => {
    const dataDirLocal = makeTempDir('agy-runtime-abort-');
    twoProviderHub(dataDirLocal);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      await gate;
      if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return jsonResponse({ choices: [{ message: { content: 'late' } }] });
    });
    const rt = await createHubRuntime({
      dataDir: dataDirLocal,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: { ALPHA_KEY: 'sk-alpha', BETA_KEY: 'sk-beta' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtime = rt;
    (rt.tasks as unknown as { fetchImpl?: typeof fetch }).fetchImpl = fetchImpl as unknown as typeof fetch;

    const offloadPromise = request(rt.port, {
      method: 'POST',
      path: '/_hub/offload',
      token: rt.token,
      body: { prompt: 'hi', tier: 'duo' },
    });

    await vi.waitFor(() => {
      expect(rt.store.getState().tasks.some((t) => t.status === 'running')).toBe(true);
    });
    const running = rt.store.getState().tasks.find((t) => t.status === 'running')!;

    const abortRes = await request(rt.port, {
      method: 'POST',
      path: '/_hub/abort',
      token: rt.token,
      body: { task_id: running.taskId },
    });
    expect(abortRes.status).toBe(200);
    expect(JSON.parse(abortRes.body)).toEqual({ ok: true, taskId: running.taskId, status: 'aborted' });
    expect(rt.store.getState().tasks.find((t) => t.taskId === running.taskId)!.status).toBe('aborted');

    release?.();
    await offloadPromise;
  });

  it('validates POST bodies and unknown hub routes', async () => {
    const rt = await boot();
    const noPrompt = await request(rt.port, {
      method: 'POST',
      path: '/_hub/offload',
      token: rt.token,
      body: {},
    });
    expect(noPrompt.status).toBe(400);
    expect(JSON.parse(noPrompt.body).error).toBe('prompt_required');

    const noTaskId = await request(rt.port, {
      method: 'POST',
      path: '/_hub/abort',
      token: rt.token,
      body: {},
    });
    expect(noTaskId.status).toBe(400);
    expect(JSON.parse(noTaskId.body).error).toBe('task_id_required');

    const notFound = await request(rt.port, {
      method: 'POST',
      path: '/_hub/nope',
      token: rt.token,
      body: {},
    });
    expect(notFound.status).toBe(404);
  });

  it('cleanup/dispose leaves no runtime.json and closes the server', async () => {
    const rt = await boot();
    const file = path.join(dataDir, 'hub', 'runtime.json');
    expect(fs.existsSync(file)).toBe(true);
    const port = rt.port;
    await rt.stop();
    runtime = null;
    expect(fs.existsSync(file)).toBe(false);
    await expect(request(port, { path: '/_hub/health', token: rt.token })).rejects.toBeDefined();
  });
});
