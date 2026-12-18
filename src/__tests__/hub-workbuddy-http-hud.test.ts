import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { TaskManager } from '../hub/taskManager';
import { CliSubagentError } from '../hub/drivers/cliSubagent';
import { renderCapabilityCard, renderSourceRail } from '../hud/providerCards';
import type { HubPublicSnapshot, WorkbuddyV2Snapshot } from '../hud/types';

const tmpDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wb-v2-http-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.stop();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('WorkBuddy v2 HTTP routes & runtime wiring', () => {
  it('serves all /_hub/workbuddy/* routes end-to-end', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false });
    runtimes.push(runtime);

    // 1. GET /_hub/workbuddy/snapshot
    const snap1 = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/workbuddy/snapshot');
    expect(snap1.status).toBe(200);
    expect(snap1.json.ok).toBe(true);
    expect(snap1.json.models.models.length).toBeGreaterThanOrEqual(9);
    expect(snap1.json.quad.version).toBe(2);

    // 2. POST /_hub/workbuddy/models/refresh
    const refreshed = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/models/refresh', {});
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.ok).toBe(true);
    expect(refreshed.json.snapshot.lastSyncedAt).toBeTruthy();

    // 3. POST /_hub/workbuddy/models/select
    const selected = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/models/select', {
      modelId: 'Hy4 flash',
    });
    expect(selected.status).toBe(200);
    expect(selected.json.snapshot.selectedModelId).toBe('Hy4 flash');
    expect(runtime.store.getState().workbuddy.selectedModel).toBe('Hy4 flash');

    // 4. PUT & DELETE /_hub/workbuddy/models/override
    const putRes = await hubFetch(runtime.port, runtime.token, 'PUT', '/_hub/workbuddy/models/override', {
      modelId: 'Fast',
      override: { multiplier: 0.25 },
    });
    expect(putRes.status).toBe(200);
    const fastModel = putRes.json.snapshot.models.find((m: any) => m.id === 'Fast');
    expect(fastModel.multiplier).toBe(0.25);
    expect(fastModel.overridden).toBe(true);

    const delRes = await hubFetch(
      runtime.port,
      runtime.token,
      'DELETE',
      '/_hub/workbuddy/models/override?modelId=Fast',
    );
    expect(delRes.status).toBe(200);
    const fastReset = delRes.json.snapshot.models.find((m: any) => m.id === 'Fast');
    expect(fastReset.multiplier).toBe(0.15);

    // 5. POST /_hub/workbuddy/reconcile with expiringAmount & expiresAt
    const expiresAt = new Date(Date.now() + 12 * 3600_000).toISOString();
    const rec = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/reconcile', {
      remainingCredits: 120,
      expiringAmount: 20,
      expiresAt,
      note: 'manual check',
    });
    expect(rec.status).toBe(200);
    expect(rec.json.ok).toBe(true);
    expect(rec.json.quad.totalRemaining).toBe(120);
    expect(rec.json.quad.expiringSoonCredits).toBe(20);

    // 6. POST /_hub/workbuddy/checkin/mark & /claim
    const claimSkipped = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/checkin/claim', {});
    expect(claimSkipped.status).toBe(200);
    expect(claimSkipped.json.result.skipped).toBe(true);

    const marked = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/checkin/mark', {
      source: 'test',
    });
    expect(marked.status).toBe(200);
    expect(marked.json.checkin.mode).toBe('client_link_only');
    expect(marked.json.checkin.serverVerified).toBe(false);
    expect(marked.json.checkin.localDismissedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // Explicit dismiss route mirrors the legacy mark route (local dismiss only).
    const dismissed = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/checkin/dismiss-today', {
      source: 'test',
    });
    expect(dismissed.status).toBe(200);
    expect(dismissed.json.checkin.mode).toBe('client_link_only');
    expect(dismissed.json.checkin.serverVerified).toBe(false);
    expect(dismissed.json.checkin.localDismissedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // 7. POST /_hub/workbuddy/health/reset
    runtime.quota.oauthCredits.pauseCredentialHealth('token expired', 401);
    expect(runtime.quota.oauthCredits.getQuadState().credentialHealth.status).toBe('paused');
    const reset = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/health/reset', {
      cliInstalled: true,
      cliVersion: '2.0.0',
    });
    expect(reset.status).toBe(200);
    expect(reset.json.credentialHealth.status).toBe('unknown');
    expect(reset.json.credentialHealth.cliVersion).toBe('2.0.0');
  });

  it('wires TaskManager CLI completion (drift + daily usage + health) and normalized CLI errors', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false });
    runtimes.push(runtime);

    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'workbuddy' });
    runtime.store.setWorkbuddyConfig({
      enabled: true,
      selectedModel: 'Hy4 flash',
      auth: { state: 'unverified_local', verifiedAt: null },
    });
    runtime.quota.oauthCredits.setPackages([{ id: 'base', remaining: 50 }]);

    const tm = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      runCliTask: async () => ({
        text: 'done',
        model: 'Hy4 flash',
        sessionId: 'sess-1',
        usage: { input: 1000, output: 200, cached: 500, cacheWrite: 100, reasoning: 0, creditsUsed: 2, costUsd: 0 },
      }),
    });

    await tm.runDelegate({ prompt: 'hello', workbuddy_model: 'Hy4 flash' });

    const quad = runtime.quota.oauthCredits.getQuadState();
    expect(quad.totalRemaining).toBe(48);
    expect(quad.todayUsage.inputTokens).toBe(1000);
    expect(quad.todayUsage.cacheReadTokens).toBe(500);
    expect(quad.todayUsage.cacheWriteTokens).toBe(100);
    expect(quad.credentialHealth.status).toBe('healthy');

    const hy4 = runtime.workbuddyModels.getSnapshot().models.find((m) => m.id === 'Hy4 flash');
    expect(hy4?.driftDetected).toBe(true);
    expect(hy4?.badge).toBeNull();

    // Normalized auth_expired -> pauseCredentialHealth
    runtime.store.setWorkbuddyConfig({ selectedModel: 'Fast' });
    const tmAuth = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      runCliTask: async () => {
        throw new CliSubagentError('CLI_ERROR', '401 unauthorized', { errorCategory: 'auth_expired' });
      },
    });
    await expect(tmAuth.runDelegate({ prompt: 'fail auth', workbuddy_model: 'Fast' })).rejects.toThrow();
    expect(runtime.quota.oauthCredits.getQuadState().credentialHealth.status).toBe('paused');

    // Normalized pro_required -> setModelCooldown
    runtime.store.setWorkbuddyConfig({ selectedModel: 'Fast', auth: { state: 'unverified_local', verifiedAt: null } });
    runtime.quota.oauthCredits.resetCredentialHealth(true, '2.0.0');
    const tmPro = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      runCliTask: async () => {
        throw new CliSubagentError('CLI_ERROR', 'pro plan required', { errorCategory: 'pro_required' });
      },
    });
    await expect(tmPro.runDelegate({ prompt: 'fail pro', workbuddy_model: 'Fast' })).rejects.toThrow();
    expect(runtime.quota.oauthCredits.isModelCoolingDown('Fast')).toBe(true);
  });
});

