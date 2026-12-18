/**
 * Contract v1 §1-§3 — blind contract tests for the hub core modules.
 *
 * Covers src/hub/{config,stateStore,policyGuard,fallbackRouter,workspaceLock}.ts
 * using ONLY the published contract and src/hub/types.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createDefaultProvidersConfig,
  createDefaultTiersConfig,
  ensureHubConfigFiles,
  loadHubConfigs,
  resolveProviderApiKey,
  getVisibleProviders,
} from '../hub/config';
import { HubStateStore, writeRuntimeFile, removeRuntimeFile } from '../hub/stateStore';
import { evaluatePolicy, evaluateNativeSubagentPolicy } from '../hub/policyGuard';
import { estimateRequestTokens, selectCandidates, executeWithFallback } from '../hub/fallbackRouter';
import { WorkspaceLock, normalizeWorkspaceKey } from '../hub/workspaceLock';
import type {
  HubState,
  ProviderConfig,
  ProvidersConfigFile,
  TiersConfigFile,
  TaskSnapshot,
} from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-hub-core-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.useRealTimers();
});

function provider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    base_url: 'https://example.invalid/v1',
    api_key_ref: `env:${id.toUpperCase()}_KEY`,
    models: [{ id: `${id}-model`, context_window: 100000 }],
    ...overrides,
  };
}

function providersFile(providers: ProviderConfig[]): ProvidersConfigFile {
  return { version: 1, providers };
}

function tiersFile(overrides: Record<string, any> = {}): TiersConfigFile {
  return {
    version: 1,
    tiers: {
      free_first: {
        label: 'Free first',
        chain: ['alpha:alpha-model', 'beta:beta-model'],
        fallback_on: ['429', '503', 'timeout', 'quota_exhausted'],
      },
      ...overrides,
    },
  };
}

function baseState(overrides: Partial<HubState> = {}): HubState {
  const state: HubState = {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'free_first' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'off', balanceCny: null },
    workbuddy: {
      enabled: true,
      selectedModel: 'wb-default',
      allowAutoModelSwitch: true,
      autoSwitchScope: 'per_task',
      allowedAutoModels: ['wb-fast', 'wb-smart'],
      maxTurns: 10,
      creditFuseLimit: 100,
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
  };
  return { ...state, ...overrides } as HubState;
}

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 't1',
    tool: 'offload_fast_task',
    status: 'running',
    startedAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    logs: [],
    ...overrides,
  } as TaskSnapshot;
}

describe('hub/config — contract v1 §3', () => {
  // Contract v1 §B — WorkBuddy split into dual virtual sources (CN + INTL), so defaults are 8 providers.
  it('createDefaultProvidersConfig ships exactly the 8 documented providers (WorkBuddy CN + INTL)', () => {
    const cfg = createDefaultProvidersConfig();
    expect(cfg.version).toBe(1);
    const ids = cfg.providers.map((p) => p.id).sort();
    expect(ids).toEqual(
      [
        'dashscope',
        'deepseek',
        'google_gemini',
        'minimax',
        'openrouter_free',
        'workbuddy-cn',
        'workbuddy-intl',
        'zhipu',
      ].sort(),
    );
  });

  it('deepseek default uses custom_model:auto:deepseek key ref and openai format', () => {
    const ds = createDefaultProvidersConfig().providers.find((p) => p.id === 'deepseek')!;
    expect(ds.api_key_ref).toBe('custom_model:auto:deepseek');
    expect(ds.api_format).toBe('openai');
    expect(ds.driver).toBe('api_agent');
  });

  it('every non-deepseek api_agent default declares an explicit api_format', () => {
    const cfg = createDefaultProvidersConfig();
    for (const p of cfg.providers) {
      if (p.driver !== 'api_agent') continue;
      expect(typeof p.api_format).toBe('string');
    }
    expect(cfg.providers.find((p) => p.id === 'workbuddy-cn')!.driver).toBe('cli_subagent');
    expect(cfg.providers.find((p) => p.id === 'workbuddy-intl')!.driver).toBe('cli_subagent');
  });

  it('createDefaultTiersConfig exposes the two merged routing tiers (free_first, cheap_workhorse)', () => {
    const tiers = createDefaultTiersConfig();
    expect(tiers.version).toBe(1);
    expect(Object.keys(tiers.tiers).sort()).toEqual(['cheap_workhorse', 'free_first']);
    expect(tiers.tiers.free_first.label).toBe('Free First');
    // Contract v1 §B — dual WorkBuddy virtual source sentinels first (CN before INTL),
    // then the remaining free providers in order.
    expect(tiers.tiers.free_first.chain).toEqual([
      'workbuddy-cn:free',
      'workbuddy-intl:free',
      'ollama',
      'openrouter_free',
      'google_gemini',
      'deepseek',
    ]);
    expect(tiers.tiers.cheap_workhorse.label).toBe('Workhorse');
    expect(tiers.tiers.cheap_workhorse.chain).toEqual([
      'workbuddy-cn:lowcost',
      'workbuddy-intl:lowcost',
      'deepseek',
      'zhipu',
      'dashscope',
      'minimax',
    ]);
  });

  it('every default tier has a non-empty chain and fallback_on list', () => {
    const tiers = createDefaultTiersConfig();
    for (const tier of Object.values(tiers.tiers)) {
      expect(Array.isArray(tier.chain)).toBe(true);
      expect(tier.chain.length).toBeGreaterThan(0);
      expect(tier.fallback_on.length).toBeGreaterThan(0);
    }
  });

  it('ensureHubConfigFiles creates both files and is idempotent', () => {
    const dir = makeTempDir();
    const first = ensureHubConfigFiles(dir);
    expect(fs.existsSync(first.providersPath)).toBe(true);
    expect(fs.existsSync(first.tiersPath)).toBe(true);
    const providersBefore = fs.readFileSync(first.providersPath, 'utf8');
    const second = ensureHubConfigFiles(dir);
    expect(second).toEqual(first);
    expect(fs.readFileSync(second.providersPath, 'utf8')).toBe(providersBefore);
  });

  it('loadHubConfigs round-trips the defaults written by ensureHubConfigFiles', () => {
    const dir = makeTempDir();
    ensureHubConfigFiles(dir);
    const loaded = loadHubConfigs(dir);
    expect(loaded.providers.version).toBe(1);
    expect(loaded.tiers.version).toBe(1);
    expect(loaded.providers.providers.length).toBe(8);
    expect(Object.keys(loaded.tiers.tiers).length).toBe(2);
  });

  it('loadHubConfigs reads user overrides from disk', () => {
    const dir = makeTempDir();
    const { providersPath } = ensureHubConfigFiles(dir);
    const custom = providersFile([provider('solo')]);
    fs.writeFileSync(providersPath, JSON.stringify(custom), 'utf8');
    const before = fs.readFileSync(providersPath, 'utf8');
    const loaded = loadHubConfigs(dir);
    expect(loaded.providers.providers.map((p) => p.id)).toEqual(['solo']);
    expect(fs.readFileSync(providersPath, 'utf8')).toBe(before);
  });

  it('resolveProviderApiKey resolves env:<NAME> from the injected env', () => {
    const p = provider('alpha', { api_key_ref: 'env:ALPHA_KEY' });
    expect(resolveProviderApiKey(p, { env: { ALPHA_KEY: 'sk-env' } })).toBe('sk-env');
  });

  it('resolveProviderApiKey returns undefined when the env var is missing (fail-closed)', () => {
    const p = provider('alpha', { api_key_ref: 'env:ALPHA_KEY' });
    expect(resolveProviderApiKey(p, { env: {} })).toBeUndefined();
  });

  it('resolveProviderApiKey supports custom_model:auto:<providerId>', () => {
    const p = provider('deepseek', { api_key_ref: 'custom_model:auto:deepseek' });
    const key = resolveProviderApiKey(p, {
      loadCustomModels: () => [
        { name: 'other', provider: 'openrouter', apiKey: 'nope' },
        { name: 'ds', provider: 'deepseek', apiKey: 'sk-auto' },
      ],
    });
    expect(key).toBe('sk-auto');
  });

  it('resolveProviderApiKey supports custom_model:<exactName>', () => {
    const p = provider('alpha', { api_key_ref: 'custom_model:My Exact Model' });
    expect(
      resolveProviderApiKey(p, {
        loadCustomModels: () => [{ name: 'My Exact Model', apiKey: 'sk-exact' }],
      }),
    ).toBe('sk-exact');
  });

  it('resolveProviderApiKey returns undefined for a disabled custom model (fail-closed)', () => {
    const p = provider('alpha', { api_key_ref: 'custom_model:Disabled One' });
    expect(
      resolveProviderApiKey(p, {
        loadCustomModels: () => [{ name: 'Disabled One', apiKey: 'sk-x', enabled: false }],
      }),
    ).toBeUndefined();
  });

  it('resolveProviderApiKey returns undefined for an unknown ref or missing loader', () => {
    expect(resolveProviderApiKey(provider('a', { api_key_ref: 'bogus' }), {})).toBeUndefined();
    expect(
      resolveProviderApiKey(provider('a', { api_key_ref: 'custom_model:auto:a' }), {}),
    ).toBeUndefined();
    expect(resolveProviderApiKey(provider('a', { api_key_ref: undefined }), {})).toBeUndefined();
  });

  it('getVisibleProviders hides unconfigured api_agent providers', () => {
    const cfg = providersFile([
      provider('alpha', { api_key_ref: 'env:ALPHA_KEY' }),
      provider('beta', { api_key_ref: 'env:BETA_KEY' }),
    ]);
    const visible = getVisibleProviders(cfg, { env: { ALPHA_KEY: 'sk-a' } });
    expect(visible.map((v) => v.id)).toEqual(['alpha']);
    expect(visible[0].configured).toBe(true);
  });

  it('getVisibleProviders keeps workbuddy visible but unconfigured when the CLI is unavailable', () => {
    const cfg = providersFile([
      provider('workbuddy', { driver: 'cli_subagent', quota_driver: 'local_ledger', api_key_ref: undefined }),
      provider('alpha', { api_key_ref: 'env:ALPHA_KEY' }),
    ]);
    const visible = getVisibleProviders(cfg, { env: {} });
    const wb = visible.find((v) => v.id === 'workbuddy')!;
    expect(wb).toBeDefined();
    expect(wb.configured).toBe(false);
    expect(wb.driver).toBe('cli_subagent');
    expect(visible.find((v) => v.id === 'alpha')).toBeUndefined();
  });

  it('getVisibleProviders never leaks secrets and reports thinkingKinds', () => {
    const cfg = providersFile([
      provider('alpha', {
        api_key_ref: 'env:ALPHA_KEY',
        thinking_mapping: { kind: 'model_switch', off: 'a', high: 'b' },
      }),
    ]);
    const [summary] = getVisibleProviders(cfg, { env: { ALPHA_KEY: 'sk-secret' } });
    expect(summary.thinkingKinds).toBe('model_switch');
    expect(JSON.stringify(summary)).not.toContain('sk-secret');
    expect(JSON.stringify(summary)).not.toContain('api_key_ref');
  });
});

function newStore(dataDir: string, options: Record<string, unknown> = {}) {
  return new HubStateStore({
    dataDir,
    watch: false,
    cliReady: false,
    env: {} as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
    ...options,
  } as any);
}

function statePathFor(dataDir: string): string {
  return path.join(dataDir, 'hub', 'hub-state.json');
}

describe('hub/stateStore — contract v1 §3', () => {
  let stores: HubStateStore[] = [];
  beforeEach(() => {
    stores = [];
  });
  afterEach(() => {
    for (const s of stores) {
      try {
        s.dispose();
      } catch {
        /* ignore */
      }
    }
    stores = [];
  });

  it('boots with a valid default state and public snapshot', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    const state = store.getState();
    expect(state.version).toBe(1);
    expect(state.ui.pinnedSlots).toEqual(['deepseek']);
    const snap = store.getPublicSnapshot();
    expect(snap.version).toBe(1);
    expect(snap.tiers).toBeTypeOf('object');
    expect(Array.isArray(snap.providers)).toBe(true);
    expect(typeof snap.cliReady).toBe('boolean');
  });

  it('marks running and queued tasks as interrupted on boot and resets activeTaskSpentCredits', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'hub'), { recursive: true });
    const persisted = baseState({
      workbuddy: { ...baseState().workbuddy, activeTaskSpentCredits: 42 },
      tasks: [
        task({ taskId: 'running-1', status: 'running' }),
        task({ taskId: 'queued-1', status: 'queued' }),
        task({ taskId: 'done-1', status: 'completed' }),
      ],
    });
    fs.writeFileSync(statePathFor(dir), JSON.stringify(persisted), 'utf8');

    const store = newStore(dir);
    stores.push(store);
    const state = store.getState();
    expect(state.tasks.find((t) => t.taskId === 'running-1')!.status).toBe('interrupted');
    expect(state.tasks.find((t) => t.taskId === 'queued-1')!.status).toBe('interrupted');
    expect(state.tasks.find((t) => t.taskId === 'done-1')!.status).toBe('completed');
    expect(state.workbuddy.activeTaskSpentCredits).toBe(0);
  });

  it('persists state atomically (parseable JSON, no stray temp files)', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' });
    const raw = fs.readFileSync(statePathFor(dir), 'utf8');
    const parsed = JSON.parse(raw);
    expect(parsed.routing.lockedTarget).toBe('cheap_workhorse');
    const strays = fs.readdirSync(path.join(dir, 'hub')).filter((f) => f.endsWith('.tmp'));
    expect(strays).toEqual([]);
  });

  it('setPinnedSlots clamps to at most 6 unique ids', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    expect(store.setPinnedSlots(['a', 'b', 'c', 'd']).ui.pinnedSlots).toEqual(['a', 'b', 'c', 'd']);
    expect(store.setPinnedSlots(['a', 'b', 'c', 'd', 'e', 'f', 'g']).ui.pinnedSlots).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
    ]);
    expect(
      store.setPinnedSlots(['overview', 'a', 'b', 'c', 'd', 'e', 'f', 'g']).ui.pinnedSlots,
    ).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(store.setPinnedSlots([]).ui.pinnedSlots).toEqual([]);
    expect(store.setPinnedSlots(['a', 'a', 'b']).ui.pinnedSlots).toEqual(['a', 'b']);
  });

  it('setRouting / setWorkbuddyConfig / setProviderSetting mutate and return state', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    expect(store.setRouting({ lockedTarget: 'cheap_workhorse' }).routing.lockedTarget).toBe(
      'cheap_workhorse',
    );
    const wb = store.setWorkbuddyConfig({ selectedModel: 'wb-x', maxTurns: 3 });
    expect(wb.workbuddy.selectedModel).toBe('wb-x');
    expect(wb.workbuddy.maxTurns).toBe(3);
    const ps = store.setProviderSetting('alpha', { selectedModel: 'alpha-model', thinkingLevel: 'high' });
    expect(ps.providerSettings.alpha.selectedModel).toBe('alpha-model');
    expect(ps.providerSettings.alpha.thinkingLevel).toBe('high');
  });

  it('cooldowns: set, isCoolingDown and clearExpiredCooldowns', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    const future = new Date(Date.now() + 60_000).toISOString();
    store.setCooldown('alpha:alpha-model', { until: future, reason: '429', retryAfterSec: 60 });
    expect(store.isCoolingDown('alpha:alpha-model')).toBe(true);
    expect(store.isCoolingDown('beta:beta-model')).toBe(false);

    const past = new Date(Date.now() - 60_000).toISOString();
    store.setCooldown('beta:beta-model', { until: past, reason: 'expired' });
    expect(store.clearExpiredCooldowns()).toBe(true);
    expect(store.getState().cooldowns['beta:beta-model']).toBeUndefined();
    expect(store.isCoolingDown('alpha:alpha-model')).toBe(true);
  });

  it('upsertTask / appendTaskLog / updateQuota / emitFlash', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    const flashes: any[] = [];
    store.onFlash((e) => flashes.push(e));
    store.upsertTask(task({ taskId: 't1', status: 'running' }));
    store.appendTaskLog('t1', 'hello');
    expect(store.getState().tasks.find((t) => t.taskId === 't1')!.logs).toContain('hello');
    store.upsertTask(task({ taskId: 't1', status: 'completed' }));
    expect(store.getState().tasks.filter((t) => t.taskId === 't1').length).toBe(1);

    store.updateQuota({
      providerId: 'alpha',
      driver: 'rate_limit',
      status: 'ok',
      source: 'test',
      remainingToday: 5,
    });
    expect(store.getState().quotas.alpha.remainingToday).toBe(5);

    const event = store.emitFlash({ kind: 'fallback', text: 'switched', provider: 'alpha' });
    expect(event.kind).toBe('fallback');
    expect(typeof event.timestamp).toBe('number');
    expect(flashes.length).toBe(1);
  });

  it('onStateChange fires for mutations and can be unsubscribed', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    const seen: any[] = [];
    const off = store.onStateChange((snap) => seen.push(snap));
    store.setRouting({ lockedTarget: 'free_first' });
    const count = seen.length;
    expect(count).toBeGreaterThan(0);
    off();
    store.setRouting({ lockedTarget: 'cheap_workhorse' });
    expect(seen.length).toBe(count);
  });

  it('onSchemaDirty fires for routing changes and is deduped by fingerprint', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    const reasons: string[] = [];
    store.onSchemaDirty((reason) => reasons.push(reason));
    store.setRouting({ lockedTarget: 'cheap_workhorse' });
    const afterFirst = reasons.length;
    expect(afterFirst).toBeGreaterThan(0);
    store.setRouting({ lockedTarget: 'cheap_workhorse' });
    expect(reasons.length).toBe(afterFirst);
    store.setRouting({ lockedTarget: 'free_first' });
    expect(reasons.length).toBeGreaterThan(afterFirst);
  });

  it('onSchemaDirty fires for workbuddy lock fields and cooldown changes', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    const reasons: string[] = [];
    store.onSchemaDirty((reason) => reasons.push(reason));
    store.setWorkbuddyConfig({ allowAutoModelSwitch: false });
    const afterWb = reasons.length;
    expect(afterWb).toBeGreaterThan(0);
    store.setCooldown('alpha:alpha-model', {
      until: new Date(Date.now() + 60_000).toISOString(),
      reason: '429',
    });
    expect(reasons.length).toBeGreaterThan(afterWb);
  });

  it('onSchemaDirty ignores non-schema state changes (tasks, quotas)', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    const reasons: string[] = [];
    store.onSchemaDirty((reason) => reasons.push(reason));
    store.upsertTask(task({ taskId: 'x', status: 'running' }));
    store.updateQuota({ providerId: 'alpha', driver: 'rate_limit', status: 'ok', source: 't' });
    expect(reasons.length).toBe(0);
  });

  it('reloadConfigs re-reads provider/tier files from disk', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    stores.push(store);
    ensureHubConfigFiles(path.join(dir, 'hub'));
    const providersPath = path.join(dir, 'hub', 'providers.json');
    fs.writeFileSync(providersPath, JSON.stringify(providersFile([provider('solo')])), 'utf8');
    store.reloadConfigs();
    expect(store.getConfigs().providers.providers.map((p) => p.id)).toEqual(['solo']);
  });

  it('writeRuntimeFile writes mode 0o600 with the exact contract payload', () => {
    const dir = makeTempDir();
    const info = {
      version: 1 as const,
      port: 4321,
      pid: 1234,
      instance: 'inst-1',
      token: 'a'.repeat(64),
    };
    const file = writeRuntimeFile(dir, info);
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(info);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('writeRuntimeFile rejects a symlinked runtime.json', () => {
    const dir = makeTempDir();
    const target = path.join(dir, 'real.json');
    fs.writeFileSync(target, '{}', 'utf8');
    fs.symlinkSync(target, path.join(dir, 'runtime.json'));
    expect(() =>
      writeRuntimeFile(dir, {
        version: 1 as const,
        port: 1,
        pid: 2,
        instance: 'i',
        token: 'b'.repeat(64),
      }),
    ).toThrow();
  });

  it('removeRuntimeFile deletes the file and is a no-op when absent', () => {
    const dir = makeTempDir();
    writeRuntimeFile(dir, {
      version: 1 as const,
      port: 1,
      pid: 2,
      instance: 'inst-2',
      token: 'c'.repeat(64),
    });
    expect(fs.existsSync(path.join(dir, 'runtime.json'))).toBe(true);
    expect(() => removeRuntimeFile(dir)).not.toThrow();
    expect(fs.existsSync(path.join(dir, 'runtime.json'))).toBe(false);
    expect(() => removeRuntimeFile(dir)).not.toThrow();
  });
});

