/**
 * Contract UI v3.4 Stage 2 (§2.1–§2.3) tests:
 *  - Multi-range cumulative tokens + spend tracking (Asia/Shanghai dates)
 *  - Low-quota capsule anomaly red badge count detection
 *  - 6-favorite pinned / dock cap
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  formatOverallSpendLabel,
  formatProviderSpendLabel,
  HubAnalyticsStore,
  shanghaiDayKey,
} from '../hub/analytics';
import { deriveHudVisualTelemetry, type HudVisualSnapshot } from '../hub/hudVisualState';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { HubStateStore, MAX_PINNED_SLOTS } from '../hub/stateStore';
import type {
  HubPublicSnapshot,
  HudMetricRange,
  ProviderQuotaSnapshot,
  VisibleProviderSummary,
} from '../hub/types';
import { renderCapsule } from '../hud/capsuleView';
import {
  MAX_DOCK_PRESETS,
  renderSourceDock,
  selectDockProviders,
} from '../hud/sourceDock';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-v34-stage2-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    try {
      await runtime.stop();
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
});

function httpGetJson(port: number, pathname: string, token: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function makeVisualSnapshot(
  partial: {
    providers?: Array<{ id: string; configured?: boolean }>;
    quotas?: Record<string, Partial<ProviderQuotaSnapshot> & Record<string, unknown>>;
    workbuddy?: Record<string, unknown>;
    deepseek?: Record<string, unknown>;
    disabledProviders?: string[];
    errorAgentCount?: number;
    workbuddyQuad?: { totalRemaining?: number };
  } = {},
): HudVisualSnapshot {
  const state: any = {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null, ...(partial.deepseek ?? {}) },
    workbuddy: {
      enabled: false,
      selectedModel: 'workbuddy-default',
      allowAutoModelSwitch: true,
      autoSwitchScope: 'per_task',
      allowedAutoModels: ['workbuddy-default'],
      maxTurns: 15,
      creditFuseLimit: 0,
      officialCredits: null,
      activeTaskSpentCredits: 0,
      expiringSoon: [],
      quotaSource: 'unconfigured',
      lastSyncAt: null,
      ...(partial.workbuddy ?? {}),
    },
    providerSettings: {},
    cooldowns: {},
    quotas: partial.quotas ?? {},
    tasks: [],
    ui: { pinnedSlots: [] },
    subagentOverrides: {},
    disabledProviders: partial.disabledProviders ?? [],
  };
  const providers = (partial.providers ?? []).map((p) => ({
    id: p.id,
    label: p.id,
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: p.configured !== false,
    models: [],
    thinkingKinds: 'none',
    hasApiKey: true,
  }));
  return {
    version: 1,
    state,
    providers,
    tiers: {},
    cliReady: false,
    activeSubagents: [],
    errorAgentCount: partial.errorAgentCount ?? 0,
    ...(partial.workbuddyQuad ? { workbuddyQuad: partial.workbuddyQuad } : {}),
  } as unknown as HudVisualSnapshot;
}

// ───────────────────────────── §2.1 Multi-range stats ─────────────────────────────

describe('§2.1 multi-range cumulative stats & spend tracking', () => {
  it('aggregates today / yesterday / 7d / 30d in Asia/Shanghai dates with per-provider spend labels', () => {
    const dir = makeTempDir();
    const analytics = new HubAnalyticsStore(dir);
    // 2026-12-15 00:30 Asia/Shanghai (2026-12-14T16:30Z)
    const now = Date.UTC(2026, 11, 14, 16, 30);

    // Today
    analytics.record({
      providerId: 'deepseek',
      timestamp: now,
      inputTokens: 100,
      outputTokens: 50,
      costCny: 1.25,
      requests: 1,
    });
    analytics.record({
      providerId: 'openrouter_free',
      timestamp: now,
      inputTokens: 20,
      outputTokens: 10,
      costUsd: 0.42,
      requests: 1,
    });
    analytics.record({
      providerId: 'workbuddy',
      timestamp: now,
      inputTokens: 20,
      outputTokens: 5,
      creditsSpent: 12.5,
      requests: 1,
    });
    analytics.record({
      providerId: 'google_gemini',
      timestamp: now,
      inputTokens: 30,
      outputTokens: 10,
      window5hUnits: 1.4,
      requests: 1,
    });

    // Yesterday (2026-12-14 Asia/Shanghai)
    analytics.record({
      providerId: 'deepseek',
      timestamp: now - DAY,
      inputTokens: 150,
      outputTokens: 50,
      costCny: 0.75,
      requests: 1,
    });
    analytics.record({
      providerId: 'openrouter_free',
      timestamp: now - DAY,
      inputTokens: 10,
      costUsd: 0.1,
      requests: 1,
    });

    // 6 days ago (inside 7d, not yesterday)
    analytics.record({
      providerId: 'deepseek',
      timestamp: now - 6 * DAY,
      inputTokens: 50,
      costCny: 0.25,
      requests: 1,
    });
    // 7 days ago (outside 7d, inside 30d)
    analytics.record({
      providerId: 'workbuddy',
      timestamp: now - 7 * DAY,
      inputTokens: 100,
      creditsSpent: 5,
      requests: 1,
    });
    // 30 days ago (outside 30d)
    analytics.record({
      providerId: 'google_gemini',
      timestamp: now - 30 * DAY,
      inputTokens: 500,
      window5hUnits: 2,
      requests: 1,
    });

    const stats = analytics.getWindowStats(now);
    const ranges: HudMetricRange[] = ['today', 'yesterday', '7d', '30d'];

    expect(Object.keys(stats.overall).sort()).toEqual([...ranges].sort());
    expect(stats.overall.today).toMatchObject({
      tokens: 245,
      costUsd: 0.42,
      costCny: 1.25,
      creditsSpent: 12.5,
      window5hUnits: 1.4,
      spendLabel: '$0.42 + ¥1.25 + 12.5 pts + 1.4×5h',
    });
    expect(stats.overall.yesterday).toMatchObject({
      tokens: 210,
      costUsd: 0.1,
      costCny: 0.75,
      spendLabel: '$0.10 + ¥0.75',
    });
    expect(stats.overall['7d']).toMatchObject({
      tokens: 505,
      costUsd: 0.52,
      costCny: 2.25,
      creditsSpent: 12.5,
      window5hUnits: 1.4,
    });
    expect(stats.overall['30d']).toMatchObject({
      tokens: 605,
      costUsd: 0.52,
      costCny: 2.25,
      creditsSpent: 17.5,
      window5hUnits: 1.4,
    });

    expect(stats.byProvider.deepseek.today).toEqual({
      tokens: 150,
      spendLabel: '¥1.25',
      costCny: 1.25,
    });
    expect(stats.byProvider.deepseek.yesterday).toEqual({
      tokens: 200,
      spendLabel: '¥0.75',
      costCny: 0.75,
    });
    expect(stats.byProvider.deepseek['7d']).toEqual({
      tokens: 400,
      spendLabel: '¥2.25',
      costCny: 2.25,
    });
    expect(stats.byProvider.openrouter_free.today).toEqual({
      tokens: 30,
      spendLabel: '$0.42',
      costUsd: 0.42,
    });
    expect(stats.byProvider.workbuddy.today).toEqual({
      tokens: 25,
      spendLabel: '12.5 pts',
      creditsSpent: 12.5,
    });
    expect(stats.byProvider.google_gemini.today).toEqual({
      tokens: 40,
      spendLabel: '1.4×5h',
      window5hUnits: 1.4,
    });
    expect(stats.byProvider.google_gemini.yesterday).toEqual({
      tokens: 0,
      spendLabel: '0×5h',
    });
  });

  it('uses Asia/Shanghai calendar day boundaries (UTC+8 midnight)', () => {
    const dir = makeTempDir();
    const analytics = new HubAnalyticsStore(dir);
    const now = Date.UTC(2026, 11, 14, 16, 30); // 2026-12-15 00:30 +08
    expect(shanghaiDayKey(now)).toBe('2026-12-15');
    expect(shanghaiDayKey(Date.UTC(2026, 11, 14, 15, 59))).toBe('2026-12-14');
    expect(shanghaiDayKey(Date.UTC(2026, 11, 14, 16, 0))).toBe('2026-12-15');

    analytics.record({
      providerId: 'deepseek',
      timestamp: Date.UTC(2026, 11, 14, 15, 59), // 2026-12-14 23:59 +08 = yesterday
      inputTokens: 10,
      costCny: 0.1,
    });
    analytics.record({
      providerId: 'deepseek',
      timestamp: Date.UTC(2026, 11, 14, 16, 1), // 2026-12-15 00:01 +08 = today
      inputTokens: 20,
      costCny: 0.2,
    });

    const stats = analytics.getWindowStats(now);
    expect(stats.byProvider.deepseek.today).toMatchObject({
      tokens: 20,
      costCny: 0.2,
      spendLabel: '¥0.20',
    });
    expect(stats.byProvider.deepseek.yesterday).toMatchObject({
      tokens: 10,
      costCny: 0.1,
      spendLabel: '¥0.10',
    });
  });

  it('formats spend by provider currency/unit and respects known balance currency overrides', () => {
    expect(formatProviderSpendLabel({ costUsd: 0.42 }, 'openrouter_free')).toBe('$0.42');
    expect(formatProviderSpendLabel({ costCny: 1.25 }, 'deepseek')).toBe('¥1.25');
    expect(formatProviderSpendLabel({ creditsSpent: 12.5 }, 'workbuddy')).toBe('12.5 pts');
    expect(formatProviderSpendLabel({ window5hUnits: 1.4 }, 'google_gemini')).toBe('1.4×5h');
    expect(formatProviderSpendLabel({}, 'deepseek')).toBe('¥0.00');
    expect(formatProviderSpendLabel({}, 'workbuddy')).toBe('0 pts');
    expect(formatProviderSpendLabel({}, 'google_gemini')).toBe('0×5h');
    expect(formatProviderSpendLabel({}, 'openrouter_free')).toBe('$0.00');
    expect(formatOverallSpendLabel({})).toBe('$0.00');

    // Provider balance currency hint overrides provider default unit ordering.
    expect(formatProviderSpendLabel({ costUsd: 0.42 }, 'deepseek', 'USD')).toBe('$0.42');
    expect(formatProviderSpendLabel({ costCny: 1.25 }, 'openrouter_free', 'CNY')).toBe('¥1.25');

    const dir = makeTempDir();
    const analytics = new HubAnalyticsStore(dir);
    const now = Date.UTC(2026, 11, 14, 16, 30);
    analytics.record({
      providerId: 'deepseek',
      timestamp: now,
      inputTokens: 10,
      costUsd: 0.42,
    });
    analytics.record({
      providerId: 'openrouter_free',
      timestamp: now,
      inputTokens: 10,
      costCny: 1.25,
    });

    const overridden = analytics.getWindowStats(now, {
      currencyByProvider: { deepseek: 'USD', openrouter_free: 'CNY' },
    });
    expect(overridden.byProvider.deepseek.today).toMatchObject({
      costUsd: 0.42,
      spendLabel: '$0.42',
    });
    expect(overridden.byProvider.openrouter_free.today).toMatchObject({
      costCny: 1.25,
      spendLabel: '¥1.25',
    });
  });

  it('loads legacy analytics.json without spend fields and records new spend fields alongside tokens', () => {
    const dir = makeTempDir();
    const now = Date.UTC(2026, 11, 14, 16, 30);
    const legacy = {
      version: 1,
      providers: {
        deepseek: {
          hourly: {
            '2026-12-14T16': {
              inputCacheHit: 0,
              inputCacheMiss: 100,
              output: 20,
              totalTokens: 120,
              requests: 1,
              speedSum: 0,
              speedCount: 0,
            },
          },
          daily: {
            '2026-12-15': {
              inputCacheHit: 0,
              inputCacheMiss: 100,
              output: 20,
              totalTokens: 120,
              requests: 1,
              speedSum: 0,
              speedCount: 0,
            },
          },
          monthly: {
            '2026-12': {
              inputCacheHit: 0,
              inputCacheMiss: 100,
              output: 20,
              totalTokens: 120,
              requests: 1,
              speedSum: 0,
              speedCount: 0,
            },
          },
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'analytics.json'), JSON.stringify(legacy), 'utf8');

    const store = new HubAnalyticsStore(dir);
    const before = store.getWindowStats(now);
    expect(before.byProvider.deepseek.today).toMatchObject({
      tokens: 120,
      spendLabel: '¥0.00',
    });
    // Contract UI v3.9 §1: legacy DeepSeek buckets with costCny=0 retroactively estimate CNY cost
    // (100 cache-miss @ ¥2.0/1M + 20 output @ ¥3.0/1M = ¥0.00026).
    expect(before.byProvider.deepseek.today.costCny).toBeCloseTo(0.00026, 6);

    store.record({
      providerId: 'deepseek',
      timestamp: now,
      inputTokens: 40,
      outputTokens: 10,
      costCny: 2.5,
      requests: 1,
    });

    const reloaded = new HubAnalyticsStore(dir);
    expect(reloaded.getWindowStats(now).byProvider.deepseek.today).toMatchObject({
      tokens: 170,
      costCny: 2.5,
      spendLabel: '¥2.50',
    });

    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'analytics.json'), 'utf8'));
    expect(persisted.providers.deepseek.daily['2026-12-15'].costCny).toBe(2.5);
  });

  it('exposes windowStats on runtime snapshots and HTTP /_hub/state from live spend events', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: { OPENROUTER_API_KEY: 'test-key' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    runtime.handleProxyActivity({
      phase: 'start',
      id: 'p1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    runtime.handleProxyActivity({
      phase: 'end',
      id: 'p1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      outcome: 'completed',
      inputTokens: 100,
      outputTokens: 50,
      costCny: 1.25,
      requests: 1,
    });
    runtime.handleProxyActivity({
      phase: 'start',
      id: 'p2',
      providerId: 'workbuddy',
      modelId: 'workbuddy-default',
    });
    runtime.handleProxyActivity({
      phase: 'end',
      id: 'p2',
      providerId: 'workbuddy',
      modelId: 'workbuddy-default',
      outcome: 'completed',
      inputTokens: 20,
      outputTokens: 5,
      creditsSpent: 12.5,
      requests: 1,
    });

    const snap = runtime.getPublicSnapshot();
    expect(snap.windowStats).toBeDefined();
    expect(snap.windowStats?.byProvider.deepseek?.today).toMatchObject({
      tokens: 150,
      costCny: 1.25,
      spendLabel: '¥1.25',
    });
    expect(snap.windowStats?.byProvider.workbuddy?.today).toMatchObject({
      tokens: 25,
      creditsSpent: 12.5,
      spendLabel: '12.5 pts',
    });
    expect(snap.windowStats?.byProvider.openrouter_free?.today).toEqual({
      tokens: 0,
      spendLabel: '$0.00',
    });
    expect(snap.windowStats?.overall?.today?.tokens).toBe(175);

    const httpState = await httpGetJson(runtime.port, '/_hub/state', runtime.token);
    expect(httpState.status).toBe(200);
    expect(httpState.body.windowStats?.byProvider.workbuddy?.today).toMatchObject({
      tokens: 25,
      creditsSpent: 12.5,
      spendLabel: '12.5 pts',
    });
    expect(httpState.body.windowStats?.overall?.today?.tokens).toBe(175);

    // Known provider balance currency (USD on DeepSeek) is respected.
    runtime.store.updateQuota({
      providerId: 'deepseek',
      driver: 'balance_api',
      status: 'ok',
      source: 'balance_api',
      balance: 42,
      currency: 'USD',
    });
    runtime.handleProxyActivity({
      phase: 'start',
      id: 'p3',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    runtime.handleProxyActivity({
      phase: 'end',
      id: 'p3',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      outcome: 'completed',
      inputTokens: 10,
      costUsd: 0.5,
      requests: 1,
    });
    const deepseekToday = runtime.getPublicSnapshot().windowStats?.byProvider.deepseek?.today;
    expect(deepseekToday).toMatchObject({
      costUsd: 0.5,
      costCny: 1.25,
      spendLabel: '$0.50 + ¥1.25',
    });
  });

  it('records spend fields passed through external telemetry reports', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    const payload = JSON.stringify({
      id: 'ext-1',
      phase: 'end',
      providerId: 'openrouter_free',
      modelId: 'llama-free',
      inputTokens: 40,
      outputTokens: 10,
      costUsd: 0.35,
      requests: 1,
    });
    const post = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: runtime.port,
          path: '/_hub/telemetry/report',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${runtime.token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            let body: any = {};
            try {
              body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              /* ignore */
            }
            resolve({ status: res.statusCode ?? 0, body });
          });
        },
      );
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    expect(post.status).toBe(200);
    expect(
      runtime.getPublicSnapshot().windowStats?.byProvider.openrouter_free?.today,
    ).toMatchObject({
      tokens: 50,
      costUsd: 0.35,
      spendLabel: '$0.35',
    });
  });
});

