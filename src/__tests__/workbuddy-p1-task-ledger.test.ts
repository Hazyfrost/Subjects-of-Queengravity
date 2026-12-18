import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { CliSubagentError } from '../hub/drivers/cliSubagent';
import type { CliSubagentResult, CliSubagentTaskOptions } from '../hub/drivers/cliSubagent';
import { getWorkbuddyProfileDir } from '../hub/workbuddyProfiles';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const MODEL = 'deepseek-v4.1-flash';
const RESET_SECONDS = '1797437013';

function makeTempDir(prefix = 'agy-p1-task-ledger-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  vi.restoreAllMocks();
});

function seedWorkbuddyConfigs(dataDir: string): string {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({
      version: 1,
      providers: [{
        id: 'workbuddy',
        label: 'WorkBuddy CLI',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        models: [{ id: 'workbuddy-long', context_window: 200000 }],
      }],
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({
      version: 1,
      tiers: {
        workbuddy_cli: {
          label: 'WorkBuddy CLI',
          chain: ['workbuddy:active'],
          fallback_on: ['error'],
          timeout_ms: 45_000,
        },
      },
    }),
    'utf8',
  );
  return hubDir;
}

function writeSessionJsonl(
  hubDir: string,
  sourceId: 'workbuddy-cn' | 'workbuddy-intl',
  sessionId: string,
  rows: Array<Record<string, unknown>>,
): string {
  const profileDir = getWorkbuddyProfileDir(hubDir, sourceId);
  const projectsDir = path.join(profileDir, '.codebuddy', 'projects', 'encoded-cwd');
  fs.mkdirSync(projectsDir, { recursive: true });
  const file = path.join(projectsDir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

function ledgerRows(sessionId: string): Array<Record<string, unknown>> {
  return [
    {
      type: 'function_call',
      id: 'row-1',
      sessionId,
      providerData: {
        conversationRequestId: 'req-1',
        messageId: 'msg-1',
        stepSeq: 1,
        model: 'hy4flash',
        rawUsage: { credit: 2.13, original_credit: 2.13, model_calls: 1 },
      },
    },
    {
      type: 'function_call',
      id: 'row-2',
      sessionId,
      providerData: {
        conversationRequestId: 'req-2',
        messageId: 'msg-2',
        stepSeq: 2,
        model: 'hy4flash',
        rawUsage: { credit: 0.17, original_credit: 0.17, model_calls: 1 },
      },
    },
    {
      type: 'message',
      id: 'row-3',
      sessionId,
      payload: {
        providerData: {
          conversationRequestId: 'req-3',
          messageId: 'msg-3',
          stepSeq: 3,
          model: MODEL,
          rawUsage: {
            credit: 0,
            original_credit: 0.5,
            quota: { model: MODEL, percent: 10, reset_at: RESET_SECONDS, shared_models: [MODEL] },
          },
        },
      },
    },
  ];
}

type RunCliTask = (opts: CliSubagentTaskOptions) => Promise<CliSubagentResult>;

function makeTaskEnv(dataDir: string, runCliTask: RunCliTask) {
  const hubDir = seedWorkbuddyConfigs(dataDir);
  const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
  store.setWorkbuddyConfig({ enabled: true, selectedModel: 'workbuddy-long', maxTurns: 12, creditFuseLimit: 50, auth: { state: 'unverified_local', verifiedAt: null } });
  const quota = new QuotaManager({ store, hubDir });
  quota.reconcileWorkbuddyCredits({ remainingCredits: 100 });
  const tasks = new TaskManager({ store, quota, hubDir, cliReady: true, runCliTask });
  return { hubDir, store, quota, tasks };
}

function makeRunCliTask(sessionId: string) {
  return vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
    opts.onProgress?.({ sessionId, totals: { input: 40, output: 10, cached: 0, reasoning: 0, creditsUsed: 5, costUsd: 0 }, textPreview: 'working' });
    return { text: 'done', sessionId, model: 'workbuddy-long', usage: { input: 200, output: 80, cached: 50, reasoning: 10, creditsUsed: 999, costUsd: 0.99 }, durationMs: 10, exitCode: 0 };
  });
}

describe('workbuddy-p1 task ledger', () => {
  it('success task applies JSONL ledger once and does not double-count stream-json credits', async () => {
    const dataDir = makeTempDir();
    const sessionId = 'sess-ledger-ok';
    const runCliTask = makeRunCliTask(sessionId);
    const { hubDir, store, quota, tasks } = makeTaskEnv(dataDir, runCliTask);
    writeSessionJsonl(hubDir, 'workbuddy-cn', sessionId, ledgerRows(sessionId));

    const res = await tasks.runDelegate({ prompt: 'ledger success', tier: 'workbuddy_cli', cwd: dataDir });

    expect(res.provider).toBe('workbuddy-cn');
    expect(res.sessionId).toBe(sessionId);
    expect(res.spent).toContain('2.30');

    expect(quota.oauthCredits.getData().remainingCredits).toBeCloseTo(97.7, 5);
    expect(quota.oauthCredits.getData().spentTodayCredits).toBeCloseTo(2.3, 5);
    expect(quota.oauthCredits.getData().spentTodayOriginalCredits).toBeCloseTo(2.8, 5);

    const quad = quota.oauthCredits.getQuadState();
    expect(quad.todayActualCredits).toBeCloseTo(2.3, 5);
    expect(quad.todayOriginalCredits).toBeCloseTo(2.8, 5);
    expect(quad.todayFreeSavedCredits).toBeCloseTo(0.5, 5);
    expect(quad.creditSource).toBe('jsonl_ledger');

    const fq = quota.oauthCredits.getFreeQuotaForModel(MODEL);
    expect(fq?.mode).toBe('server_exact');
    expect(fq?.serverRemaining).toBe(90);
    expect(fq?.resetAt).toBe(new Date(Number(RESET_SECONDS) * 1000).toISOString());

    const snap = store.getState().tasks.find((t) => t.taskId === res.taskId);
    expect(snap?.status).toBe('completed');
    expect(snap?.creditSource).toBe('jsonl_ledger');
    expect(snap?.spentCredits).toBeCloseTo(2.3, 5);
    expect(snap?.sessionId).toBe(sessionId);
    expect(snap?.tokens).toMatchObject({ input: 200, output: 80, cached: 50, reasoning: 10 });
  });

  it('re-reading the same session JSONL on retry does not double-count credits or free quota', async () => {
    const dataDir = makeTempDir();
    const sessionId = 'sess-ledger-retry';
    const runCliTask = makeRunCliTask(sessionId);
    const { hubDir, store, quota, tasks } = makeTaskEnv(dataDir, runCliTask);
    writeSessionJsonl(hubDir, 'workbuddy-cn', sessionId, ledgerRows(sessionId));

    const res1 = await tasks.runDelegate({ prompt: 'ledger retry 1', tier: 'workbuddy_cli', cwd: dataDir });
    const d1 = quota.oauthCredits.getData();
    const fq1 = quota.oauthCredits.getFreeQuotaForModel(MODEL)?.serverRemaining;
    expect(res1.sessionId).toBe(sessionId);

    await tasks.runDelegate({ prompt: 'ledger retry 2', tier: 'workbuddy_cli', cwd: dataDir });

    expect(quota.oauthCredits.getData().remainingCredits).toBe(d1.remainingCredits);
    expect(quota.oauthCredits.getData().spentTodayCredits).toBe(d1.spentTodayCredits);
    expect(quota.oauthCredits.getData().spentTodayOriginalCredits).toBe(d1.spentTodayOriginalCredits);
    expect(quota.oauthCredits.getFreeQuotaForModel(MODEL)?.serverRemaining).toBe(fq1);
    expect(quota.oauthCredits.getFreeQuotaForModel(MODEL)?.serverRemaining).toBe(90);

    const snap2 = store.getState().tasks.find((t) => t.taskId !== res1.taskId);
    expect(snap2?.creditSource).toBe('jsonl_ledger');
  });

  it('missing JSONL falls back to jsonl_missing and preserves tokens + stream-json credits', async () => {
    const dataDir = makeTempDir();
    const sessionId = 'sess-ledger-missing';
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      opts.onProgress?.({ sessionId, totals: { input: 60, output: 20, cached: 10, reasoning: 2, creditsUsed: 3.5, costUsd: 0 }, textPreview: 'working' });
      return { text: 'fallback done', sessionId, model: 'workbuddy-long', usage: { input: 120, output: 45, cached: 20, reasoning: 5, creditsUsed: 3.5, costUsd: 0 }, durationMs: 10, exitCode: 0 };
    });
    const { store, quota, tasks } = makeTaskEnv(dataDir, runCliTask);
    // Intentionally do NOT create a session JSONL file.

    const res = await tasks.runDelegate({ prompt: 'missing jsonl', tier: 'workbuddy_cli', cwd: dataDir });

    expect(res.sessionId).toBe(sessionId);
    expect(res.spent).toContain('3.50');

    expect(quota.oauthCredits.getData().remainingCredits).toBeCloseTo(96.5, 5);
    expect(quota.oauthCredits.getData().spentTodayCredits).toBeCloseTo(3.5, 5);
    expect(quota.oauthCredits.getQuadState().creditSource).toBe('jsonl_missing');

    const snap = store.getState().tasks.find((t) => t.taskId === res.taskId);
    expect(snap?.status).toBe('completed');
    expect(snap?.creditSource).toBe('jsonl_missing');
    expect(snap?.spentCredits).toBeCloseTo(3.5, 5);
    expect(snap?.sessionId).toBe(sessionId);
    expect(snap?.tokens).toMatchObject({ input: 120, output: 45, cached: 20, reasoning: 5 });
  });

  it('runCliTask rejecting ABORTED with sessionId after onProgress still applies JSONL ledger', async () => {
    const dataDir = makeTempDir();
    const sessionId = 'sess-ledger-abort';
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      opts.onProgress?.({ sessionId, totals: { input: 20, output: 5, cached: 0, reasoning: 0, creditsUsed: 1, costUsd: 0 }, textPreview: 'working' });
      throw new CliSubagentError('ABORTED', 'CLI subagent task aborted.', { sessionId, usage: { input: 50, output: 10, cached: 0, reasoning: 0, creditsUsed: 1, costUsd: 0 } });
    });
    const { hubDir, store, quota, tasks } = makeTaskEnv(dataDir, runCliTask);
    writeSessionJsonl(hubDir, 'workbuddy-cn', sessionId, ledgerRows(sessionId));

    let caught: unknown;
    try {
      await tasks.runDelegate({ prompt: 'abort ledger', tier: 'workbuddy_cli', cwd: dataDir });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect((caught as { code?: string }).code).toBe('ABORTED');

    expect(quota.oauthCredits.getData().remainingCredits).toBeCloseTo(97.7, 5);
    expect(quota.oauthCredits.getData().spentTodayCredits).toBeCloseTo(2.3, 5);
    expect(quota.oauthCredits.getData().spentTodayOriginalCredits).toBeCloseTo(2.8, 5);
    expect(quota.oauthCredits.getQuadState().creditSource).toBe('jsonl_ledger');
    expect(quota.oauthCredits.getFreeQuotaForModel(MODEL)?.serverRemaining).toBe(90);

    const snap = store.getState().tasks[store.getState().tasks.length - 1];
    expect(snap?.creditSource).toBe('jsonl_ledger');
    expect(snap?.sessionId).toBe(sessionId);
    expect(snap?.spentCredits).toBeCloseTo(2.3, 5);
    expect(snap?.spent).toContain('2.30');
  });
});
