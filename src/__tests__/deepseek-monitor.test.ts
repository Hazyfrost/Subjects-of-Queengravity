import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { httpsRequestMock } = vi.hoisted(() => ({ httpsRequestMock: vi.fn() }));
vi.mock('node:https', () => ({ request: httpsRequestMock }));

import {
  cacheHitRate,
  configureDeepseekMonitor,
  beginDeepseekRequest,
  observeDeepseekUsage,
  endDeepseekRequest,
  getDeepseekStats,
  getReasoningEffort,
  getSubagentModel,
  resetDeepseekSession,
  setReasoningEffort,
  setSubagentModel,
  refreshDeepseekBalance,
  isDeepseekModel,
  injectStreamOptions,
  parseOpenAiUsageChunk,
  parseAnthropicUsageChunk,
  parseBalanceResponse,
} from '../proxy/deepseekMonitor';
import { refreshDeepseekQuota } from '../hub/quota/balanceApi';

let dataDir: string;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepseek-monitor-'));
  httpsRequestMock.mockReset();
  // Reset per-file persisted state (today/session/recent) without touching apiKey/balance.
  configureDeepseekMonitor({ dataDirectory: dataDir });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('deepseekMonitor pure helpers', () => {
  it('detects DeepSeek-routed models by provider or upstream host', () => {
    expect(isDeepseekModel({ provider: 'deepseek' })).toBe(true);
    expect(isDeepseekModel({ provider: 'DeepSeek' })).toBe(true);
    expect(isDeepseekModel({ apiUrl: 'https://api.deepseek.com/v1/chat/completions' })).toBe(true);
    expect(isDeepseekModel({ apiUrl: 'https://API.DEEPSEEK.COM/v1/chat/completions' })).toBe(true);
    expect(isDeepseekModel({ provider: 'openai', apiUrl: 'https://api.openai.com/v1' })).toBe(false);
    expect(isDeepseekModel({})).toBe(false);
    expect(isDeepseekModel(null as never)).toBe(false);
  });

  it('injects stream_options only for OpenAI-compatible streaming bodies', () => {
    const stream = { stream: true, model: 'deepseek-chat' };
    expect(injectStreamOptions(stream)).toBe(true);
    expect(stream.stream_options).toEqual({ include_usage: true });

    const already = { stream: true, stream_options: { include_usage: false } };
    expect(injectStreamOptions(already)).toBe(false);
    expect(already.stream_options).toEqual({ include_usage: false });

    const nonStream = { stream: false };
    expect(injectStreamOptions(nonStream)).toBe(false);
    expect(nonStream).not.toHaveProperty('stream_options');

    const empty = {};
    expect(injectStreamOptions(empty)).toBe(false);
    expect(empty).not.toHaveProperty('stream_options');

    expect(injectStreamOptions(null as never)).toBe(false);
  });

  it('parses OpenAI usage including cache and reasoning fields', () => {
    const usage = parseOpenAiUsageChunk({
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        prompt_cache_hit_tokens: 6,
        prompt_cache_miss_tokens: 2,
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    });
    expect(usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      cacheHitTokens: 6,
      cacheMissTokens: 2,
      reasoningTokens: 3,
    });

    // Fallback input estimate from cache fields when prompt_tokens is absent.
    expect(parseOpenAiUsageChunk({ usage: { prompt_cache_hit_tokens: 6, prompt_cache_miss_tokens: 2 } })).toMatchObject({
      inputTokens: 8,
      cacheHitTokens: 6,
      cacheMissTokens: 2,
    });

    expect(parseOpenAiUsageChunk({})).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      reasoningTokens: 0,
    });
  });

  it('parses Anthropic message_start totals and message_delta additive output', () => {
    const start = parseAnthropicUsageChunk({
      type: 'message_start',
      message: {
        usage: {
          input_tokens: 100,
          output_tokens: 5,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 20,
        },
      },
    });
    expect(start).toEqual({
      patch: { inputTokens: 100, outputTokens: 5, cacheHitTokens: 50, cacheMissTokens: 50 },
      additiveOutput: false,
    });

    const delta = parseAnthropicUsageChunk({ type: 'message_delta', usage: { output_tokens: 12 } });
    expect(delta).toEqual({ patch: { outputTokens: 12 }, additiveOutput: true });
  });

  it('parses the DeepSeek balance response', () => {
    const parsed = parseBalanceResponse({
      is_available: true,
      balance_infos: [
        {
          currency: 'CNY',
          total_balance: '42.15',
          granted_balance: '10.00',
          topped_up_balance: '32.15',
        },
      ],
    });
    expect(parsed.isAvailable).toBe(true);
    expect(parsed.balances).toEqual([
      {
        currency: 'CNY',
        totalBalance: '42.15',
        grantedBalance: '10.00',
        toppedUpBalance: '32.15',
      },
    ]);

    expect(parseBalanceResponse({ is_available: false, balance_infos: [] })).toEqual({
      isAvailable: false,
      balances: [],
    });

    // Entries without a currency are skipped.
    expect(parseBalanceResponse({ is_available: true, balance_infos: [{ currency: '' }] }).balances).toEqual([]);
  });

  it('computes cache hit rate', () => {
    expect(cacheHitRate(6, 2)).toBe(0.75);
    expect(cacheHitRate(0, 0)).toBe(0);
    expect(cacheHitRate(0, 10)).toBe(0);
    expect(cacheHitRate(10, 0)).toBe(1);
  });
});

