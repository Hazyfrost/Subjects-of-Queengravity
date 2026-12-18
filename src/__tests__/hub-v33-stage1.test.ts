/**
 * Contract UI v3.3 Stage 1 (§1.1–§1.5) tests:
 *  - 2-tier WorkBuddy routing merge + legacy `workbuddy_cli` migration
 *  - per-provider `providerStats` telemetry & analytics projection
 *  - default `ui.pinnedSlots: ['deepseek']`
 *  - provider config update / add custom provider (HTTP + atomic reload + masking)
 *  - WorkBuddy free-model quota probe, stream extractor & reconcile API
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  createDefaultTiersConfig,
  loadHubConfigs,
} from '../hub/config';
import { HubStateStore } from '../hub/stateStore';
import { TaskManager } from '../hub/taskManager';
import { QuotaManager } from '../hub/quota';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { rankFreeThenCheapCandidates } from '../hub/costRouter';
import { selectCandidates } from '../hub/fallbackRouter';
import { evaluateNativeSubagentPolicy, evaluatePolicy } from '../hub/policyGuard';
import { buildProviderStats, applyDeepseekStatsFallback } from '../hub/telemetry';
import { HubAnalyticsStore } from '../hub/analytics';
import { OAuthCreditsQuota } from '../hub/quota/oauthCredits';
import {
  extractFreeQuotaFromStreamFrame,
  extractFreeQuotaFromStreamJson,
  probeWorkbuddyFreeQuota,
} from '../hub/workbuddyModels';
import { createStreamJsonAccumulator } from '../hub/drivers/cliSubagent';
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  TiersConfigFile,
} from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-v33-stage1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json: any = raw;
          try {
            json = JSON.parse(raw);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode ?? 0, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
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
});

function provider(
  id: string,
  models: ProviderModelSpec[],
  extra: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    models,
    ...extra,
  };
}

function baseState(overrides: Partial<HubState> = {}): HubState {
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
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
    },
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    subagentOverrides: {},
    disabledProviders: [],
    ...overrides,
  };
}

function configs(
  providers: ProviderConfig[],
  tiers: TiersConfigFile['tiers'] = createDefaultTiersConfig().tiers,
): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return {
    providers: { version: 1, providers },
    tiers: { version: 1, tiers },
  };
}

// ───────────────────────────── §1.1 Routing merge ─────────────────────────────

describe('§1.1 WorkBuddy CLI merge into free_first & cheap_workhorse', () => {
  it('default tiers expose only free_first and cheap_workhorse with merged WorkBuddy entries', () => {
    const tiers = createDefaultTiersConfig();
    expect(Object.keys(tiers.tiers).sort()).toEqual(['cheap_workhorse', 'free_first']);
    expect(tiers.tiers.free_first.label).toBe('Free First');
    expect(tiers.tiers.free_first.chain).toEqual(
      expect.arrayContaining([
        'workbuddy-cn:free',
        'workbuddy-intl:free',
        'openrouter_free',
        'ollama',
      ]),
    );
    expect(tiers.tiers.cheap_workhorse.label).toBe('Workhorse');
    expect(tiers.tiers.cheap_workhorse.chain).toEqual(
      expect.arrayContaining(['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost']),
    );
    expect(tiers.tiers.workbuddy_cli).toBeUndefined();
  });

  it('migrates legacy persisted tiers.json to the two merged tiers', () => {
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          free_first: {
            label: 'Free First',
            chain: ['openrouter_free', 'google_gemini', 'deepseek'],
            fallback_on: ['429'],
          },
          cheap_workhorse: {
            label: 'Cheap Workhorse',
            chain: ['deepseek', 'zhipu', 'dashscope', 'minimax'],
            fallback_on: ['429'],
          },
          workbuddy_cli: {
            label: 'WorkBuddy CLI',
            chain: ['workbuddy'],
            fallback_on: ['429'],
          },
        },
      }),
      'utf8',
    );
    const loaded = loadHubConfigs(hubDir);
    expect(Object.keys(loaded.tiers.tiers).sort()).toEqual(['cheap_workhorse', 'free_first']);
    expect(loaded.tiers.tiers.free_first.chain).toContain('ollama');
    expect(loaded.tiers.tiers.free_first.chain).toContain('workbuddy-cn:free');
    expect(loaded.tiers.tiers.free_first.chain).toContain('workbuddy-intl:free');
    expect(loaded.tiers.tiers.cheap_workhorse.label).toBe('Workhorse');
    expect(loaded.tiers.tiers.cheap_workhorse.chain).toContain('workbuddy-cn:lowcost');
  });

  it('rankFreeThenCheapCandidates includes WorkBuddy free_now models and <=0.35x models independently per provider', () => {
    const now = Date.now();
    const allProviders = [
      provider('openrouter_free', [
        { id: 'llama-free', context_window: 128000, is_free: true },
      ]),
      provider(
        'ollama',
        [{ id: 'qwen-local', context_window: 128000, price_per_1m_in: 5, price_per_1m_out: 5 }],
        { category: 'local', quota_driver: 'local_ledger' },
      ),
      provider('deepseek', [
        { id: 'deepseek-chat', context_window: 128000, price_per_1m_in: 0.27, price_per_1m_out: 1.1 },
      ]),
      provider('workbuddy', [{ id: 'workbuddy-default', context_window: 200000 }], {
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
      }),
    ];
    const ranked = rankFreeThenCheapCandidates({
      state: baseState(),
      configs: configs(allProviders),
      visibleProviderIds: new Set(allProviders.map((p) => p.id)),
      estimatedTokens: 1000,
      now,
    });
    const freeKeys = ranked.filter((c) => c.costTier === 'free').map((c) => c.nodeKey);
    const cheapKeys = ranked.filter((c) => c.costTier === 'cheap').map((c) => c.nodeKey);

    expect(freeKeys).toEqual(
      expect.arrayContaining([
        'openrouter_free:llama-free',
        'ollama:qwen-local',
        'workbuddy:Hy4 flash',
        'workbuddy:Deepseek-V4.1-Flash',
      ]),
    );
    expect(cheapKeys).toEqual(
      expect.arrayContaining([
        'deepseek:deepseek-chat',
        'workbuddy:Fast',
        'workbuddy:Hy4',
        'workbuddy:MiniMax-M4',
      ]),
    );
    expect(cheapKeys).not.toContain('workbuddy:Max');
    expect(cheapKeys).not.toContain('workbuddy:GPT-6-Astra');
    expect(cheapKeys).not.toContain('workbuddy:GPT-6.2-Astra');
    expect(cheapKeys).not.toContain('workbuddy:GPT-6.2-Sol');
  });

  it('excludes drifted and cooled-down WorkBuddy free models from ranking', () => {
    const now = Date.now();
    const workbuddy = provider('workbuddy', [{ id: 'workbuddy-default', context_window: 200000 }], {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
    });
    const ranked = rankFreeThenCheapCandidates({
      state: baseState({
        cooldowns: {
          'workbuddy:Deepseek-V4.1-Flash': {
            until: new Date(now + 60_000).toISOString(),
            reason: '429',
          },
        },
      }),
      configs: configs([workbuddy]),
      visibleProviderIds: new Set(['workbuddy']),
      estimatedTokens: 1000,
      now,
      workbuddyModels: [
        { id: 'Hy4 flash', multiplier: 0, badge: 'free_now', driftDetected: true },
        { id: 'Deepseek-V4.1-Flash', multiplier: 0, badge: 'free_now' },
        { id: 'Fast', multiplier: 0.15, badge: null },
        { id: 'Hy4', multiplier: 0.29, badge: null },
        { id: 'MiniMax-M4', multiplier: 0.35, badge: null },
      ],
    });
    const keys = ranked.map((c) => c.nodeKey);
    expect(keys).not.toContain('workbuddy:Hy4 flash');
    expect(keys).not.toContain('workbuddy:Deepseek-V4.1-Flash');
    expect(ranked.filter((c) => c.costTier === 'free')).toHaveLength(0);
    expect(ranked.filter((c) => c.costTier === 'cheap').map((c) => c.nodeKey)).toEqual([
      'workbuddy:Fast',
      'workbuddy:Hy4',
      'workbuddy:MiniMax-M4',
    ]);
  });

  it('fallbackRouter expands workbuddy:free and workbuddy:lowcost sentinels and honors cooldowns', () => {
    const now = Date.now();
    const workbuddy = provider('workbuddy', [{ id: 'workbuddy-default', context_window: 200000 }], {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
    });
    const cfg = configs([workbuddy]);

    const cheap = selectCandidates({
      target: 'cheap_workhorse',
      tier: 'cheap_workhorse',
      state: baseState(),
      configs: cfg,
      visibleProviderIds: new Set(['workbuddy']),
      estimatedTokens: 1000,
      now,
    });
    expect(cheap.map((c) => c.nodeKey)).toEqual([
      'workbuddy:Fast',
      'workbuddy:Hy4',
      'workbuddy:MiniMax-M4',
    ]);

    const cooledState = baseState({
      cooldowns: {
        'workbuddy:Deepseek-V4.1-Flash': {
          until: new Date(now + 60_000).toISOString(),
          reason: '429',
        },
      },
    });
    const free = selectCandidates({
      target: 'free_first',
      tier: 'free_first',
      state: cooledState,
      configs: cfg,
      visibleProviderIds: new Set(['workbuddy']),
      estimatedTokens: 1000,
      now,
    });
    expect(free.map((c) => c.nodeKey)).toContain('workbuddy:Hy4 flash');
    expect(free.map((c) => c.nodeKey)).not.toContain('workbuddy:Deepseek-V4.1-Flash');
  });

  it('fallbackRouter prioritizes OpenRouter free -> local Ollama -> WorkBuddy free -> fallbacks', () => {
    const openrouter = provider('openrouter_free', [
      { id: 'llama-free', context_window: 128000, is_free: true },
    ]);
    const ollama = provider(
      'ollama',
      [{ id: 'qwen-local', context_window: 128000, price_per_1m_in: 5, price_per_1m_out: 5 }],
      { category: 'local', quota_driver: 'local_ledger' },
    );
    const workbuddy = provider('workbuddy', [{ id: 'workbuddy-default', context_window: 200000 }], {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
    });
    const candidates = selectCandidates({
      target: 'free_first',
      tier: 'free_first',
      state: baseState(),
      configs: configs([openrouter, ollama, workbuddy]),
      visibleProviderIds: new Set(['openrouter_free', 'ollama', 'workbuddy']),
      estimatedTokens: 1000,
    });
    expect(candidates[0].provider.id).toBe('workbuddy');
    expect(candidates[0].model.id).toBe('Deepseek-V4.1-Flash');
    expect(candidates[1].provider.id).toBe('workbuddy');
    expect(candidates[2].nodeKey).toBe('ollama:qwen-local');
    expect(candidates[3].nodeKey).toBe('openrouter_free:llama-free');
  });

  it('policyGuard treats lockedTarget workbuddy_cli as cheap_workhorse and routes WorkBuddy low-cost / free models', () => {
    const workbuddy = provider('workbuddy', [{ id: 'workbuddy-default', context_window: 200000 }], {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
    });
    const cfg = configs([workbuddy]);

    const locked = evaluatePolicy(
      baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' } }),
      cfg,
      { tool: 'delegate_heavy_subagent', engine: 'deepseek' },
    );
    expect(locked.allowed).toBe(true);
    expect(locked.target).toBe('cheap_workhorse');
    expect(locked.tier).toBe('cheap_workhorse');
    expect(locked.providerId).toBe('workbuddy');
    expect(locked.modelId).toBe('Fast');

    const freeDecision = evaluatePolicy(baseState(), cfg, {
      tool: 'offload_fast_task',
      tier: 'free_first',
    });
    expect(freeDecision.allowed).toBe(true);
    expect(freeDecision.providerId).toBe('workbuddy');
    expect(['Hy4 flash', 'Deepseek-V4.1-Flash']).toContain(freeDecision.modelId);

    expect(
      evaluateNativeSubagentPolicy(
        baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' } }),
        'inherit',
      ),
    ).toMatchObject({ allowed: true, resolvedTarget: 'cheap_workhorse' });
    expect(
      evaluateNativeSubagentPolicy(
        baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy' } }),
        'inherit',
      ),
    ).toMatchObject({
      allowed: false,
      resolvedTarget: 'workbuddy',
      reason: 'Routing locked to CLI source (workbuddy); use delegate_heavy_subagent instead.',
    });
  });

  it('HubStateStore auto-migrates persisted lockedTarget workbuddy_cli to cheap_workhorse', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'hub'), { recursive: true });
    const persisted = baseState({
      routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' },
      ui: { pinnedSlots: [] },
    });
    fs.writeFileSync(path.join(dir, 'hub', 'hub-state.json'), JSON.stringify(persisted), 'utf8');

    const store = new HubStateStore({ dataDir: dir, watch: false });
    expect(store.getState().routing.lockedTarget).toBe('cheap_workhorse');
    expect(store.getState().ui.pinnedSlots).toEqual([]);
    const rewritten = JSON.parse(
      fs.readFileSync(path.join(dir, 'hub', 'hub-state.json'), 'utf8'),
    ) as HubState;
    expect(rewritten.routing.lockedTarget).toBe('cheap_workhorse');

    store.setRouting({ lockedTarget: 'workbuddy_cli' });
    expect(store.getState().routing.lockedTarget).toBe('cheap_workhorse');
    store.dispose();
  });

  it('TaskManager executes WorkBuddy CLI when cheap_workhorse selects the workbuddy:lowcost sentinel', async () => {
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const workbuddy = provider('workbuddy', [{ id: 'workbuddy-default', context_window: 200000 }], {
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
    });
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({ version: 1, providers: [workbuddy] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify(createDefaultTiersConfig()),
      'utf8',
    );
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} });
    store.setWorkbuddyConfig({ auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir });
    let capturedModel: string | undefined;
    const tasks = new TaskManager({
      store,
      quota,
      cliReady: true,
      runCliTask: async (opts) => {
        capturedModel = opts.model;
        return {
          text: 'cli result',
          sessionId: 'sess-fast',
          model: opts.model,
          usage: { input: 10, output: 5, cached: 0, reasoning: 0, creditsUsed: 0.15, costUsd: 0 },
          durationMs: 5,
          exitCode: 0,
        };
      },
    });
    const res = await tasks.runDelegate({ prompt: 'hello', tier: 'cheap_workhorse' });
    expect(capturedModel).toBe('Fast');
    expect(res.provider).toBe('workbuddy-cn');
    expect(res.model).toBe('Fast');
    store.dispose();
  });
});

// ───────────────────────────── §1.2 Per-provider telemetry ─────────────────────────────

describe('§1.2 Per-provider providerStats telemetry & analytics', () => {
  it('buildProviderStats merges telemetry + daily analytics independently per provider', () => {
    const stats = buildProviderStats(
      {
        deepseek: { runTokens: 1000, tokensPerSec: 12.34, cacheHitRate: 0.5, activeCount: 1 },
        openrouter_free: { runTokens: 200, tokensPerSec: 3.3, activeCount: 0 },
      },
      {
        deepseek: { todayTokens: 5000, cacheHitRate: 0.4 },
        openrouter_free: { todayTokens: 250 },
        ollama: { todayTokens: 75 },
      },
      ['workbuddy'],
    );
    expect(stats.deepseek).toEqual({
      runTokens: 1000,
      todayTokens: 5000,
      tokensPerSec: 12.3,
      cacheHitRate: 0.5,
      activeCount: 1,
    });
    expect(stats.openrouter_free).toEqual({
      runTokens: 200,
      todayTokens: 250,
      tokensPerSec: 3.3,
      activeCount: 0,
    });
    expect(stats.ollama).toMatchObject({ runTokens: 0, todayTokens: 75, activeCount: 0 });
    expect(stats.workbuddy).toMatchObject({ runTokens: 0, todayTokens: 0, activeCount: 0 });
  });

  it('applyDeepseekStatsFallback only fills providerStats.deepseek', () => {
    const base = {
      deepseek: { runTokens: 10, todayTokens: 20, tokensPerSec: 1, activeCount: 0 },
      openrouter_free: { runTokens: 5, todayTokens: 6, tokensPerSec: 2, activeCount: 1 },
    };
    const merged = applyDeepseekStatsFallback(base, {
      session: { totalTokens: 900, cacheHitTokens: 75, cacheMissTokens: 25 },
      today: { totalTokens: 1200 },
    });
    expect(merged.deepseek).toEqual({
      runTokens: 900,
      todayTokens: 1200,
      tokensPerSec: 1,
      cacheHitRate: 0.75,
      activeCount: 0,
    });
    expect(merged.openrouter_free).toEqual(base.openrouter_free);
  });

  it('HubAnalyticsStore.getProviderDailyStats returns per-provider today totals and cache rate', () => {
    const now = Date.UTC(2026, 11, 14, 12);
    const analytics = new HubAnalyticsStore(makeTempDir());
    analytics.record({
      providerId: 'deepseek',
      timestamp: now,
      inputCacheHit: 40,
      inputCacheMiss: 60,
      outputTokens: 50,
      requests: 1,
    });
    analytics.record({
      providerId: 'openrouter_free',
      timestamp: now,
      inputTokens: 30,
      outputTokens: 10,
      requests: 1,
    });
    const daily = analytics.getProviderDailyStats(now);
    expect(daily.deepseek).toEqual({ todayTokens: 150, cacheHitRate: 0.4 });
    expect(daily.openrouter_free).toEqual({ todayTokens: 40, cacheHitRate: 0 });
  });

  it('runtime snapshot and HTTP /_hub/state expose independent providerStats', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    runtime.handleProxyActivity({
      phase: 'start',
      id: 'a1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    runtime.handleProxyActivity({
      phase: 'chunk',
      id: 'a1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      inputTokens: 100,
      outputTokens: 50,
      cacheHitTokens: 40,
      cacheMissTokens: 60,
      totalTokens: 150,
    });
    runtime.handleProxyActivity({
      phase: 'start',
      id: 'a2',
      providerId: 'openrouter_free',
      modelId: 'llama-free',
    });
    runtime.handleProxyActivity({
      phase: 'chunk',
      id: 'a2',
      providerId: 'openrouter_free',
      modelId: 'llama-free',
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });

    const activeSnap = runtime.getPublicSnapshot();
    expect(activeSnap.providerStats?.deepseek).toMatchObject({
      runTokens: 150,
      activeCount: 1,
      cacheHitRate: 0.4,
    });
    expect(activeSnap.providerStats?.openrouter_free).toMatchObject({
      runTokens: 30,
      activeCount: 1,
    });

    runtime.handleProxyActivity({
      phase: 'end',
      id: 'a1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      inputTokens: 100,
      outputTokens: 50,
      cacheHitTokens: 40,
      cacheMissTokens: 60,
      totalTokens: 150,
      outcome: 'completed',
      tokensPerSec: 20,
    });
    runtime.handleProxyActivity({
      phase: 'end',
      id: 'a2',
      providerId: 'openrouter_free',
      modelId: 'llama-free',
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      outcome: 'completed',
      tokensPerSec: 8,
    });

    const snap = runtime.getPublicSnapshot();
    expect(snap.providerStats?.deepseek).toMatchObject({
      runTokens: 150,
      todayTokens: 150,
      activeCount: 0,
      cacheHitRate: 0.4,
    });
    expect(snap.providerStats?.openrouter_free).toMatchObject({
      runTokens: 30,
      todayTokens: 30,
      activeCount: 0,
    });
    expect(snap.providerStats?.deepseek.todayTokens).not.toBe(
      snap.providerStats?.openrouter_free.todayTokens,
    );

    const httpState = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state');
    expect(httpState.status).toBe(200);
    expect(httpState.json.providerStats.deepseek).toMatchObject({
      runTokens: 150,
      todayTokens: 150,
      activeCount: 0,
    });
    expect(httpState.json.providerStats.openrouter_free).toMatchObject({
      runTokens: 30,
      todayTokens: 30,
      activeCount: 0,
    });
  });

  it('runtime applies legacy deepseekStats fallback only to providerStats.deepseek', async () => {
    const runtime = await createHubRuntime({
      dataDir: makeTempDir(),
      port: 0,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
      getDeepseekStats: () => ({
        session: { totalTokens: 700, cacheHitTokens: 30, cacheMissTokens: 20 },
        today: { totalTokens: 900 },
      }),
    });
    runtimes.push(runtime);
    runtime.handleProxyActivity({
      phase: 'start',
      id: 'o1',
      providerId: 'openrouter_free',
      modelId: 'free',
    });
    runtime.handleProxyActivity({
      phase: 'chunk',
      id: 'o1',
      providerId: 'openrouter_free',
      modelId: 'free',
      totalTokens: 11,
    });
    const stats = runtime.getPublicSnapshot().providerStats;
    expect(stats?.deepseek).toMatchObject({
      runTokens: 700,
      todayTokens: 900,
      cacheHitRate: 0.6,
    });
    expect(stats?.openrouter_free).toMatchObject({
      runTokens: 11,
      todayTokens: 0,
    });
    expect(stats?.openrouter_free.cacheHitRate).toBeUndefined();
  });
});

// ───────────────────────────── §1.3 Default pinned slots ─────────────────────────────

describe('§1.3 Default favorite provider pinnedSlots', () => {
  it('fresh state defaults ui.pinnedSlots to [deepseek] and respects explicit persisted [] / values', () => {
    const freshDir = makeTempDir();
    const fresh = new HubStateStore({ dataDir: freshDir, watch: false });
    expect(fresh.getState().ui.pinnedSlots).toEqual(['deepseek']);
    fresh.dispose();

    const unpinnedDir = makeTempDir();
    fs.mkdirSync(path.join(unpinnedDir, 'hub'), { recursive: true });
    fs.writeFileSync(
      path.join(unpinnedDir, 'hub', 'hub-state.json'),
      JSON.stringify(baseState({ ui: { pinnedSlots: [] } })),
      'utf8',
    );
    const unpinned = new HubStateStore({ dataDir: unpinnedDir, watch: false });
    expect(unpinned.getState().ui.pinnedSlots).toEqual([]);
    unpinned.dispose();

    const pinnedDir = makeTempDir();
    fs.mkdirSync(path.join(pinnedDir, 'hub'), { recursive: true });
    fs.writeFileSync(
      path.join(pinnedDir, 'hub', 'hub-state.json'),
      JSON.stringify(baseState({ ui: { pinnedSlots: ['zhipu'] } })),
      'utf8',
    );
    const pinned = new HubStateStore({ dataDir: pinnedDir, watch: false });
    expect(pinned.getState().ui.pinnedSlots).toEqual(['zhipu']);
    pinned.dispose();
  });
});

// ───────────────────────────── §1.4 Provider config & add provider ─────────────────────────────

describe('§1.4 Provider config update & add custom provider', () => {
  it('POST /_hub/provider/config updates apiKey/baseUrl atomically, hot-reloads, and never leaks raw apiKey', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    const secret = 'test-deepseek-credential';
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/config', {
      providerId: 'deepseek',
      apiKey: secret,
      baseUrl: 'https://api.deepseek.com/v2',
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.raw).not.toContain(secret);
    const summary = res.json.snapshot.providers.find((p: any) => p.id === 'deepseek');
    expect(summary).toMatchObject({
      id: 'deepseek',
      configured: true,
      hasApiKey: true,
      baseUrl: 'https://api.deepseek.com/v2',
    });
    expect(summary.apiKey).toBeUndefined();

    // Hot reload reflected immediately in store configs/visibility.
    const updatedConfig = runtime.store.getConfigs().providers.providers.find((p) => p.id === 'deepseek');
    expect(updatedConfig?.base_url).toBe('https://api.deepseek.com/v2');
    expect(runtime.store.getVisibleProviders().find((p) => p.id === 'deepseek')?.hasApiKey).toBe(true);

    // Atomic providers.json write (no stray .tmp files) and persisted new baseUrl.
    const hubDir = path.join(dataDir, 'hub');
    expect(fs.readdirSync(hubDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const persisted = JSON.parse(fs.readFileSync(path.join(hubDir, 'providers.json'), 'utf8'));
    const persistedDs = persisted.providers.find((p: any) => p.id === 'deepseek');
    expect(persistedDs.base_url).toBe('https://api.deepseek.com/v2');
    expect(persistedDs.api_key_ref).toContain('inline:');

    // GET /_hub/state also masks the key.
    const state = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state');
    expect(state.status).toBe(200);
    expect(state.raw).not.toContain(secret);
    expect(state.json.providers.find((p: any) => p.id === 'deepseek')).toMatchObject({
      hasApiKey: true,
      baseUrl: 'https://api.deepseek.com/v2',
    });

    // Validation + error statuses.
    expect(
      (await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/config', {})).status,
    ).toBe(400);
    expect(
      (
        await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/config', {
          providerId: 'deepseek',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/config', {
          providerId: 'nope',
          apiKey: 'test-value',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/config', {
          providerId: 'deepseek',
          baseUrl: 'ftp://bad.example',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await hubFetch(runtime.port, '', 'POST', '/_hub/provider/config', {
          providerId: 'deepseek',
          apiKey: 'test-value',
        })
      ).status,
    ).toBe(401);
  });

  it('POST /_hub/routing requires auth, validates fields, and updates routing state', async () => {
    const runtime = await createHubRuntime({
      dataDir: makeTempDir(),
      port: 0,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    const unauth = await hubFetch(runtime.port, '', 'POST', '/_hub/routing', {
      allowAgentPickEngine: false,
      lockedTarget: 'free_first',
    });
    expect(unauth.status).toBe(401);

    for (const badBody of [
      {},
      { allowAgentPickEngine: 'yes' },
      { lockedTarget: '' },
      { lockedTarget: '   ' },
      { lockedTarget: 123 },
    ]) {
      const bad = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/routing', badBody);
      expect(bad.status).toBe(400);
    }

    const updated = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/routing', {
      allowAgentPickEngine: false,
      lockedTarget: '  cheap_workhorse  ',
    });
    expect(updated.status).toBe(200);
    expect(updated.json.ok).toBe(true);
    expect(updated.json.routing).toMatchObject({
      allowAgentPickEngine: false,
      lockedTarget: 'cheap_workhorse',
    });
    expect(updated.json.state.routing).toMatchObject({
      allowAgentPickEngine: false,
      lockedTarget: 'cheap_workhorse',
    });
    expect(runtime.store.getState().routing).toMatchObject({
      allowAgentPickEngine: false,
      lockedTarget: 'cheap_workhorse',
    });

    // Partial boolean update preserves lockedTarget.
    const partialBool = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/routing', {
      allowAgentPickEngine: true,
    });
    expect(partialBool.status).toBe(200);
    expect(partialBool.json.routing).toMatchObject({
      allowAgentPickEngine: true,
      lockedTarget: 'cheap_workhorse',
    });

    // Partial target update preserves allowAgentPickEngine.
    const partialTarget = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/routing', {
      lockedTarget: 'deepseek',
    });
    expect(partialTarget.status).toBe(200);
    expect(partialTarget.json.routing).toMatchObject({
      allowAgentPickEngine: true,
      lockedTarget: 'deepseek',
    });
  });

  it('POST /_hub/provider/add creates api/local providers atomically with masked credentials', async () => {
    const dataDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    const secret = 'test-relay-credential';
    const added = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/add', {
      id: 'my_relay',
      label: 'My Relay',
      kind: 'api',
      baseUrl: 'https://relay.example/v1',
      apiKey: secret,
      defaultModel: 'relay-model-1',
    });
    expect(added.status).toBe(200);
    expect(added.json.ok).toBe(true);
    expect(added.raw).not.toContain(secret);
    const relay = added.json.snapshot.providers.find((p: any) => p.id === 'my_relay');
    expect(relay).toMatchObject({
      id: 'my_relay',
      label: 'My Relay',
      driver: 'api_agent',
      category: 'relay',
      configured: true,
      hasApiKey: true,
      baseUrl: 'https://relay.example/v1',
    });
    expect(relay.models.map((m: any) => m.id)).toContain('relay-model-1');
    expect(relay.apiKey).toBeUndefined();

    // Local provider requires no key and is configured immediately.
    const local = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/add', {
      label: 'Local Box',
      kind: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'qwen-local',
    });
    expect(local.status).toBe(200);
    const localSummary = local.json.snapshot.providers.find((p: any) => p.label === 'Local Box');
    expect(localSummary).toMatchObject({
      category: 'local',
      configured: true,
      hasApiKey: false,
      baseUrl: 'http://127.0.0.1:11434/v1',
    });

    // Persisted atomically & visible via hot reload.
    const hubDir = path.join(dataDir, 'hub');
    expect(fs.readdirSync(hubDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const persisted = JSON.parse(fs.readFileSync(path.join(hubDir, 'providers.json'), 'utf8'));
    expect(persisted.providers.some((p: any) => p.id === 'my_relay')).toBe(true);
    expect(runtime.store.getVisibleProviders().some((p) => p.id === 'my_relay')).toBe(true);

    // Duplicate id -> 409, invalid input -> 400.
    const dup = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/add', {
      id: 'my_relay',
      label: 'Dup',
      kind: 'api',
      baseUrl: 'https://relay2.example/v1',
    });
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe('provider_exists');
    expect(
      (
        await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/add', {
          label: 'Bad Kind',
          kind: 'cloud',
          baseUrl: 'https://relay3.example/v1',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/provider/add', {
          label: '',
          kind: 'api',
          baseUrl: 'https://relay3.example/v1',
        })
      ).status,
    ).toBe(400);
  });
});

// ───────────────────────────── §1.5 WorkBuddy free quota ─────────────────────────────

describe('§1.5 WorkBuddy freeQuota probe, stream extractor & reconcile', () => {
  it('probeWorkbuddyFreeQuota reads local cache read-only and returns null when unavailable', () => {
    const homeDir = makeTempDir();
    const appDataDir = path.join(homeDir, 'no-appdata');
    const localAppDataDir = path.join(homeDir, 'no-local');
    const empty = probeWorkbuddyFreeQuota({
      homeDir,
      appDataDir,
      localAppDataDir,
      env: {} as NodeJS.ProcessEnv,
    });
    expect(empty).toEqual({ remainingPercent: null, source: 'unavailable' });

    const cacheDir = path.join(homeDir, '.codebuddy');
    fs.mkdirSync(cacheDir, { recursive: true });
    const quotaFile = path.join(cacheDir, 'free-quota.json');
    const content = JSON.stringify({ freeQuota: { remainingPercent: 72, used: 28, limit: 100 } });
    fs.writeFileSync(quotaFile, content, 'utf8');
    const probed = probeWorkbuddyFreeQuota({
      homeDir,
      appDataDir,
      localAppDataDir,
      env: {} as NodeJS.ProcessEnv,
    });
    expect(probed).toEqual({
      remainingPercent: 72,
      used: 28,
      limit: 100,
      source: 'local_cache',
    });
    expect(fs.readFileSync(quotaFile, 'utf8')).toBe(content);

    // Alternate free_quota_* schema computes remaining %, clamped to [0, 100].
    const appCacheDir = path.join(appDataDir, 'WorkBuddy AI');
    fs.mkdirSync(appCacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(appCacheDir, 'usage.json'),
      JSON.stringify({ free_quota_used: 150, free_quota_limit: 100 }),
      'utf8',
    );
    const homeTwo = makeTempDir();
    const probedTwo = probeWorkbuddyFreeQuota({
      homeDir: homeTwo,
      appDataDir,
      localAppDataDir,
      env: {} as NodeJS.ProcessEnv,
    });
    expect(probedTwo).toMatchObject({
      remainingPercent: 0,
      used: 150,
      limit: 100,
      source: 'local_cache',
    });
  });

  it('extractFreeQuotaFromStreamFrame/Json extracts free quota fields from stream-json frames', () => {
    expect(
      extractFreeQuotaFromStreamFrame({
        type: 'result',
        usage: { input_tokens: 100 },
        freeQuota: { remainingPercent: 64, used: 36, limit: 100 },
      }),
    ).toEqual({ remainingPercent: 64, used: 36, limit: 100, source: 'cli' });
    expect(
      extractFreeQuotaFromStreamFrame({ type: 'progress', free_quota_percent: 80 }),
    ).toEqual({ remainingPercent: 80, source: 'cli' });
    expect(
      extractFreeQuotaFromStreamFrame({ type: 'progress', free_quota_used: 30, free_quota_limit: 100 }),
    ).toEqual({ remainingPercent: 70, used: 30, limit: 100, source: 'cli' });
    expect(extractFreeQuotaFromStreamFrame({ type: 'assistant', usage: { input_tokens: 1 } })).toBeUndefined();

    const ndjson = [
      JSON.stringify({ type: 'progress', freeQuotaPercent: 50 }),
      'not json',
      JSON.stringify({ type: 'result', freeQuota: { remainingPercent: 75, used: 25, limit: 100 } }),
    ].join('\n');
    expect(extractFreeQuotaFromStreamJson(ndjson)).toEqual({
      remainingPercent: 75,
      used: 25,
      limit: 100,
      source: 'cli',
    });
  });

  it('stream-json accumulator exposes extracted freeQuota without altering usage totals', () => {
    const acc = createStreamJsonAccumulator();
    acc.push({
      type: 'assistant',
      session_id: 's1',
      request_id: 'r1',
      usage: { input_tokens: 10, output_tokens: 5, credits_used: 1 },
      freeQuota: { remainingPercent: 66, used: 34, limit: 100 },
    });
    expect(acc.getFreeQuota()).toEqual({
      remainingPercent: 66,
      used: 34,
      limit: 100,
      source: 'cli',
    });
    expect(acc.getTotals()).toEqual({
      input: 10,
      output: 5,
      cached: 0,
      reasoning: 0,
      creditsUsed: 1,
      costUsd: 0,
    });
  });

  it('OAuthCreditsQuota reconciles freeQuotaPercent and persists reconcile/cli precedence', () => {
    const dir = makeTempDir();
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    let probeValue = { remainingPercent: 55, used: 45, limit: 100, source: 'local_cache' as const };
    const quota = new OAuthCreditsQuota(dir, () => nowMs, undefined, {
      freeQuotaProbe: () => probeValue,
    });
    expect(quota.getFreeQuota()).toEqual(probeValue);
    expect(quota.getQuadState(nowMs).freeQuota).toEqual(probeValue);

    quota.reconcileManual({ freeQuotaPercent: 82 });
    expect(quota.getFreeQuota()).toMatchObject({ remainingPercent: 82, source: 'reconcile' });

    // Explicit CLI frames override while reconcile values survive restart.
    quota.recordCliFrameCredits(2, { freeQuotaPercent: 77 });
    expect(quota.getFreeQuota()).toMatchObject({ remainingPercent: 77, source: 'cli' });

    const persisted = new OAuthCreditsQuota(dir, () => nowMs, undefined, {
      freeQuotaProbe: () => ({ remainingPercent: 11, source: 'local_cache' }),
    });
    expect(persisted.getFreeQuota()).toMatchObject({ remainingPercent: 77, source: 'cli' });

    quota.recordCliFrameCredits(1, { freeQuota: { remainingPercent: 70, used: 30, limit: 100 } });
    expect(quota.getFreeQuota()).toEqual({
      remainingPercent: 70,
      used: 30,
      limit: 100,
      source: 'cli',
    });

    quota.reconcileManual({ freeQuotaPercent: null });
    expect(quota.getFreeQuota()).toEqual({ remainingPercent: null, used: 30, limit: 100, source: 'reconcile' });
  });

  it('POST /_hub/workbuddy/reconcile accepts optional freeQuotaPercent and snapshot exposes freeQuota', async () => {
    const runtime = await createHubRuntime({
      dataDir: makeTempDir(),
      port: 0,
      watch: false,
      cliReady: true,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/reconcile', {
      freeQuotaPercent: 61,
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.freeQuota).toMatchObject({ remainingPercent: 61, source: 'reconcile' });
    expect(res.json.snapshot.freeQuota).toMatchObject({ remainingPercent: 61, source: 'reconcile' });
    expect(res.json.quad.freeQuota).toMatchObject({ remainingPercent: 61, source: 'reconcile' });
    expect(runtime.store.getState().workbuddy.freeQuota).toMatchObject({
      remainingPercent: 61,
      source: 'reconcile',
    });

    const snapshot = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/workbuddy/snapshot');
    expect(snapshot.status).toBe(200);
    expect(snapshot.json.freeQuota).toMatchObject({ remainingPercent: 61, source: 'reconcile' });
    expect(snapshot.json.quad.freeQuota).toMatchObject({ remainingPercent: 61, source: 'reconcile' });

    const cleared = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/reconcile', {
      freeQuotaPercent: null,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.json.freeQuota).toMatchObject({ remainingPercent: null, source: 'reconcile' });

    for (const invalid of [150, -1, 'abc']) {
      const bad = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/reconcile', {
        freeQuotaPercent: invalid,
      });
      expect(bad.status).toBe(400);
      expect(bad.json.error).toBe('invalid_free_quota_percent');
    }
    const empty = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/workbuddy/reconcile', {
      note: 'nothing',
    });
    expect(empty.status).toBe(400);
    expect(empty.json.error).toBe('reconcile_fields_required');
  });

  it('TaskManager passes CLI-result freeQuota into quota store and HubState', async () => {
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} });
    store.setWorkbuddyConfig({ enabled: true, auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir });
    const tasks = new TaskManager({
      store,
      quota,
      cliReady: true,
      runCliTask: async () => ({
        text: 'done',
        sessionId: 'sess-quota',
        model: 'workbuddy-default',
        usage: { input: 30, output: 20, cached: 0, reasoning: 0, creditsUsed: 0.5, costUsd: 0 },
        durationMs: 10,
        exitCode: 0,
        freeQuota: { remainingPercent: 68, used: 32, limit: 100, source: 'cli' },
      }),
    });
    await tasks.runDelegate({ prompt: 'check free quota' });
    expect(quota.oauthCredits.getFreeQuota()).toMatchObject({
      remainingPercent: 68,
      used: 32,
      limit: 100,
      source: 'cli',
    });
    expect(store.getState().workbuddy.freeQuota).toMatchObject({
      remainingPercent: 68,
      source: 'cli',
    });
    const wbProvider = store
      .getConfigs()
      .providers.providers.find((p) => p.id === 'workbuddy-cn' || p.id === 'workbuddy')!;
    const snap = quota.workbuddySnapshot(wbProvider);
    expect(snap.freeQuota).toMatchObject({ remainingPercent: 68, source: 'cli' });
    store.dispose();
  });
});