function policyConfigs(): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return {
    providers: providersFile([
      provider('alpha', { models: [{ id: 'alpha-model', context_window: 100000 }] }),
      provider('workbuddy', {
        driver: 'cli_subagent',
        quota_driver: 'local_ledger',
        api_key_ref: undefined,
        models: [{ id: 'wb-default', context_window: 100000 }],
      }),
    ]),
    tiers: tiersFile({
      cheap_workhorse: {
        label: 'Cheap workhorse',
        chain: ['alpha:alpha-model'],
        fallback_on: ['429'],
      },
      workbuddy_cli: {
        label: 'WorkBuddy CLI',
        chain: ['workbuddy:wb-default'],
        fallback_on: ['429'],
        max_context_pct: 0.8,
        timeout_ms: 120000,
        max_steps: 15,
      },
    }),
  };
}

describe('hub/policyGuard — contract v1 §3', () => {
  it('allows agent pick when routing is unlocked and no workbuddy model is requested', () => {
    const decision = evaluatePolicy(baseState(), policyConfigs(), {
      tool: 'offload_fast_task',
      tier: 'free_first',
    });
    expect(decision.allowed).toBe(true);
    expect(typeof decision.target).toBe('string');
    expect(typeof decision.providerId).toBe('string');
    expect(typeof decision.modelId).toBe('string');
    expect(typeof decision.reason).toBe('string');
    expect(typeof decision.displayBadge).toBe('string');
  });

  it('Layer 1: global lock overrides the requested engine', () => {
    const state = baseState({
      routing: { allowAgentPickEngine: false, lockedTarget: 'alpha:alpha-model' },
    });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'delegate_heavy_subagent',
      engine: 'beta',
    });
    expect(decision.target).toBe('alpha:alpha-model');
    expect(decision.providerId).toBe('alpha');
    expect(decision.modelId).toBe('alpha-model');
  });

  it('Layer 1: global lock overrides the requested tier', () => {
    const state = baseState({
      routing: { allowAgentPickEngine: false, lockedTarget: 'cheap_workhorse' },
    });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'offload_fast_task',
      tier: 'free_first',
    });
    expect(decision.target).toBe('cheap_workhorse');
    expect(decision.tier).toBe('cheap_workhorse');
  });

  it('Layer 1: lockedTarget may be the tier name free_first', () => {
    const state = baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' } });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'offload_fast_task',
      tier: 'cheap_workhorse',
    });
    expect(decision.target).toBe('free_first');
    expect(decision.tier).toBe('free_first');
    expect(decision.providerId).toBe('alpha');
    expect(decision.modelId).toBe('alpha-model');
  });

  it('Layer 1: legacy lockedTarget workbuddy_cli auto-migrates to cheap_workhorse', () => {
    const state = baseState({
      routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' },
    });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'delegate_heavy_subagent',
      engine: 'alpha',
    });
    expect(decision.target).toBe('cheap_workhorse');
    expect(decision.tier).toBe('cheap_workhorse');
    expect(decision.providerId).toBe('alpha');
    expect(decision.modelId).toBe('alpha-model');
  });

  it('Layer 2: workbuddy model lock overrides the requested workbuddyModel', () => {
    const state = baseState({
      routing: { allowAgentPickEngine: true, lockedTarget: 'workbuddy_cli' },
      workbuddy: {
        ...baseState().workbuddy,
        allowAutoModelSwitch: false,
        selectedModel: 'wb-default',
        allowedAutoModels: ['wb-fast'],
      },
    });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'delegate_heavy_subagent',
      workbuddyModel: 'wb-fast',
    });
    expect(decision.modelId).toBe('wb-default');
    expect(decision.autoSwitched).not.toBe(true);
  });

  it('Layer 3: whitelisted workbuddy model is auto-switched with per_task scope', () => {
    const state = baseState({
      workbuddy: {
        ...baseState().workbuddy,
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['wb-fast', 'wb-smart'],
      },
    });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'delegate_heavy_subagent',
      workbuddyModel: 'wb-fast',
    });
    expect(decision.modelId).toBe('wb-fast');
    expect(decision.autoSwitched).toBe(true);
    expect(decision.overwriteDefault).toBe(false);
  });

  it('Layer 3: overwrite_default scope flags overwriteDefault', () => {
    const state = baseState({
      workbuddy: {
        ...baseState().workbuddy,
        allowAutoModelSwitch: true,
        autoSwitchScope: 'overwrite_default',
        allowedAutoModels: ['wb-smart'],
      },
    });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'delegate_heavy_subagent',
      workbuddyModel: 'wb-smart',
    });
    expect(decision.modelId).toBe('wb-smart');
    expect(decision.autoSwitched).toBe(true);
    expect(decision.overwriteDefault).toBe(true);
  });

  it('Layer 3: non-whitelisted model falls back safely to selectedModel', () => {
    const state = baseState({
      workbuddy: {
        ...baseState().workbuddy,
        allowAutoModelSwitch: true,
        selectedModel: 'wb-default',
        allowedAutoModels: ['wb-fast'],
      },
    });
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'delegate_heavy_subagent',
      workbuddyModel: 'wb-not-allowed',
    });
    expect(decision.modelId).toBe('wb-default');
    expect(decision.autoSwitched).not.toBe(true);
  });

  it('Layer 3: missing workbuddyModel uses selectedModel without auto-switch', () => {
    const state = baseState();
    const decision = evaluatePolicy(state, policyConfigs(), {
      tool: 'delegate_heavy_subagent',
    });
    expect(decision.autoSwitched).not.toBe(true);
    expect(decision.modelId.length).toBeGreaterThan(0);
  });

  it('evaluateNativeSubagentPolicy blocks a direct workbuddy CLI-source lock', () => {
    const state = baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy' } });
    const result = evaluateNativeSubagentPolicy(state, 'any-selector');
    expect(result).toEqual({
      allowed: false,
      reason: 'Routing locked to CLI source (workbuddy); use delegate_heavy_subagent instead.',
      resolvedTarget: 'workbuddy',
    });
  });

  it('evaluateNativeSubagentPolicy treats legacy workbuddy_cli lock as cheap_workhorse without warning', () => {
    const state = baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' } });
    const result = evaluateNativeSubagentPolicy(state, 'any-selector');
    expect(result).toEqual({ allowed: true, resolvedTarget: 'cheap_workhorse' });
  });

  it('evaluateNativeSubagentPolicy allows native subagents when routing is unlocked', () => {
    const state = baseState({ routing: { allowAgentPickEngine: true, lockedTarget: 'free_first' } });
    const result = evaluateNativeSubagentPolicy(state, 'any-selector');
    expect(result.allowed).toBe(true);
  });

  it('evaluateNativeSubagentPolicy allows native subagents when locked to a non-workbuddy target', () => {
    const state = baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' } });
    expect(evaluateNativeSubagentPolicy(state, 'sel').allowed).toBe(true);
  });
});