describe('deepseekMonitor accumulation & persistence', () => {
  it('accumulates OpenAI usage into session and today totals', () => {
    beginDeepseekRequest('deepseek-chat', '');
    observeDeepseekUsage(
      {
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          prompt_cache_hit_tokens: 60,
          prompt_cache_miss_tokens: 40,
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      },
      'openai',
    );
    endDeepseekRequest(true);

    const stats = getDeepseekStats();
    expect(stats.session).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cacheHitTokens: 60,
      cacheMissTokens: 40,
      reasoningTokens: 20,
      totalTokens: 150,
      requests: 1,
    });
    expect(stats.today).toMatchObject(stats.session);
    expect(stats.lastRequest).toMatchObject({
      model: 'deepseek-chat',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });
    expect(stats.recent).toHaveLength(1);
  });

  it('accumulates Anthropic cache totals and additive output without double counting', () => {
    beginDeepseekRequest('deepseek-via-anthropic', '');
    observeDeepseekUsage(
      {
        type: 'message_start',
        message: { usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } },
      },
      'anthropic',
    );
    observeDeepseekUsage({ type: 'message_delta', usage: { output_tokens: 5 } }, 'anthropic');
    endDeepseekRequest(true);

    expect(getDeepseekStats().lastRequest).toMatchObject({
      inputTokens: 10,
      outputTokens: 7,
      cacheHitTokens: 5,
      cacheMissTokens: 5,
      totalTokens: 17,
    });
  });

  it('does not record failed requests', () => {
    beginDeepseekRequest('deepseek-chat', '');
    observeDeepseekUsage({ usage: { prompt_tokens: 10, completion_tokens: 5 } }, 'openai');
    endDeepseekRequest(false);
    expect(getDeepseekStats().recent).toHaveLength(0);
    expect(getDeepseekStats().session.requests).toBe(0);
  });

  it('resets only the session, keeping today totals', () => {
    beginDeepseekRequest('deepseek-chat', '');
    observeDeepseekUsage({ usage: { prompt_tokens: 10, completion_tokens: 5 } }, 'openai');
    endDeepseekRequest(true);

    expect(resetDeepseekSession()).toEqual({ success: true });
    const stats = getDeepseekStats();
    expect(stats.session.requests).toBe(0);
    expect(stats.session.totalTokens).toBe(0);
    expect(stats.today.totalTokens).toBe(15);
  });

  it('keeps role-specific efforts and the subagent model preference across reloads', () => {
    setReasoningEffort('orchestrator', 'high');
    setReasoningEffort('subagent', 'low');
    setSubagentModel('models/deepseek-pro');
    expect(getDeepseekStats()).toMatchObject({
      orchestratorEffort: 'high',
      subagentEffort: 'low',
      subagentModel: 'models/deepseek-pro',
    });

    configureDeepseekMonitor({ dataDirectory: dataDir });
    expect(getReasoningEffort('orchestrator')).toBe('high');
    expect(getReasoningEffort('subagent')).toBe('low');
    expect(getSubagentModel()).toBe('models/deepseek-pro');
  });

  it('rolls daily totals by local natural day and never restores session from disk', () => {
    fs.writeFileSync(
      path.join(dataDir, 'deepseek-usage-stats.json'),
      JSON.stringify({
        version: 1,
        day: '2000-01-01',
        today: { inputTokens: 999, outputTokens: 1, cacheHitTokens: 0, cacheMissTokens: 0, reasoningTokens: 0, totalTokens: 1000, requests: 7 },
        session: { inputTokens: 5, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 0, reasoningTokens: 0, totalTokens: 10, requests: 1 },
        recent: [{ model: 'old-model', timestamp: 0, inputTokens: 3, outputTokens: 4, cacheHitTokens: 0, cacheMissTokens: 0, reasoningTokens: 0, totalTokens: 7, balance: null }],
      }),
    );

    configureDeepseekMonitor({ dataDirectory: dataDir });
    const stats = getDeepseekStats();
    expect(stats.today.requests).toBe(0);
    expect(stats.today.totalTokens).toBe(0);
    expect(stats.session.requests).toBe(0);
    expect(stats.recent).toHaveLength(1);
    expect(stats.recent[0].model).toBe('old-model');
  });
});

