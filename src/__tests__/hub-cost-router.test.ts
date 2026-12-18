import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  isModelFree,
  blendedModelCost,
  rankFreeThenCheapCandidates,
} from '../hub/costRouter';
import { selectCandidates, executeWithFallback, type Candidate } from '../hub/fallbackRouter';
import { evaluatePolicy, evaluateNativeSubagentPolicy } from '../hub/policyGuard';
import { HubStateStore } from '../hub/stateStore';
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  TiersConfigFile,
} from '../hub/types';

// ───────────────────────────── fixtures ─────────────────────────────

function model(id: string, extra: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id, context_window: 128_000, ...extra };
}

function provider(id: string, models: ProviderModelSpec[], extra: Partial<ProviderConfig> = {}): ProviderConfig {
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
    ...overrides,
  };
}

function configs(providers: ProviderConfig[], tiers: TiersConfigFile['tiers'] = {}): {
  providers: ProvidersConfigFile;
  tiers: TiersConfigFile;
} {
  return {
    providers: { version: 1, providers },
    tiers: { version: 1, tiers },
  };
}

const NOW = Date.parse('2025-01-01T00:00:00.000Z');
const FUTURE = new Date(NOW + 60_000).toISOString();

// ───────────────────────────── isModelFree / blendedModelCost ─────────────────────────────

describe('isModelFree', () => {
  it('treats is_free:true as free', () => {
    const p = provider('a', [model('m', { is_free: true, price_per_1m_in: 5, price_per_1m_out: 5 })]);
    expect(isModelFree(p, p.models[0])).toBe(true);
  });

  it('treats local-category providers as free', () => {
    const p = provider('local1', [model('m', { price_per_1m_in: 9, price_per_1m_out: 9 })], {
      category: 'local',
    } as Partial<ProviderConfig>);
    expect(isModelFree(p, p.models[0])).toBe(true);
  });

  it('treats zero-priced models as free', () => {
    const p = provider('a', [model('m', { price_per_1m_in: 0, price_per_1m_out: 0 })]);
    expect(isModelFree(p, p.models[0])).toBe(true);
  });

  it('treats paid models as not free', () => {
    const p = provider('a', [model('m', { price_per_1m_in: 1, price_per_1m_out: 2 })]);
    expect(isModelFree(p, p.models[0])).toBe(false);
  });
});

describe('blendedModelCost', () => {
  it('returns 0 for free models', () => {
    const p = provider('a', [model('m', { is_free: true })]);
    expect(blendedModelCost(p, p.models[0])).toBe(0);
  });

  it('computes input + 3x output for paid models', () => {
    const p = provider('a', [model('m', { price_per_1m_in: 2, price_per_1m_out: 4 })]);
    expect(blendedModelCost(p, p.models[0])).toBe(2 + 3 * 4);
  });

  it('orders paid models by ascending blended cost', () => {
    const cheap = provider('cheap', [model('m', { price_per_1m_in: 1, price_per_1m_out: 1 })]);
    const pricey = provider('pricey', [model('m', { price_per_1m_in: 10, price_per_1m_out: 10 })]);
    expect(blendedModelCost(cheap, cheap.models[0])).toBeLessThan(
      blendedModelCost(pricey, pricey.models[0]),
    );
  });
});

// ───────────────────────────── rankFreeThenCheapCandidates ─────────────────────────────