// ───────────────────────────── §2.2 Low-quota anomaly badge ─────────────────────────────

describe('§2.2 low-quota capsule anomaly red badge', () => {
  it('counts CNY < 10, USD <= 1, WorkBuddy credits <= 20 or exhausted, and rolling 5h <= 10%', () => {
    const cnyLow = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'deepseek' }],
        quotas: {
          deepseek: {
            providerId: 'deepseek',
            driver: 'balance_api',
            status: 'ok',
            source: 'balance_api',
            balance: 9.99,
            currency: 'CNY',
          },
        },
      }),
      2000,
    );
    expect(cnyLow.anomalyCount).toBe(1);
    expect(cnyLow.anomalyLevel).toBe(2);
    expect(cnyLow.phase).toBe('anomaly_low');

    const cnyAtThreshold = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'deepseek' }],
        quotas: {
          deepseek: {
            providerId: 'deepseek',
            driver: 'balance_api',
            status: 'ok',
            source: 'balance_api',
            balance: 10,
            currency: 'CNY',
          },
        },
      }),
      2000,
    );
    expect(cnyAtThreshold.anomalyCount).toBe(0);
    expect(cnyAtThreshold.anomalyLevel).toBe(0);

    const usdLow = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'openrouter' }],
        quotas: {
          openrouter: {
            providerId: 'openrouter',
            driver: 'balance_api',
            status: 'ok',
            source: 'openrouter',
            balance: 1,
            currency: 'USD',
          },
        },
      }),
      2000,
    );
    expect(usdLow.anomalyCount).toBe(1);
    expect(usdLow.anomalyLevel).toBe(2);

    const usdAbove = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'openrouter' }],
        quotas: {
          openrouter: {
            providerId: 'openrouter',
            driver: 'balance_api',
            status: 'ok',
            source: 'openrouter',
            balance: 1.01,
            currency: 'USD',
          },
        },
      }),
      2000,
    );
    expect(usdAbove.anomalyCount).toBe(0);

    const wbLow = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'workbuddy' }],
        workbuddy: { enabled: true, officialCredits: 20, quotaSource: 'oauth' },
      }),
      2000,
    );
    expect(wbLow.anomalyCount).toBe(1);
    expect(wbLow.anomalyLevel).toBe(2);

    const wbExhausted = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'workbuddy' }],
        workbuddy: { enabled: true, officialCredits: null, quotaSource: 'cli_frame' },
        quotas: {
          workbuddy: {
            providerId: 'workbuddy',
            driver: 'oauth_credits',
            status: 'exhausted',
            source: 'cli_frame',
            balance: 0,
            currency: 'credits',
          },
        },
      }),
      2000,
    );
    expect(wbExhausted.anomalyCount).toBe(1);
    expect(wbExhausted.anomalyLevel).toBe(2);

    const wbAbove = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'workbuddy' }],
        workbuddy: { enabled: true, officialCredits: 21, quotaSource: 'oauth' },
      }),
      2000,
    );
    expect(wbAbove.anomalyCount).toBe(0);

    // Minimal snapshot with officialCredits set but legacy/default quotaSource still counts.
    const wbMinimal = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        workbuddy: { officialCredits: 15, quotaSource: 'unconfigured' },
      }),
      2000,
    );
    expect(wbMinimal.anomalyCount).toBe(1);
    expect(wbMinimal.anomalyLevel).toBe(2);

    const wbQuadLow = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        workbuddy: { enabled: true, officialCredits: null, quotaSource: 'oauth' },
        workbuddyQuad: { totalRemaining: 10 },
      }),
      2000,
    );
    expect(wbQuadLow.anomalyCount).toBe(1);

    // Legacy unconfigured snapshot (quotaSource 'none', providers empty) never alerts.
    const wbLegacyNone = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        workbuddy: { enabled: false, officialCredits: 0, quotaSource: 'none' },
      }),
      2000,
    );
    expect(wbLegacyNone.anomalyCount).toBe(0);

    const rollingLow = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'google_gemini' }],
        quotas: {
          google_gemini: {
            providerId: 'google_gemini',
            driver: 'rate_limit',
            status: 'ok',
            source: 'google',
            window5hRemainingPct: 10,
          },
        },
      }),
      2000,
    );
    expect(rollingLow.anomalyCount).toBe(1);
    expect(rollingLow.anomalyLevel).toBe(2);

    const rollingFractionLow = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'google_gemini' }],
        quotas: {
          google_gemini: {
            providerId: 'google_gemini',
            driver: 'rate_limit',
            status: 'ok',
            source: 'google',
            fiveHourWindow: { remainingFraction: 0.05 },
          },
        },
      }),
      2000,
    );
    expect(rollingFractionLow.anomalyCount).toBe(1);

    const rollingAbove = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'google_gemini' }],
        quotas: {
          google_gemini: {
            providerId: 'google_gemini',
            driver: 'rate_limit',
            status: 'ok',
            source: 'google',
            window5hRemainingPct: 10.1,
          },
        },
      }),
      2000,
    );
    expect(rollingAbove.anomalyCount).toBe(0);
  });

  it('ignores disabled or unconfigured providers', () => {
    const disabled = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'deepseek' }],
        disabledProviders: ['deepseek'],
        quotas: {
          deepseek: {
            providerId: 'deepseek',
            driver: 'balance_api',
            status: 'ok',
            source: 'balance_api',
            balance: 1,
            currency: 'CNY',
          },
        },
      }),
      2000,
    );
    expect(disabled.anomalyCount).toBe(0);

    const unconfigured = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'deepseek', configured: false }],
        quotas: {
          deepseek: {
            providerId: 'deepseek',
            driver: 'balance_api',
            status: 'ok',
            source: 'balance_api',
            balance: 1,
            currency: 'CNY',
          },
        },
      }),
      2000,
    );
    expect(unconfigured.anomalyCount).toBe(0);

    const wbUnconfigured = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        providers: [{ id: 'workbuddy', configured: false }],
        workbuddy: { enabled: false, officialCredits: 0, quotaSource: 'none' },
      }),
      2000,
    );
    expect(wbUnconfigured.anomalyCount).toBe(0);
  });

  it('sums multiple low-quota issues and renders the exact count in the capsule badge', () => {
    const snapshot = makeVisualSnapshot({
      providers: [
        { id: 'deepseek' },
        { id: 'openrouter' },
        { id: 'workbuddy' },
        { id: 'google_gemini' },
      ],
      workbuddy: { enabled: true, officialCredits: 10, quotaSource: 'oauth' },
      quotas: {
        deepseek: {
          providerId: 'deepseek',
          driver: 'balance_api',
          status: 'ok',
          source: 'balance_api',
          balance: 2,
          currency: 'CNY',
        },
        openrouter: {
          providerId: 'openrouter',
          driver: 'balance_api',
          status: 'ok',
          source: 'openrouter',
          balance: 0.5,
          currency: 'USD',
        },
        google_gemini: {
          providerId: 'google_gemini',
          driver: 'rate_limit',
          status: 'ok',
          source: 'google',
          window5hRemainingPct: 5,
        },
      },
    });

    const visual = deriveHudVisualTelemetry(snapshot, 2000);
    expect(visual.anomalyCount).toBe(4);
    expect(visual.anomalyLevel).toBeGreaterThanOrEqual(2);
    expect(visual.phase).toBe('anomaly_low');

    const withVisual = { ...snapshot, visualState: visual } as HubPublicSnapshot;
    const html = renderCapsule({ stats: null, snapshot: withVisual, flash: null, now: 2000 });
    expect(html).toMatch(/class="ag-cap-badge"[^>]*>4<\/span>/);
    expect(html).toContain('agy-hub-alert-red');

    // Fallback path (legacy snapshot without visualState) derives the same badge count.
    const fallbackHtml = renderCapsule({
      stats: null,
      snapshot: snapshot as unknown as HubPublicSnapshot,
      flash: null,
      now: 2000,
    });
    expect(fallbackHtml).toMatch(/class="ag-cap-badge"[^>]*>4<\/span>/);
  });

  it('adds low-quota issues on top of activity anomaly counts', () => {
    const snapshot = makeVisualSnapshot({
      providers: [{ id: 'deepseek' }],
      errorAgentCount: 1,
      quotas: {
        deepseek: {
          providerId: 'deepseek',
          driver: 'balance_api',
          status: 'ok',
          source: 'balance_api',
          balance: 3,
          currency: 'CNY',
        },
      },
    });
    const visual = deriveHudVisualTelemetry(snapshot, 2000);
    expect(visual.anomalyCount).toBe(2);
    expect(visual.anomalyLevel).toBeGreaterThanOrEqual(2);
  });
});

