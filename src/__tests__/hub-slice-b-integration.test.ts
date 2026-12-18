/**
 * Slice B integration tests (Contract Slice B v1 §3-§4):
 * - TaskManager WorkBuddy CLI execution, --resume, abort, credit fuse & credit recording
 * - createHubRuntime cliReady auto-detection & explicit override
 * - POST /_hub/workbuddy/reconcile (auth, validation, state + quota sync)
 * - HUD WorkBuddy card controls (CLI pill, source label, maxTurns, creditFuseLimit, Reconcile)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { JSDOM } from 'jsdom';

import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager, TaskManagerError } from '../hub/taskManager';
import { SubagentTelemetry } from '../hub/telemetry';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import {
  CliSubagentError,
  type CliSubagentResult,
  type CliSubagentTaskOptions,
} from '../hub/drivers/cliSubagent';
import type { HubFlashEvent, ProviderConfig } from '../hub/types';
import { renderCapabilityCard } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot } from '../hud/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const activeRuntimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-slice-b-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeRuntimes.length) {
    const rt = activeRuntimes.pop()!;
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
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

function workbuddyProvider(): ProviderConfig {
  return {
    id: 'workbuddy',
    label: 'WorkBuddy CLI',
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    models: [
      { id: 'workbuddy-default', context_window: 200000 },
      { id: 'workbuddy-deep', context_window: 200000 },
    ],
  };
}

function seedWorkbuddyConfigs(dataDir: string): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers: [workbuddyProvider()] }),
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
}

function httpRequest(
  port: number,
  method: string,
  urlPath: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Slice B integration — TaskManager CLI execution', () => {
  it('throws CLI_NOT_CONFIGURED when cliReady is false', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({ dataDir, watch: false, cliReady: false, env: {} as NodeJS.ProcessEnv });
    store.setWorkbuddyConfig({ auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    const tasks = new TaskManager({ store, quota, cliReady: false });

    await expect(
      tasks.runDelegate({ prompt: 'review code', tier: 'workbuddy_cli' }),
    ).rejects.toMatchObject({ name: 'TaskManagerError', code: 'CLI_NOT_CONFIGURED' });
    expect(TaskManagerError).toBeDefined();
  });

  it('executes via runCliTask, streams telemetry, records credits, and returns [subagent_meta] with session_id', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    store.setWorkbuddyConfig({
      enabled: true,
      selectedModel: 'workbuddy-deep',
      maxTurns: 12,
      creditFuseLimit: 50,
      auth: { state: 'unverified_local', verifiedAt: null },
    });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    quota.reconcileWorkbuddyCredits({ remainingCredits: 100 });

    const telemetry = new SubagentTelemetry();
    const capturedOpts: CliSubagentTaskOptions[] = [];
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      capturedOpts.push(opts);
      opts.onProgress?.({
        sessionId: 'sess-wb-1',
        totals: { input: 120, output: 45, cached: 20, reasoning: 0, creditsUsed: 2, costUsd: 0.02 },
        textPreview: 'working...',
      });
      return {
        text: 'CLI task done',
        sessionId: 'sess-wb-1',
        model: 'workbuddy-deep',
        usage: { input: 200, output: 80, cached: 50, reasoning: 10, creditsUsed: 4, costUsd: 0.04 },
        durationMs: 250,
        exitCode: 0,
      };
    });

    const tasks = new TaskManager({ store, quota, cliReady: true, telemetry, runCliTask });
    const res = await tasks.runDelegate({
      prompt: 'audit architecture',
      context: 'extra context',
      tier: 'workbuddy_cli',
      cwd: dataDir,
    });

    expect(runCliTask).toHaveBeenCalledTimes(1);
    expect(capturedOpts[0]).toMatchObject({
      prompt: 'audit architecture',
      context: 'extra context',
      cwd: dataDir,
      model: 'workbuddy-deep',
      permissionMode: 'acceptEdits',
      maxTurns: 12,
      creditFuseLimit: 50,
    });

    expect(res.text).toBe('CLI task done');
    expect(res.provider).toBe('workbuddy-cn');
    expect(res.model).toBe('workbuddy-deep');
    expect(res.sessionId).toBe('sess-wb-1');
    expect(res.spent).toBe('4 credits');
    expect(res.metaLine).toContain('[subagent_meta:');
    expect(res.metaLine).toContain('session_id="sess-wb-1"');
    expect(res.metaLine).toContain('provider="workbuddy-cn"');

    // Credits deducted from reconciled 100 -> 96
    expect(quota.oauthCredits.getData().remainingCredits).toBe(96);
    expect(quota.oauthCredits.getData().spentTodayCredits).toBe(4);
    expect(store.getState().quotas['workbuddy-cn']?.balance).toBe(96);
    expect(store.getState().quotas['workbuddy-cn']?.currency).toBe('credits');

    // Task snapshot recorded sessionId and spentCredits
    const snap = store.getState().tasks.find((t) => t.taskId === res.taskId);
    expect(snap?.status).toBe('completed');
    expect(snap?.sessionId).toBe('sess-wb-1');
    expect(snap?.spentCredits).toBe(4);
  });

  it('passes request.permission_mode to runCliTask and falls back to wb.permissionMode', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    store.setWorkbuddyConfig({ enabled: true, permissionMode: 'dontAsk', auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });

    const seen: Array<string | undefined> = [];
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      seen.push(opts.permissionMode);
      return {
        text: 'ok',
        sessionId: 'sess-perm',
        model: 'workbuddy-default',
        usage: { input: 1, output: 1, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
        durationMs: 1,
        exitCode: 0,
      };
    });

    const tasks = new TaskManager({ store, quota, cliReady: true, runCliTask });
    await tasks.runDelegate({ prompt: 'p1', tier: 'workbuddy_cli', permission_mode: 'bypassPermissions' });
    await tasks.runDelegate({ prompt: 'p2', tier: 'workbuddy_cli' });

    expect(seen).toEqual(['bypassPermissions', 'dontAsk']);
  });

  it('passes request.session_id as resumeSessionId for multi-turn refinement', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    store.setWorkbuddyConfig({ enabled: true, auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });

    let receivedResume: string | undefined;
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> => {
      receivedResume = opts.resumeSessionId;
      return {
        text: 'refined answer',
        sessionId: opts.resumeSessionId,
        model: 'workbuddy-default',
        usage: { input: 50, output: 30, cached: 0, reasoning: 0, creditsUsed: 1, costUsd: 0.01 },
        durationMs: 100,
        exitCode: 0,
      };
    });

    const tasks = new TaskManager({ store, quota, cliReady: true, runCliTask });
    const res = await tasks.runDelegate({
      prompt: 'refine step 2',
      tier: 'workbuddy_cli',
      session_id: 'sess-existing-42',
    });

    expect(receivedResume).toBe('sess-existing-42');
    expect(res.sessionId).toBe('sess-existing-42');
    expect(res.metaLine).toContain('session_id="sess-existing-42"');
  });

  it('propagates abortTask signal to runCliTask and records partial credits on abort', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    store.setWorkbuddyConfig({ enabled: true, auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    quota.reconcileWorkbuddyCredits({ remainingCredits: 50 });

    let startedResolve!: () => void;
    const started = new Promise<void>((r) => {
      startedResolve = r;
    });

    const runCliTask = vi.fn(
      (opts: CliSubagentTaskOptions) =>
        new Promise<CliSubagentResult>((_resolve, reject) => {
          startedResolve();
          opts.signal?.addEventListener('abort', () => {
            reject(
              new CliSubagentError('ABORTED', 'CLI subagent task aborted.', {
                usage: { input: 10, output: 5, cached: 0, reasoning: 0, creditsUsed: 3, costUsd: 0 },
              }),
            );
          });
        }),
    );

    const tasks = new TaskManager({ store, quota, cliReady: true, runCliTask });
    const pending = tasks.runDelegate({ prompt: 'long task', tier: 'workbuddy_cli' });
    await started;

    const runningTask = store.getState().tasks.find((t) => t.status === 'running')!;
    expect(runningTask).toBeTruthy();

    const abortRes = tasks.abortTask(runningTask.taskId);
    expect(abortRes).toEqual({ ok: true, taskId: runningTask.taskId, status: 'aborted' });

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expect(quota.oauthCredits.getData().remainingCredits).toBe(47);
    expect(store.getState().tasks.find((t) => t.taskId === runningTask.taskId)?.status).toBe('aborted');
  });

  it('emits fuse flash event and records spent credits when credit fuse trips', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    store.setWorkbuddyConfig({ enabled: true, creditFuseLimit: 5, auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    const flashes: HubFlashEvent[] = [];
    store.onFlash((ev) => flashes.push(ev));

    const runCliTask = vi.fn(async (): Promise<CliSubagentResult> => {
      throw new CliSubagentError('CREDIT_FUSE_TRIPPED', 'Credit fuse tripped: used 5 credits (limit 5).', {
        usage: { input: 100, output: 50, cached: 0, reasoning: 0, creditsUsed: 5, costUsd: 0 },
      });
    });

    const tasks = new TaskManager({ store, quota, cliReady: true, runCliTask });
    await expect(tasks.runDelegate({ prompt: 'expensive', tier: 'workbuddy_cli' })).rejects.toMatchObject({
      code: 'CREDIT_FUSE_TRIPPED',
    });
    expect(flashes.some((f) => f.kind === 'fuse' && f.provider === 'workbuddy')).toBe(true);
    expect(quota.oauthCredits.getData().spentTodayCredits).toBe(5);
  });
});

describe('Slice B integration — createHubRuntime cliReady & POST /_hub/workbuddy/reconcile', () => {
  it('auto-detects cliReady when omitted and honors explicit boolean overrides', async () => {
    const dataDir1 = makeTempDir();
    const fakeBin = path.join(dataDir1, 'codebuddy.js');
    fs.writeFileSync(fakeBin, '#!/usr/bin/env node\n', 'utf8');

    const autoDetected = await createHubRuntime({
      dataDir: dataDir1,
      watch: false,
      attachToExternalServer: true,
      env: { AGY_CODEBUDDY_BIN: fakeBin } as NodeJS.ProcessEnv,
    });
    activeRuntimes.push(autoDetected);
    expect(autoDetected.getPublicSnapshot().cliReady).toBe(true);

    // Explicit false overrides detected binary
    const dataDir2 = makeTempDir();
    const forcedFalse = await createHubRuntime({
      dataDir: dataDir2,
      watch: false,
      attachToExternalServer: true,
      cliReady: false,
      env: { AGY_CODEBUDDY_BIN: fakeBin } as NodeJS.ProcessEnv,
    });
    activeRuntimes.push(forcedFalse);
    expect(forcedFalse.getPublicSnapshot().cliReady).toBe(false);
  });

  it('POST /_hub/workbuddy/reconcile enforces Bearer auth, Origin guard, validation, and syncs state + quota', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const runtime = await createHubRuntime({
      dataDir,
      watch: false,
      cliReady: true,
      env: {} as NodeJS.ProcessEnv,
    });
    activeRuntimes.push(runtime);

    // 401 without Bearer
    const unauth = await httpRequest(runtime.port, 'POST', '/_hub/workbuddy/reconcile', {
      body: { remainingCredits: 80 },
    });
    expect(unauth.status).toBe(401);

    // 403 with Origin header
    const withOrigin = await httpRequest(runtime.port, 'POST', '/_hub/workbuddy/reconcile', {
      headers: { authorization: `Bearer ${runtime.token}`, origin: 'https://evil.example' },
      body: { remainingCredits: 80 },
    });
    expect(withOrigin.status).toBe(403);

    // 400 on invalid remainingCredits
    const badCredits = await httpRequest(runtime.port, 'POST', '/_hub/workbuddy/reconcile', {
      headers: { authorization: `Bearer ${runtime.token}` },
      body: { remainingCredits: -5 },
    });
    expect(badCredits.status).toBe(400);
    expect(badCredits.body.error).toBe('invalid_remaining_credits');

    // 400 on invalid expiringSoon
    const badExpiring = await httpRequest(runtime.port, 'POST', '/_hub/workbuddy/reconcile', {
      headers: { authorization: `Bearer ${runtime.token}` },
      body: { expiringSoon: [{ amount: 'bad', daysLeft: 2 }] },
    });
    expect(badExpiring.status).toBe(400);
    expect(badExpiring.body.error).toBe('invalid_expiring_soon');

    // 400 when empty
    const empty = await httpRequest(runtime.port, 'POST', '/_hub/workbuddy/reconcile', {
      headers: { authorization: `Bearer ${runtime.token}` },
      body: {},
    });
    expect(empty.status).toBe(400);

    // 200 on valid reconcile
    const ok = await httpRequest(runtime.port, 'POST', '/_hub/workbuddy/reconcile', {
      headers: { authorization: `Bearer ${runtime.token}` },
      body: {
        remainingCredits: 42.5,
        expiringSoon: [{ amount: 10, daysLeft: 5 }],
        note: 'manual sync',
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.data.remainingCredits).toBe(42.5);
    expect(ok.body.data.source).toBe('manual_reconcile');
    expect(ok.body.snapshot.balance).toBe(42.5);
    expect(ok.body.snapshot.currency).toBe('credits');
    expect(ok.body.snapshot.status).toBe('warn'); // daysLeft <= 7

    const state = runtime.store.getState();
    expect(state.workbuddy.officialCredits).toBe(42.5);
    expect(state.workbuddy.expiringSoon).toEqual([{ amount: 10, daysLeft: 5 }]);
    expect(state.quotas.workbuddy?.balance).toBe(42.5);
  });
});

describe('Slice B integration — HUD WorkBuddy card controls', () => {
  function makeSnapshot(cliReady: boolean): HubPublicSnapshot {
    return {
      version: 1,
      cliReady,
      providers: [
        {
          id: 'workbuddy',
          label: 'WorkBuddy CLI',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          configured: cliReady,
          models: [
            { id: 'workbuddy-default', context_window: 200000 },
            { id: 'workbuddy-deep', context_window: 200000 },
          ],
          thinkingKinds: 'none',
          category: 'cli',
        },
      ],
      tiers: {
        workbuddy_cli: { label: 'WorkBuddy CLI', chain: ['workbuddy:active'], fallback_on: ['error'] },
      },
      state: {
        version: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        workbuddy: {
          enabled: true,
          selectedModel: 'workbuddy-default',
          allowAutoModelSwitch: true,
          autoSwitchScope: 'per_task',
          allowedAutoModels: ['workbuddy-default', 'workbuddy-deep'],
          maxTurns: 15,
          creditFuseLimit: 25,
          officialCredits: 80,
          activeTaskSpentCredits: 3,
          expiringSoon: [],
          quotaSource: 'cli_frame',
          lastSyncAt: null,
        },
        providerSettings: {},
        cooldowns: {},
        quotas: {
          workbuddy: {
            providerId: 'workbuddy',
            driver: 'oauth_credits',
            status: 'ok',
            source: 'manual_reconcile',
            balance: 80,
            currency: 'credits',
          },
        },
        tasks: [],
        ui: { pinnedSlots: ['workbuddy'] },
      },
    };
  }

  it('renders CLI Ready / CLI Missing pill, credit source label, maxTurns, creditFuseLimit, and Reconcile controls', () => {
    const readyHtml = renderCapabilityCard({
      stats: null,
      snapshot: makeSnapshot(true),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
    });
    expect(readyHtml).toContain('CLI Ready');
    expect(readyHtml).toContain('Source: manual_reconcile');
    expect(readyHtml).toContain('data-agy-hub-control="wb-max-turns"');
    expect(readyHtml).toContain('data-agy-hub-control="wb-credits"');
    expect(readyHtml).toContain('data-agy-hub-input="wb-reconcile-credits"');
    expect(readyHtml).toContain('data-agy-hub-control="wb-reconcile"');
    expect(readyHtml).toContain('agy-hub-wb-quad-bar');
    expect(readyHtml).toContain('>80<');
    expect(readyHtml).not.toContain('Balance &amp; Usage');
    expect(readyHtml).not.toContain('Model &amp; Thinking');

    const missingHtml = renderCapabilityCard({
      stats: null,
      snapshot: makeSnapshot(false),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
    });
    expect(missingHtml).toContain('CLI Missing');
  });

  it('dispatches hub:set-workbuddy and hub:reconcile-workbuddy-credits from floatingHub WorkBuddy controls', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const win = dom.window as unknown as Window & typeof globalThis;
    if (!win.matchMedia) {
      win.matchMedia = (() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof win.matchMedia;
    }

    const snap = makeSnapshot(true);
    const mockStats = {
      success: true,
      configured: true,
      balance: null,
      lastRequest: null,
      session: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, reasoningTokens: 0, totalTokens: 0, requests: 0 },
      today: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, reasoningTokens: 0, totalTokens: 0, requests: 0 },
      recent: [],
      sessionEffort: null,
    };
    const invoked: Array<{ channel: string; args: unknown[] }> = [];
    const ipc = {
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args });
        if (channel === 'hub:get-state') return snap;
        if (channel === 'deepseek:get-stats') return mockStats;
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };

    const hub = createFloatingHub({ ipc, document: dom.window.document, window: win });
    hub.setStats(mockStats);
    hub.setSnapshot(snap);

    const popover = hub.popover!;
    const wbDockBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy"]',
    )!;
    expect(wbDockBtn).toBeTruthy();
    wbDockBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    // Trigger maxTurns change
    const maxTurnsInput = popover.querySelector<HTMLInputElement>('[data-agy-hub-control="wb-max-turns"]')!;
    expect(maxTurnsInput).toBeTruthy();
    maxTurnsInput.value = '20';
    maxTurnsInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    // Trigger creditFuseLimit change
    const fuseInput = popover.querySelector<HTMLInputElement>('[data-agy-hub-control="wb-credits"]')!;
    expect(fuseInput).toBeTruthy();
    fuseInput.value = '35';
    fuseInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    // Fill reconcile input and click Reconcile button
    const recInput = popover.querySelector<HTMLInputElement>('[data-agy-hub-input="wb-reconcile-credits"]')!;
    const recBtn = popover.querySelector<HTMLButtonElement>('[data-agy-hub-control="wb-reconcile"]')!;
    expect(recInput).toBeTruthy();
    expect(recBtn).toBeTruthy();
    recInput.value = '123.5';
    recBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    expect(invoked).toContainEqual({ channel: 'hub:set-workbuddy', args: [{ maxTurns: 20 }] });
    expect(invoked).toContainEqual({ channel: 'hub:set-workbuddy', args: [{ creditFuseLimit: 35 }] });
    expect(invoked).toContainEqual({
      channel: 'hub:reconcile-workbuddy-credits',
      args: [{ remainingCredits: 123.5 }],
    });

    hub.destroy();
    dom.window.close();
  });
});