function fallbackConfigs(): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return {
    providers: providersFile([
      provider('alpha', { models: [{ id: 'alpha-model', context_window: 1000 }] }),
      provider('beta', { models: [{ id: 'beta-model', context_window: 1000 }] }),
      provider('gamma', { models: [{ id: 'gamma-model', context_window: 1000000 }] }),
    ]),
    tiers: tiersFile({
      big: {
        label: 'Big',
        chain: ['alpha:alpha-model', 'beta:beta-model', 'gamma:gamma-model'],
        fallback_on: ['429', '503', 'timeout', 'quota_exhausted'],
        max_context_pct: 0.8,
      },
    }),
  };
}

describe('hub/fallbackRouter — contract v1 §3', () => {
  it('estimateRequestTokens follows ceil((prompt+context)/3.5) + historyTokens', () => {
    expect(estimateRequestTokens('abcdefg')).toBe(2);
    expect(estimateRequestTokens('abc', 'defg')).toBe(2);
    expect(estimateRequestTokens('abc', undefined, 100)).toBe(1 + 100);
    expect(estimateRequestTokens('')).toBe(0);
    expect(estimateRequestTokens('a'.repeat(35))).toBe(10);
  });

  it('selectCandidates returns chain nodes in order', () => {
    const configs = fallbackConfigs();
    const candidates = selectCandidates({
      target: 'big',
      tier: 'big',
      state: baseState(),
      configs,
      visibleProviderIds: new Set(['alpha', 'beta', 'gamma']),
      estimatedTokens: 10,
    });
    expect(candidates.map((c) => c.nodeKey)).toEqual([
      'alpha:alpha-model',
      'beta:beta-model',
      'gamma:gamma-model',
    ]);
    expect(candidates[0].provider.id).toBe('alpha');
    expect(candidates[0].model.id).toBe('alpha-model');
  });

  it('selectCandidates skips unconfigured providers', () => {
    const candidates = selectCandidates({
      target: 'big',
      state: baseState(),
      configs: fallbackConfigs(),
      visibleProviderIds: new Set(['beta']),
      estimatedTokens: 10,
    });
    expect(candidates.map((c) => c.nodeKey)).toEqual(['beta:beta-model']);
  });

  it('selectCandidates skips nodes that are cooling down', () => {
    const state = baseState({
      cooldowns: {
        'alpha:alpha-model': { until: new Date(Date.now() + 60_000).toISOString(), reason: '429' },
      },
    });
    const candidates = selectCandidates({
      target: 'big',
      state,
      configs: fallbackConfigs(),
      visibleProviderIds: new Set(['alpha', 'beta', 'gamma']),
      estimatedTokens: 10,
      now: Date.now(),
    });
    expect(candidates.map((c) => c.nodeKey)).not.toContain('alpha:alpha-model');
  });

  it('selectCandidates includes nodes whose cooldown has expired', () => {
    const now = Date.now();
    const state = baseState({
      cooldowns: {
        'alpha:alpha-model': { until: new Date(now - 60_000).toISOString(), reason: '429' },
      },
    });
    const candidates = selectCandidates({
      target: 'big',
      state,
      configs: fallbackConfigs(),
      visibleProviderIds: new Set(['alpha', 'beta', 'gamma']),
      estimatedTokens: 10,
      now,
    });
    expect(candidates.map((c) => c.nodeKey)).toContain('alpha:alpha-model');
  });

  it('selectCandidates skips over-context nodes (window * max_context_pct minus reserved output)', () => {
    const candidates = selectCandidates({
      target: 'big',
      state: baseState(),
      configs: fallbackConfigs(),
      visibleProviderIds: new Set(['alpha', 'beta', 'gamma']),
      estimatedTokens: 5000,
    });
    expect(candidates.map((c) => c.nodeKey)).toEqual(['gamma:gamma-model']);
  });

  it('selectCandidates returns an empty list when nothing is eligible', () => {
    const candidates = selectCandidates({
      target: 'big',
      state: baseState(),
      configs: fallbackConfigs(),
      visibleProviderIds: new Set(),
      estimatedTokens: 10,
    });
    expect(candidates).toEqual([]);
  });

  it('executeWithFallback returns the first successful candidate without switching', async () => {
    const configs = fallbackConfigs();
    const candidates = selectCandidates({
      target: 'big',
      state: baseState(),
      configs,
      visibleProviderIds: new Set(['alpha', 'beta']),
      estimatedTokens: 10,
    });
    const onCooldown = vi.fn();
    const onSwitch = vi.fn();
    const outcome = await executeWithFallback({
      candidates,
      fallbackOn: ['429'],
      execute: async (candidate) => `ok:${candidate.nodeKey}`,
      onCooldown,
      onSwitch,
    });
    expect(outcome.result).toBe('ok:alpha:alpha-model');
    expect(outcome.candidate.nodeKey).toBe('alpha:alpha-model');
    expect(outcome.attempts.length).toBe(1);
    expect(onCooldown).not.toHaveBeenCalled();
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it.each(['429', '503', 'timeout', 'quota_exhausted'])(
    'executeWithFallback falls back on %s and triggers onCooldown + onSwitch',
    async (reason) => {
      const configs = fallbackConfigs();
      const candidates = selectCandidates({
        target: 'big',
        state: baseState(),
        configs,
        visibleProviderIds: new Set(['alpha', 'beta']),
        estimatedTokens: 10,
      });
      const onCooldown = vi.fn();
      const onSwitch = vi.fn();
      const outcome = await executeWithFallback({
        candidates,
        fallbackOn: [reason],
        execute: async (candidate) => {
          if (candidate.nodeKey === 'alpha:alpha-model') {
            const error: any = new Error(reason);
            error.code = reason;
            error.status = reason === '429' ? 429 : reason === '503' ? 503 : undefined;
            error.reason = reason;
            throw error;
          }
          return `ok:${candidate.nodeKey}`;
        },
        onCooldown,
        onSwitch,
      });
      expect(outcome.result).toBe('ok:beta:beta-model');
      expect(outcome.candidate.nodeKey).toBe('beta:beta-model');
      expect(outcome.attempts[0].nodeKey).toBe('alpha:alpha-model');
      expect(onCooldown).toHaveBeenCalled();
      expect(onCooldown.mock.calls[0][0]).toBe('alpha:alpha-model');
      expect(String(onCooldown.mock.calls[0][1])).toContain(reason);
      expect(onSwitch).toHaveBeenCalledTimes(1);
      expect(onSwitch.mock.calls[0][0]).toBe('alpha:alpha-model');
      expect(onSwitch.mock.calls[0][1].nodeKey).toBe('beta:beta-model');
    },
  );

  it('executeWithFallback rethrows when the error is not in fallbackOn', async () => {
    const configs = fallbackConfigs();
    const candidates = selectCandidates({
      target: 'big',
      state: baseState(),
      configs,
      visibleProviderIds: new Set(['alpha', 'beta']),
      estimatedTokens: 10,
    });
    const onCooldown = vi.fn();
    await expect(
      executeWithFallback({
        candidates,
        fallbackOn: ['429'],
        execute: async () => {
          const error: any = new Error('bad_request');
          error.code = 'bad_request';
          throw error;
        },
        onCooldown,
      }),
    ).rejects.toThrow();
    expect(onCooldown).not.toHaveBeenCalled();
  });

  it('executeWithFallback rejects when every candidate fails', async () => {
    const configs = fallbackConfigs();
    const candidates = selectCandidates({
      target: 'big',
      state: baseState(),
      configs,
      visibleProviderIds: new Set(['alpha', 'beta']),
      estimatedTokens: 10,
    });
    const onCooldown = vi.fn();
    await expect(
      executeWithFallback({
        candidates,
        fallbackOn: ['429', '503'],
        execute: async () => {
          const error: any = new Error('503');
          error.code = '503';
          throw error;
        },
        onCooldown,
      }),
    ).rejects.toThrow();
    expect(onCooldown).toHaveBeenCalledTimes(candidates.length);
  });

  it('executeWithFallback rejects immediately with no candidates', async () => {
    await expect(
      executeWithFallback({
        candidates: [],
        fallbackOn: ['429'],
        execute: async () => 'never',
        onCooldown: vi.fn(),
      }),
    ).rejects.toThrow();
  });
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tick(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

describe('hub/workspaceLock — contract v1 §3', () => {
  it('normalizeWorkspaceKey resolves to an absolute normalized path', () => {
    const dir = makeTempDir();
    const key = normalizeWorkspaceKey(path.join(dir, 'sub', '..'));
    expect(path.isAbsolute(key)).toBe(true);
    expect(key).toBe(normalizeWorkspaceKey(dir));
  });

  it('normalizeWorkspaceKey falls back to path.resolve for missing paths', () => {
    const missing = path.join(os.tmpdir(), `agy-missing-${Date.now()}`, 'nested');
    expect(() => normalizeWorkspaceKey(missing)).not.toThrow();
    expect(path.isAbsolute(normalizeWorkspaceKey(missing))).toBe(true);
  });

  it('normalizeWorkspaceKey lowercases on win32', () => {
    if (process.platform !== 'win32') return;
    const dir = makeTempDir();
    expect(normalizeWorkspaceKey(dir.toUpperCase())).toBe(normalizeWorkspaceKey(dir));
  });

  it('acquire returns a release function and activeCount tracks it', async () => {
    const lock = new WorkspaceLock();
    const dir = makeTempDir();
    expect(lock.activeCount(dir)).toBe(0);
    const release = await lock.acquire(dir);
    expect(lock.activeCount(dir)).toBe(1);
    release();
    expect(lock.activeCount(dir)).toBe(0);
  });

  it('same cwd serializes in FIFO order', async () => {
    const lock = new WorkspaceLock();
    const dir = makeTempDir();
    const order: string[] = [];
    const gate = deferred();
    const first = lock.withLock(dir, async () => {
      order.push('start-1');
      await gate.promise;
      order.push('end-1');
    });
    await tick();
    const second = lock.withLock(dir, async () => {
      order.push('start-2');
    });
    const third = lock.withLock(dir, async () => {
      order.push('start-3');
    });
    await tick(10);
    expect(order).toEqual(['start-1']);
    gate.resolve();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'start-3']);
  });

  it('different cwds run concurrently', async () => {
    const lock = new WorkspaceLock();
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const gateA = deferred();
    const gateB = deferred();
    const started: string[] = [];
    const a = lock.withLock(dirA, async () => {
      started.push('a');
      await gateA.promise;
    });
    const b = lock.withLock(dirB, async () => {
      started.push('b');
      await gateB.promise;
    });
    await tick(10);
    expect(started.sort()).toEqual(['a', 'b']);
    expect(lock.activeCount()).toBe(2);
    gateA.resolve();
    gateB.resolve();
    await Promise.all([a, b]);
    expect(lock.activeCount()).toBe(0);
  });

  it('withLock returns the callback result and releases on throw', async () => {
    const lock = new WorkspaceLock();
    const dir = makeTempDir();
    await expect(lock.withLock(dir, async () => 42)).resolves.toBe(42);
    await expect(
      lock.withLock(dir, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(lock.activeCount(dir)).toBe(0);
    await expect(lock.withLock(dir, async () => 'again')).resolves.toBe('again');
  });

  it('AbortSignal cancels a queued waiter without deadlocking later waiters', async () => {
    const lock = new WorkspaceLock();
    const dir = makeTempDir();
    const gate = deferred();
    const holder = lock.withLock(dir, async () => {
      await gate.promise;
    });
    await tick();
    const controller = new AbortController();
    const queued = lock.acquire(dir, { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toBeDefined();
    const after = lock.acquire(dir);
    gate.resolve();
    await holder;
    const release = await after;
    release();
    expect(lock.activeCount(dir)).toBe(0);
  });

  it('AbortSignal on an already-aborted signal rejects immediately', async () => {
    const lock = new WorkspaceLock();
    const dir = makeTempDir();
    const controller = new AbortController();
    controller.abort();
    await expect(lock.acquire(dir, { signal: controller.signal })).rejects.toBeDefined();
    expect(lock.activeCount(dir)).toBe(0);
  });

  it('timeoutMs cancels a queued waiter without deadlocking subsequent waiters', async () => {
    const lock = new WorkspaceLock();
    const dir = makeTempDir();
    const gate = deferred();
    const holder = lock.withLock(dir, async () => {
      await gate.promise;
    });
    await tick();
    const timedOut = lock.acquire(dir, { timeoutMs: 20 });
    await expect(timedOut).rejects.toBeDefined();
    const next = lock.acquire(dir);
    gate.resolve();
    await holder;
    const release = await next;
    release();
    expect(lock.activeCount(dir)).toBe(0);
  });

  it('a lock released twice or never acquired is safe and stays unblocked', async () => {
    const lock = new WorkspaceLock();
    const dir = makeTempDir();
    const release = await lock.acquire(dir);
    release();
    expect(() => release()).not.toThrow();
    const again = await lock.acquire(dir);
    again();
    expect(lock.activeCount(dir)).toBe(0);
  });
});