// ───────────────────────────── §2.3 6-favorite cap ─────────────────────────────

describe('§2.3 6-favorite cap', () => {
  it('caps ui.pinnedSlots at 6 (excluding Hub keystone) in HubStateStore and on load', () => {
    expect(MAX_PINNED_SLOTS).toBe(6);
    const dir = makeTempDir();
    const store = new HubStateStore({ dataDir: dir, watch: false });
    expect(
      store.setPinnedSlots(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']).ui.pinnedSlots,
    ).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(
      store.setPinnedSlots(['overview', 'a', 'a', 'b', 'c', 'd', 'e', 'f', 'g']).ui.pinnedSlots,
    ).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(store.setPinnedSlots([]).ui.pinnedSlots).toEqual([]);

    const persisted = store.getState();
    const oversized = {
      ...persisted,
      ui: { pinnedSlots: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'] },
    };
    fs.writeFileSync(
      path.join(dir, 'hub', 'hub-state.json'),
      JSON.stringify(oversized, null, 2),
      'utf8',
    );
    const reloaded = new HubStateStore({ dataDir: dir, watch: false });
    expect(reloaded.getState().ui.pinnedSlots).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    reloaded.dispose();
    store.dispose();
  });

  it('caps dock presets at 6 while always rendering the Hub keystone separately', () => {
    expect(MAX_DOCK_PRESETS).toBe(6);
    const providers: VisibleProviderSummary[] = Array.from({ length: 8 }, (_, i) => ({
      id: `p${i + 1}`,
      label: `Provider ${i + 1}`,
      driver: 'api_agent',
      quota_driver: 'balance_api',
      configured: true,
      models: [],
      thinkingKinds: 'none',
      hasApiKey: true,
    }));
    const pinned = providers.map((p) => p.id);
    expect(selectDockProviders(providers, pinned).map((p) => p.id)).toEqual([
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
      'p6',
    ]);
    // Keystone id ('overview') never consumes a favorite slot.
    expect(
      selectDockProviders(providers, ['overview', ...pinned]).map((p) => p.id),
    ).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);

    const html = renderSourceDock({
      providers,
      pinnedSlots: pinned,
      activeProviderId: 'overview',
    });
    expect((html.match(/data-agy-hub-control="select-provider"/g) ?? []).length).toBe(7);
    expect(html).toContain('data-agy-hub-value="overview"');
    expect(html).toContain('data-agy-hub-value="p6"');
    expect(html).not.toContain('data-agy-hub-value="p7"');
    expect(html).not.toContain('data-agy-hub-value="p8"');
  });
});