describe('rankFreeThenCheapCandidates', () => {
  const freeProvider = provider('free', [model('free-model', { is_free: true })]);
  const localProvider = provider('local', [model('local-model', { price_per_1m_in: 0, price_per_1m_out: 0 })], {
    category: 'local',
  } as Partial<ProviderConfig>);
  const cheapProvider = provider('cheap', [model('cheap-model', { price_per_1m_in: 1, price_per_1m_out: 1 })]);
  const priceyProvider = provider('pricey', [model('pricey-model', { price_per_1m_in: 10, price_per_1m_out: 10 })]);

  const allProviders = [priceyProvider, cheapProvider, localProvider, freeProvider];
  const visible = new Set(allProviders.map((p) => p.id));

  it('ranks ALL free/local models before any paid model', () => {
    const ranked = rankFreeThenCheapCandidates({
      state: baseState(),
      configs: configs(allProviders),
      visibleProviderIds: visible,
      estimatedTokens: 1000,
      now: NOW,
    });
    const tiers = ranked.map((c) => c.costTier);
    const firstPaid = tiers.indexOf('cheap');
    expect(firstPaid).toBeGreaterThan(0);
    expect(tiers.slice(firstPaid).every((t) => t === 'cheap')).toBe(true);
    expect(tiers.slice(0, firstPaid).every((t) => t === 'free')).toBe(true);
    expect(ranked.filter((c) => c.costTier === 'free')).toHaveLength(2);
  });

  it('sorts paid models ascending by blended cost', () => {
    const ranked = rankFreeThenCheapCandidates({
      state: baseState(),
      configs: configs(allProviders),
      visibleProviderIds: visible,
      estimatedTokens: 1000,
      now: NOW,
    });
    const paid = ranked.filter((c) => c.costTier === 'cheap');
    expect(paid.map((c) => c.nodeKey)).toEqual(['cheap:cheap-model', 'pricey:pricey-model']);
  });

  it('skips cooled-down free models', () => {
    const state = baseState({
      cooldowns: { 'free:free-model': { until: FUTURE, reason: '429' } },
    });
    const ranked = rankFreeThenCheapCandidates({
      state,
      configs: configs(allProviders),
      visibleProviderIds: visible,
      estimatedTokens: 1000,
      now: NOW,
    });
    expect(ranked.some((c) => c.nodeKey === 'free:free-model')).toBe(false);
    expect(ranked[0].nodeKey).toBe('local:local-model');
  });

  it('falls through to cheapest paid model when all free models are cooling', () => {
    const state = baseState({
      cooldowns: {
        'free:free-model': { until: FUTURE, reason: '429' },
        'local:local-model': { until: FUTURE, reason: '429' },
      },
    });
    const ranked = rankFreeThenCheapCandidates({
      state,
      configs: configs(allProviders),
      visibleProviderIds: visible,
      estimatedTokens: 1000,
      now: NOW,
    });
    expect(ranked).toHaveLength(2);
    expect(ranked[0].nodeKey).toBe('cheap:cheap-model');
    expect(ranked[0].costTier).toBe('cheap');
  });

  it('skips over-context models', () => {
    const tiny = provider('tiny', [model('tiny-model', { is_free: true, context_window: 1000 })]);
    const ranked = rankFreeThenCheapCandidates({
      state: baseState(),
      configs: configs([tiny, cheapProvider]),
      visibleProviderIds: new Set(['tiny', 'cheap']),
      estimatedTokens: 5000,
      now: NOW,
    });
    expect(ranked.some((c) => c.nodeKey === 'tiny:tiny-model')).toBe(false);
    expect(ranked[0].nodeKey).toBe('cheap:cheap-model');
  });
});

// ───────────────────────────── HubStateStore.setSubagentOverride ─────────────────────────────

describe('HubStateStore.setSubagentOverride', () => {
  let dir: string;
  let store: HubStateStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cost-router-'));
    store = new HubStateStore({ dataDir: dir, now: () => NOW });
  });

  afterEach(() => {
    store.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('persists a free_then_cheap policy into subagentDefaults atomically to disk', () => {
    store.setSubagentOverride('explore', { mode: 'free_then_cheap' });
    const statePath = path.join(dir, 'hub', 'hub-state.json');
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8')) as HubState;
    expect(persisted.subagentDefaults?.explore).toEqual({ strategy: 'free_then_cheap' });
    expect(persisted.subagentOverrides?.explore).toBeUndefined();
  });

  it('clears an override when set to inherit', () => {
    store.setSubagentOverride('explore', { mode: 'free_then_cheap' });
    store.setSubagentOverride('explore', { mode: 'inherit' });
    expect(store.getState().subagentOverrides?.explore).toBeUndefined();
    expect(store.getState().subagentDefaults?.explore).toBeUndefined();
  });

  it('clears an override when set to null', () => {
    store.setSubagentOverride('explore', { mode: 'fixed', target: 'cheap:cheap-model' });
    store.setSubagentOverride('explore', null);
    expect(store.getState().subagentOverrides?.explore).toBeUndefined();
    expect(store.getState().subagentDefaults?.explore).toBeUndefined();
  });

  it('triggers onSchemaDirty when an override is added', () => {
    let dirty = 0;
    store.onSchemaDirty(() => {
      dirty += 1;
    });
    store.setSubagentOverride('explore', { mode: 'free_then_cheap' });
    expect(dirty).toBeGreaterThan(0);
  });
});

// ───────────────────────────── evaluatePolicy / evaluateNativeSubagentPolicy ─────────────────────────────