describe('WorkBuddy v3.1 Thin HUD rendering', () => {
  const baseSnapshot: HubPublicSnapshot = {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      {
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        configured: true,
        thinkingKinds: 'none',
        models: [{ id: 'Fast', context_window: 128000 }],
      },
    ],
    state: {
      version: 1,
      updatedAt: new Date().toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'workbuddy' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'off', balanceCny: null },
      workbuddy: {
        enabled: true,
        selectedModel: 'Fast',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 20,
        creditFuseLimit: 10,
        officialCredits: 88,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'local_ledger',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
    },
  };

  const wbSnap: WorkbuddyV2Snapshot = {
    success: true,
    cliReady: true,
    models: {
      selectedModelId: 'Fast',
      syncSource: 'cli',
      models: [
        { id: 'Fast', label: 'Fast', multiplier: 0.15, iconKey: 'tencent', source: 'cli' },
        {
          id: 'Hy4 flash',
          label: 'Hy4 flash',
          multiplier: 0,
          badge: 'free_now',
          iconKey: 'hunyuan',
          source: 'cli',
          fetchedAt: new Date().toISOString(),
        },
        {
          id: 'Deepseek-V4.1-Flash',
          label: 'Deepseek-V4.1-Flash',
          multiplier: 0,
          badge: 'free_now',
          staleFreeBadge: true,
          driftDetected: true,
          iconKey: 'deepseek',
          source: 'preset',
        },
        {
          id: 'GPT-6-Astra',
          label: 'GPT-6-Astra',
          multiplier: 6.67,
          badge: 'pro_only',
          iconKey: 'openai',
          source: 'cli',
        },
      ],
    },
    quad: {
      version: 2,
      expiringSoonWindowHours: 48,
      todayUsage: {
        date: '2026-12-14',
        inputTokens: 4000,
        cacheReadTokens: 6000,
        cacheWriteTokens: 500,
        outputTokens: 1500,
        estimatedCreditsSpent: 1.5,
      },
      checkin: { mode: 'manual_link' },
      credentialHealth: { status: 'healthy', cliInstalled: true, consecutiveFailures: 0 },
      totalRemaining: 88,
      expiringSoonCredits: 12,
      billableTokens: 6000,
      cacheHitRate: 0.6,
      actionAlerts: [{ code: 'checkin_unclaimed', severity: 'info', message: 'Daily check-in not claimed yet today.' }],
    },
  };

  it('renders Quad Status Bar, 1:1 Visual Model Picker Dropdown, and Dock Alert Dot', () => {
    const html = renderCapabilityCard({
      stats: null,
      snapshot: baseSnapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
      workbuddySnapshot: wbSnap,
      wbModelDropdownOpen: true,
    });

    expect(html).toContain('agy-hub-wb-quad-bar');
    expect(html).toContain('88');
    expect(html).toContain('exp &lt;48h (12)');
    expect(html).toContain('Cache 60%');
    expect(html).toContain('今日未签到');
    expect(html).toContain('打开客户端签到');
    expect(html).toContain('今日不再提醒');
    expect(html).toContain('wb-checkin-claim');
    expect(html).toContain('wb-checkin-dismiss');
    expect(html).not.toContain('Claimed today');
    expect(html).not.toContain('✓ 已领');
    expect(html).toContain('Re-check');

    expect(html).toContain('agy-hub-wb-dropdown--open');
    expect(html).toContain('↻ Refresh');
    expect(html).toContain('agy-hub-wb-badge--free');
    expect(html).toContain('agy-hub-wb-badge--pro');
    expect(html).toContain('agy-hub-wb-badge--stale');
    expect(html).toContain('agy-hub-wb-badge--drift');
    expect(html).toContain('0.15x');
    expect(html).toContain('6.67x');
    expect(html).toContain('agy-hub-wb-check');

    const dockSnapshot: HubPublicSnapshot = {
      ...baseSnapshot,
      state: { ...baseSnapshot.state, ui: { pinnedSlots: ['workbuddy'] } },
    };
    const dockHtml = renderSourceRail({
      stats: null,
      snapshot: dockSnapshot,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
      workbuddySnapshot: wbSnap,
    });
    expect(dockHtml).toContain('agy-hub-wb-alert-dot');
  });
});