describe('deepseekMonitor balance client', () => {
  it('fetches balance with the in-memory key and throttles repeat calls', async () => {
    httpsRequestMock.mockImplementation(((
      _url: unknown,
      _options: unknown,
      callback?: (res: EventEmitter & { statusCode: number; setEncoding: () => void }) => void,
    ) => {
      const request = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      request.end = () => {};
      request.destroy = () => {};
      queueMicrotask(() => {
        const response = new EventEmitter() as EventEmitter & { statusCode: number; setEncoding: () => void };
        response.statusCode = 200;
        response.setEncoding = () => {};
        callback?.(response);
        queueMicrotask(() => {
          response.emit(
            'data',
            Buffer.from(
              JSON.stringify({
                is_available: true,
                balance_infos: [{ currency: 'CNY', total_balance: '42.15', granted_balance: '10.00', topped_up_balance: '32.15' }],
              }),
            ),
          );
          response.emit('end');
        });
      });
      return request;
    }));

    // A truthy key arrives via the request hook (memory-only; never persisted).
    beginDeepseekRequest('deepseek-chat', 'sk-test-key');
    const snapshot = await refreshDeepseekBalance();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.isAvailable).toBe(true);
    expect(getDeepseekStats().balance).toMatchObject({
      isAvailable: true,
      currency: 'CNY',
      totalBalance: '42.15',
      grantedBalance: '10.00',
      toppedUpBalance: '32.15',
    });

    // Within the throttle window the cached snapshot is returned with no second HTTP call.
    const again = await refreshDeepseekBalance();
    expect(again).toBe(snapshot);
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);
  });

  it('bypasses the throttle cache for refreshDeepseekBalance({ force: true }) and refreshDeepseekQuota', async () => {
    let calls = 0;
    httpsRequestMock.mockImplementation(((
      _url: unknown,
      _options: unknown,
      callback?: (res: EventEmitter & { statusCode: number; setEncoding: () => void }) => void,
    ) => {
      calls += 1;
      const total = String(80 - calls);
      const request = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      request.end = () => {};
      request.destroy = () => {};
      queueMicrotask(() => {
        const response = new EventEmitter() as EventEmitter & { statusCode: number; setEncoding: () => void };
        response.statusCode = 200;
        response.setEncoding = () => {};
        callback?.(response);
        queueMicrotask(() => {
          response.emit(
            'data',
            Buffer.from(
              JSON.stringify({
                is_available: true,
                balance_infos: [
                  {
                    currency: 'CNY',
                    total_balance: total,
                    granted_balance: '0.00',
                    topped_up_balance: total,
                  },
                ],
              }),
            ),
          );
          response.emit('end');
        });
      });
      return request;
    }) as never);

    beginDeepseekRequest('deepseek-chat', 'sk-force-key');
    const first = await refreshDeepseekBalance({ force: true });
    expect(first).not.toBeNull();
    expect(calls).toBe(1);
    const firstTotal = first?.balances[0]?.totalBalance;

    // Throttled call returns cached snapshot without an HTTP request.
    const cached = await refreshDeepseekBalance();
    expect(cached).toBe(first);
    expect(calls).toBe(1);

    // Forced call bypasses the throttle window.
    const forced = await refreshDeepseekBalance({ force: true });
    expect(forced).not.toBe(first);
    expect(calls).toBe(2);
    expect(forced?.balances[0]?.totalBalance).not.toBe(firstTotal);

    // refreshDeepseekQuota also forces a fresh fetch.
    const quota = await refreshDeepseekQuota(
      {
        id: 'deepseek',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        models: [],
      },
      'sk-force-key',
    );
    expect(calls).toBe(3);
    expect(quota.balance).toBe(77);
    expect(quota.currency).toBe('CNY');
  });
});
