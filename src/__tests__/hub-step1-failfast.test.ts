/**
 * Step 1/2 regression tests:
 * - MAX_TURNS_EXCEEDED / non-interactive approval failures fail fast without cooldown.
 * - Context overflow never writes cooldown and only escalates to strictly larger windows.
 * - HTTP routes expose structured error details with 422 status.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { TaskManagerError } from '../hub/taskManager';
import { CliSubagentError } from '../hub/drivers/cliSubagent';
import type { ProviderConfig, ProviderModelSpec, TiersConfigFile } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-hub-step1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function model(id: string, contextWindow: number): ProviderModelSpec {
  return { id, context_window: contextWindow };
}

function apiProvider(id: string, contextWindow: number): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    base_url: `https://${id}.invalid/v1`,
    api_key_ref: `env:${id.toUpperCase()}_KEY`,
    models: [model(`${id}-model`, contextWindow)],
  };
}

function wbProvider(id: 'workbuddy-cn' | 'workbuddy-intl'): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    cli_command: 'workbuddy',
    workbuddySource: id === 'workbuddy-intl' ? 'intl' : 'cn',
    models: [model('workbuddy-default', 200000), model('Fast', 128000)],
  };
}

function seedConfigs(
  dataDir: string,
  providers: ProviderConfig[],
  tiers: TiersConfigFile['tiers'],
): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({ version: 1, tiers }, null, 2),
    'utf8',
  );
}

async function startRuntime(options: {
  providers: ProviderConfig[];
  tiers: TiersConfigFile['tiers'];
  cliReady?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<HubRuntime> {
  const dataDir = makeTempDir();
  seedConfigs(dataDir, options.providers, options.tiers);
  const rt = await createHubRuntime({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    cliReady: options.cliReady === true,
    watch: false,
    env: options.env ?? ({} as NodeJS.ProcessEnv),
    loadCustomModels: () => [],
  });
  runtimes.push(rt);
  if (options.cliReady) {
    rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, 'workbuddy-cn');
    rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, 'workbuddy-intl');
  }
  return rt;
}

function mockRunCli(
  rt: HubRuntime,
  impl: (opts: any) => Promise<any>,
): ReturnType<typeof vi.fn> {
  const fn = vi.fn(impl);
  (rt.tasks as unknown as { runCliTask: typeof fn }).runCliTask = fn as never;
  return fn;
}

function mockFetch(
  rt: HubRuntime,
  impl: (url: string, init: RequestInit) => Promise<Response>,
): ReturnType<typeof vi.fn> {
  const fn = vi.fn(impl);
  (rt.tasks as unknown as { fetchImpl?: unknown }).fetchImpl = fn;
  return fn;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function hubRequest(
  port: number,
  token: string,
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const WB_TIERS: TiersConfigFile['tiers'] = {
  wb_chain: {
    label: 'WorkBuddy Chain',
    chain: ['workbuddy-cn:Fast', 'workbuddy-intl:Fast'],
    fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
  },
};

describe('hub Step 1 — terminal CLI errors fail fast without cooldown', () => {
  it('fails fast on MAX_TURNS_EXCEEDED without retrying the next candidate or cooling down', async () => {
    const rt = await startRuntime({
      providers: [wbProvider('workbuddy-cn'), wbProvider('workbuddy-intl')],
      tiers: WB_TIERS,
      cliReady: true,
    });
    const runCliTask = mockRunCli(rt, async () => {
      throw new CliSubagentError('CLI_FAILED', 'Max turns (12) exceeded');
    });

    const error = await rt.tasks
      .runDelegate({ prompt: 'heavy work', tier: 'wb_chain' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('MAX_TURNS_EXCEEDED');
    expect(error.status).toBe(422);
    expect(runCliTask).toHaveBeenCalledTimes(1);
    expect(rt.store.getState().cooldowns).toEqual({});
    expect(error.details.tried_candidates).toEqual(['workbuddy-cn:Fast']);
    expect(error.details.available_providers).toEqual(
      expect.arrayContaining(['workbuddy-cn', 'workbuddy-intl']),
    );
    expect(error.details.failure_kind).toBe('max_turns');
  });

  it('fails fast on non-interactive approval/permission errors without cooldown', async () => {
    const rt = await startRuntime({
      providers: [wbProvider('workbuddy-cn'), wbProvider('workbuddy-intl')],
      tiers: WB_TIERS,
      cliReady: true,
    });
    const runCliTask = mockRunCli(rt, async () => {
      throw new CliSubagentError(
        'CLI_FAILED',
        'approval prompts are unavailable in non-interactive mode',
      );
    });

    const error = await rt.tasks
      .runDelegate({ prompt: 'run shell', tier: 'wb_chain' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('APPROVAL_REQUIRED');
    expect(error.status).toBe(422);
    expect(runCliTask).toHaveBeenCalledTimes(1);
    expect(rt.store.getState().cooldowns).toEqual({});
    expect(error.details.failure_kind).toBe('permission_required');
  });
});

describe('hub Step 1 — context overflow escalation and fail-fast', () => {
  it('skips smaller/equal context windows and succeeds on a strictly larger window without cooldown', async () => {
    const rt = await startRuntime({
      providers: [
        apiProvider('alpha', 100000),
        apiProvider('beta', 50000),
        apiProvider('gamma', 200000),
      ],
      tiers: {
        ctx_up: {
          label: 'Context Up',
          chain: ['alpha:alpha-model', 'beta:beta-model', 'gamma:gamma-model'],
          fallback_on: ['rate_limit'],
        },
      },
      env: {
        ALPHA_KEY: 'sk-alpha',
        BETA_KEY: 'sk-beta',
        GAMMA_KEY: 'sk-gamma',
      } as NodeJS.ProcessEnv,
    });
    const seen: string[] = [];
    const fetchImpl = mockFetch(rt, async (url) => {
      seen.push(String(url));
      if (String(url).includes('alpha.invalid')) {
        return jsonResponse({ error: { message: 'context length exceeded' } }, 413);
      }
      return jsonResponse({
        choices: [{ message: { content: 'gamma answer' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      });
    });

    const result = await rt.tasks.runOffload({ prompt: 'hello', tier: 'ctx_up' });
    expect(result.provider).toBe('gamma');
    expect(result.text).toBe('gamma answer');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(seen[0]).toContain('alpha.invalid');
    expect(seen[1]).toContain('gamma.invalid');
    expect(seen.some((url) => url.includes('beta.invalid'))).toBe(false);
    expect(rt.store.getState().cooldowns).toEqual({});
    const task = rt.store.getState().tasks.find((t) => t.taskId === result.taskId)!;
    expect(task.logs.join('\n')).toContain('skipped: beta:beta-model (context_window_too_small)');
  });

  it('fails fast with CONTEXT_TOO_LARGE when no strictly larger context window exists', async () => {
    const rt = await startRuntime({
      providers: [
        apiProvider('alpha', 100000),
        apiProvider('beta', 50000),
        apiProvider('gamma', 100000),
      ],
      tiers: {
        ctx_up: {
          label: 'Context Up',
          chain: ['alpha:alpha-model', 'beta:beta-model', 'gamma:gamma-model'],
          fallback_on: ['rate_limit'],
        },
      },
      env: {
        ALPHA_KEY: 'sk-alpha',
        BETA_KEY: 'sk-beta',
        GAMMA_KEY: 'sk-gamma',
      } as NodeJS.ProcessEnv,
    });
    const fetchImpl = mockFetch(rt, async () =>
      jsonResponse({ error: { message: 'context length exceeded' } }, 413),
    );

    const error = await rt.tasks
      .runOffload({ prompt: 'hello', tier: 'ctx_up' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('CONTEXT_TOO_LARGE');
    expect(error.status).toBe(422);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(rt.store.getState().cooldowns).toEqual({});
    expect(error.details.tried_candidates).toEqual(['alpha:alpha-model']);
    expect(error.details.available_providers).toEqual(
      expect.arrayContaining(['alpha', 'beta', 'gamma']),
    );
    expect(error.details.failed_candidate).toBe('alpha:alpha-model');
    expect(error.details.context_window).toBe(100000);
  });

  it('POST /_hub/offload returns HTTP 422 with structured context error details', async () => {
    const rt = await startRuntime({
      providers: [
        apiProvider('alpha', 100000),
        apiProvider('beta', 50000),
        apiProvider('gamma', 100000),
      ],
      tiers: {
        ctx_up: {
          label: 'Context Up',
          chain: ['alpha:alpha-model', 'beta:beta-model', 'gamma:gamma-model'],
          fallback_on: ['rate_limit'],
        },
      },
      env: {
        ALPHA_KEY: 'sk-alpha',
        BETA_KEY: 'sk-beta',
        GAMMA_KEY: 'sk-gamma',
      } as NodeJS.ProcessEnv,
    });
    mockFetch(rt, async () =>
      jsonResponse({ error: { message: 'context length exceeded' } }, 413),
    );

    const res = await hubRequest(rt.port, rt.token, '/_hub/offload', {
      prompt: 'hello',
      tier: 'ctx_up',
    });
    expect(res.status).toBe(422);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('CONTEXT_TOO_LARGE');
    expect(res.body.error).toContain('context window');
    expect(res.body.tried_candidates).toEqual(['alpha:alpha-model']);
    expect(res.body.available_providers).toEqual(
      expect.arrayContaining(['alpha', 'beta', 'gamma']),
    );
    expect(res.body.failed_candidate).toBe('alpha:alpha-model');
    expect(res.body.context_window).toBe(100000);
    expect(res.body.routing).toMatchObject({ locked: false });
  });

  it('POST /_hub/delegate returns HTTP 422 for MAX_TURNS_EXCEEDED with structured details', async () => {
    const rt = await startRuntime({
      providers: [wbProvider('workbuddy-cn'), wbProvider('workbuddy-intl')],
      tiers: WB_TIERS,
      cliReady: true,
    });
    const runCliTask = mockRunCli(rt, async () => {
      throw new CliSubagentError('CLI_FAILED', 'Max turns (12) exceeded');
    });

    const res = await hubRequest(rt.port, rt.token, '/_hub/delegate', {
      prompt: 'heavy work',
      tier: 'wb_chain',
    });
    expect(res.status).toBe(422);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('MAX_TURNS_EXCEEDED');
    expect(res.body.tried_candidates).toEqual(['workbuddy-cn:Fast']);
    expect(res.body.available_providers).toEqual(
      expect.arrayContaining(['workbuddy-cn', 'workbuddy-intl']),
    );
    expect(res.body.failure_kind).toBe('max_turns');
    expect(runCliTask).toHaveBeenCalledTimes(1);
    expect(rt.store.getState().cooldowns).toEqual({});
  });
});