describe('evaluatePolicy subagent overrides', () => {
  const freeProvider = provider('free', [model('free-model', { is_free: true })]);
  const cheapProvider = provider('cheap', [model('cheap-model', { price_per_1m_in: 1, price_per_1m_out: 1 })]);
  const cfg = configs([freeProvider, cheapProvider], {
    free_first: { label: 'Free', chain: ['free:free-model'], fallback_on: ['429'] },
  });

  it('applies free_then_cheap override when routing is unlocked', () => {
    const state = baseState({ subagentOverrides: { explore: { mode: 'free_then_cheap' } } });
    const decision = evaluatePolicy(state, cfg, { tool: 'delegate_heavy_subagent', subagentKey: 'explore' });
    expect(decision.allowed).toBe(true);
    expect(decision.tier).toBe('free_then_cheap');
    expect(decision.providerId).toBe('free');
    expect(decision.modelId).toBe('free-model');
  });

  it('applies fixed override when routing is unlocked', () => {
    const state = baseState({
      subagentOverrides: { explore: { mode: 'fixed', target: 'cheap:cheap-model' } },
    });
    const decision = evaluatePolicy(state, cfg, { tool: 'delegate_heavy_subagent', subagentKey: 'explore' });
    expect(decision.allowed).toBe(true);
    expect(decision.providerId).toBe('cheap');
    expect(decision.modelId).toBe('cheap-model');
    expect(decision.reason).toBe('subagent_override:fixed');
  });

  it('global lock takes precedence over subagent override', () => {
    const state = baseState({
      routing: { allowAgentPickEngine: false, lockedTarget: 'cheap:cheap-model' },
      subagentOverrides: { explore: { mode: 'free_then_cheap' } },
    });
    const decision = evaluatePolicy(state, cfg, { tool: 'delegate_heavy_subagent', subagentKey: 'explore' });
    expect(decision.providerId).toBe('cheap');
    expect(decision.modelId).toBe('cheap-model');
    expect(decision.reason).toContain('locked');
  });

  it('evaluateNativeSubagentPolicy resolves free_then_cheap override to the tier', () => {
    const state = baseState({ subagentOverrides: { explore: { mode: 'free_then_cheap' } } });
    const result = evaluateNativeSubagentPolicy(state, 'explore');
    expect(result.allowed).toBe(true);
    expect(result.resolvedTarget).toBe('tier:free_then_cheap');
  });

  it('evaluateNativeSubagentPolicy treats legacy workbuddy_cli lock as cheap_workhorse', () => {
    const state = baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' } });
    const result = evaluateNativeSubagentPolicy(state, 'explore');
    expect(result.allowed).toBe(true);
    expect(result.resolvedTarget).toBe('cheap_workhorse');
  });

  it('evaluateNativeSubagentPolicy blocks a direct WorkBuddy CLI-source lock', () => {
    const state = baseState({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy' } });
    const result = evaluateNativeSubagentPolicy(state, 'explore');
    expect(result).toEqual({
      allowed: false,
      reason: 'Routing locked to CLI source (workbuddy); use delegate_heavy_subagent instead.',
      resolvedTarget: 'workbuddy',
    });
  });
});

// ───────────────────────────── selectCandidates + executeWithFallback ─────────────────────────────

describe('selectCandidates + executeWithFallback (free_then_cheap)', () => {
  const freeA = provider('freeA', [model('free-a', { is_free: true })]);
  const freeB = provider('freeB', [model('free-b', { is_free: true })]);
  const cheap = provider('cheap', [model('cheap-model', { price_per_1m_in: 1, price_per_1m_out: 1 })]);
  const cfg = configs([cheap, freeB, freeA]);

  it('starts with a free model and cascades free -> free -> cheapest paid on 429', async () => {
    const state = baseState();
    const candidates = selectCandidates({
      target: 'tier:free_then_cheap',
      state,
      configs: cfg,
      visibleProviderIds: new Set(['freeA', 'freeB', 'cheap']),
      estimatedTokens: 1000,
      now: NOW,
    });
    expect(candidates.length).toBe(3);
    expect(candidates[0].nodeKey).toBe('freeA:free-a');
    expect(candidates[1].nodeKey).toBe('freeB:free-b');
    expect(candidates[2].nodeKey).toBe('cheap:cheap-model');

    const tried: string[] = [];
    const cooled: string[] = [];
    const result = await executeWithFallback<{ ok: string }>({
      candidates,
      fallbackOn: ['429'],
      execute: async (candidate: Candidate) => {
        tried.push(candidate.nodeKey);
        if (candidate.nodeKey !== 'cheap:cheap-model') {
          const err = new Error('rate limited') as Error & { status?: number };
          err.status = 429;
          throw err;
        }
        return { ok: candidate.nodeKey };
      },
      onCooldown: (key) => cooled.push(key),
    });

    expect(tried).toEqual(['freeA:free-a', 'freeB:free-b', 'cheap:cheap-model']);
    expect(cooled).toEqual(['freeA:free-a', 'freeB:free-b']);
    expect(result.candidate.nodeKey).toBe('cheap:cheap-model');
    expect(result.result).toEqual({ ok: 'cheap:cheap-model' });
  });
});
