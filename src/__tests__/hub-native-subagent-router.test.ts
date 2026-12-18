import { describe, expect, it, vi } from 'vitest';
import {
  matchHubCandidateToCustomModel,
  normalizeHubEndpoint,
  resolveNativeSubagentToCustomModel,
  resolveTargetToCustomModel,
} from '../hub/nativeSubagentRouter';
import type { HubState, ProviderConfig, ProviderModelSpec, ProvidersConfigFile, TiersConfigFile } from '../hub/types';
import type { CustomModel } from '../proxy';
import { SubagentRoutingBridge, type SubagentResolveMeta } from '../proxy/subagentRouting';

// ───────────────────────────── fixtures ─────────────────────────────

function model(id: string, extra: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id, context_window: 128_000, ...extra };
}

function provider(id: string, models: ProviderModelSpec[], extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return { id, driver: 'api_agent', quota_driver: 'rate_limit', models, ...extra };
}

const DEEPSEEK_BASE = 'https://api.deepseek.com';
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const ZHIPU_BASE = 'https://open.bigmodel.cn/api/paas/v4';

function providers(): ProviderConfig[] {
  return [
    provider('deepseek', [model('deepseek-chat'), model('deepseek-reasoner')], { base_url: DEEPSEEK_BASE }),
    provider(
      'openrouter_free',
      [
        model('deepseek/deepseek-chat-v3-0324:free', { is_free: true }),
        model('meta-llama/llama-3.3-70b-instruct:free', { is_free: true }),
      ],
      { base_url: OPENROUTER_BASE },
    ),
    provider('zhipu', [model('glm-4.5', { price_per_1m_in: 0.6, price_per_1m_out: 2.2 })], {
      base_url: ZHIPU_BASE,
    }),
  ];
}

function tiers(): TiersConfigFile['tiers'] {
  return {
    free_first: { label: 'Free First', chain: ['openrouter_free', 'deepseek'], fallback_on: ['error'] },
    cheap_workhorse: { label: 'Cheap Workhorse', chain: ['deepseek', 'zhipu'], fallback_on: ['error'] },
  };
}

function configs(): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return { providers: { version: 1, providers: providers() }, tiers: { version: 1, tiers: tiers() } };
}

function customModel(name: string, extra: Partial<CustomModel> = {}): CustomModel {
  return {
    name,
    displayName: name,
    description: '',
    provider: 'deepseek',
    apiKey: '',
    apiUrl: `${DEEPSEEK_BASE}/v1/chat/completions`,
    externalModelName: name,
    ...extra,
  };
}

function customModels(): CustomModel[] {
  return [
    customModel('ds-chat', { externalModelName: 'deepseek-chat', apiUrl: `${DEEPSEEK_BASE}/chat/completions` }),
    customModel('ds-reasoner', {
      externalModelName: 'deepseek-reasoner',
      apiUrl: `${DEEPSEEK_BASE}/chat/completions`,
    }),
    customModel('free-chat', {
      provider: 'openrouter_free',
      externalModelName: 'deepseek/deepseek-chat-v3-0324:free',
      apiUrl: `${OPENROUTER_BASE}/chat/completions`,
    }),
    customModel('free-llama', {
      provider: 'openrouter_free',
      externalModelName: 'meta-llama/llama-3.3-70b-instruct:free',
      apiUrl: `${OPENROUTER_BASE}/chat/completions`,
    }),
    customModel('glm', {
      provider: 'zhipu',
      externalModelName: 'glm-4.5',
      apiUrl: `${ZHIPU_BASE}/chat/completions`,
    }),
  ];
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
    providerSettings: { openrouter_free: { selectedModel: 'meta-llama/llama-3.3-70b-instruct:free' } },
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    subagentOverrides: {},
    ...overrides,
  };
}

function run(input: {
  selector: string;
  state?: HubState;
  typeName?: string;
  role?: string;
  preferredDeepseek?: string | null;
  models?: CustomModel[];
}) {
  return resolveNativeSubagentToCustomModel({
    state: input.state ?? baseState(),
    configs: configs(),
    customModels: input.models ?? customModels(),
    selector: input.selector,
    typeName: input.typeName,
    role: input.role,
    preferredDeepseek: input.preferredDeepseek,
    nowMs: Date.parse('2025-01-01T00:00:00.000Z'),
  });
}

const locked = (target: string): HubState =>
  baseState({ routing: { allowAgentPickEngine: false, lockedTarget: target } });

const cooldown = (nodeKey: string): HubState =>
  baseState({ cooldowns: { [nodeKey]: { until: '2025-01-01T00:10:00.000Z', reason: '429' } } });

// ───────────────────────────── endpoint normalization ─────────────────────────────

describe('normalizeHubEndpoint', () => {
  it.each([
    ['https://api.deepseek.com', DEEPSEEK_BASE],
    ['https://api.deepseek.com/', DEEPSEEK_BASE],
    ['https://api.deepseek.com/v1/chat/completions', 'https://api.deepseek.com/v1'],
    ['https://api.deepseek.com/chat/completions/', DEEPSEEK_BASE],
    ['https://openrouter.ai/api/v1/chat/completions', OPENROUTER_BASE],
    ['https://openrouter.ai/api/v1/messages', OPENROUTER_BASE],
    ['https://openrouter.ai/api/v1/', OPENROUTER_BASE],
  ])('normalizes %s to the provider base URL', (input, expected) => {
    expect(normalizeHubEndpoint(input)).toBe(expected);
  });

  it('returns an empty string for missing endpoints', () => {
    expect(normalizeHubEndpoint(undefined)).toBe('');
    expect(normalizeHubEndpoint('   ')).toBe('');
  });
});

// ───────────────────────────── candidate → custom model ─────────────────────────────

describe('matchHubCandidateToCustomModel', () => {
  it('matches the same upstream model name behind the same endpoint', () => {
    const matched = matchHubCandidateToCustomModel(
      customModels(),
      { id: 'openrouter_free', base_url: `${OPENROUTER_BASE}/`, driver: 'api_agent', quota_driver: 'rate_limit', models: [] },
      'deepseek/deepseek-chat-v3-0324:free',
    );
    expect(matched?.name).toBe('free-chat');
  });

  it('falls back to the model name when the provider endpoint is unknown', () => {
    const matched = matchHubCandidateToCustomModel(customModels(), undefined, 'glm-4.5');
    expect(matched?.name).toBe('glm');
  });

  it('matches by provider endpoint alone when the upstream id differs', () => {
    const matched = matchHubCandidateToCustomModel(
      customModels(),
      { id: 'my-zhipu', base_url: ZHIPU_BASE, driver: 'api_agent', quota_driver: 'rate_limit', models: [] },
      'glm-4.6-air',
    );
    expect(matched?.name).toBe('glm');
  });

  it('honours the HUD-selected DeepSeek model for the deepseek provider', () => {
    const matched = matchHubCandidateToCustomModel(
      customModels(),
      provider('deepseek', [model('deepseek-reasoner')], { base_url: DEEPSEEK_BASE }),
      'deepseek-reasoner',
      'ds-reasoner',
    );
    expect(matched?.name).toBe('ds-reasoner');
  });

  it('never selects a disabled custom model', () => {
    const models = customModels().map((entry) =>
      entry.name === 'glm' ? { ...entry, enabled: false } : entry,
    );
    expect(matchHubCandidateToCustomModel(models, undefined, 'glm-4.5')).toBeUndefined();
  });
});

// ───────────────────────────── target resolution ─────────────────────────────

describe('resolveTargetToCustomModel', () => {
  const resolve = (target: string, state = baseState(), models = customModels(), preferredDeepseek?: string) =>
    resolveTargetToCustomModel(target, {
      state,
      configs: configs(),
      customModels: models,
      preferredDeepseek,
      nowMs: Date.parse('2025-01-01T00:00:00.000Z'),
    });

  it('resolves the deepseek alias to the HUD-selected DeepSeek model', () => {
    expect(resolve('deepseek', baseState(), customModels(), 'ds-reasoner')?.name).toBe('ds-reasoner');
    expect(resolve('ds')?.name).toBe('ds-chat');
  });

  it('resolves a tier chain entry to its configured custom model', () => {
    expect(resolve('free_first')?.name).toBe('free-llama');
    expect(resolve('cheap_workhorse')?.name).toBe('glm');
    expect(resolve('tier:free_then_cheap')?.name).toBe('free-chat');
  });

  it('resolves a bare provider id through its selected model', () => {
    expect(resolve('openrouter_free')?.name).toBe('free-llama');
    expect(resolve('zhipu')?.name).toBe('glm');
  });

  it('resolves provider:model targets that providers.json cannot expand', () => {
    const models = [
      ...customModels(),
      customModel('relay-gpt', {
        provider: 'openrouter',
        externalModelName: 'openai/gpt-4o-mini',
        apiUrl: `${OPENROUTER_BASE}/chat/completions`,
      }),
    ];
    expect(resolve('openrouter:openai/gpt-4o-mini', baseState(), models)?.name).toBe('relay-gpt');
  });

  it('skips nodes whose cooldown has not expired', () => {
    const state = cooldown('openrouter_free:deepseek/deepseek-chat-v3-0324:free');
    expect(resolve('tier:free_then_cheap', state)?.name).toBe('free-llama');
  });

  it('returns undefined for an empty or unknown target', () => {
    expect(resolve('   ')).toBeUndefined();
    expect(resolve('no-such-model')).toBeUndefined();
  });
});

// ───────────────────────────── policy guard / routing lock ─────────────────────────────

describe('resolveNativeSubagentToCustomModel — policy guard', () => {
  it('blocks a direct workbuddy CLI-source lock by policy', () => {
    const result = run({ selector: 'inherit', state: locked('workbuddy') });
    expect(result).toEqual({
      allowed: false,
      reason: 'Routing locked to CLI source (workbuddy); use delegate_heavy_subagent instead.',
      resolvedTarget: 'workbuddy',
      source: 'policy_block',
    });
  });

  it('treats legacy workbuddy_cli lock as cheap_workhorse without warning', () => {
    const result = run({ selector: 'inherit', state: locked('workbuddy_cli') });
    expect(result).toEqual({
      allowed: true,
      modelName: 'glm',
      resolvedTarget: 'cheap_workhorse',
      source: 'hub_lock',
    });
  });
});

describe('resolveNativeSubagentToCustomModel — HUD routing lock', () => {
  it.each(['inherit', 'flash', 'pro'])('overrides the built-in %s tier with the locked DeepSeek model', (selector) => {
    expect(run({ selector, state: locked('deepseek') })).toEqual({
      allowed: true,
      modelName: 'ds-chat',
      resolvedTarget: 'deepseek',
      source: 'hub_lock',
    });
  });

  it('honours the HUD-selected DeepSeek model when locked to deepseek', () => {
    const result = run({ selector: 'flash', state: locked('deepseek'), preferredDeepseek: 'ds-reasoner' });
    expect(result.modelName).toBe('ds-reasoner');
    expect(result.source).toBe('hub_lock');
  });

  it('overrides a built-in tier with the locked free_first tier model', () => {
    expect(run({ selector: 'inherit', state: locked('free_first') })).toEqual({
      allowed: true,
      modelName: 'free-llama',
      resolvedTarget: 'free_first',
      source: 'hub_lock',
    });
  });

  it('overrides a built-in tier with a locked provider:model target', () => {
    const result = run({ selector: 'flash', state: locked('openrouter_free:deepseek/deepseek-chat-v3-0324:free') });
    expect(result).toEqual({
      allowed: true,
      modelName: 'free-chat',
      resolvedTarget: 'openrouter_free:deepseek/deepseek-chat-v3-0324:free',
      source: 'hub_lock',
    });
  });

  it('falls through cleanly when the locked target has no custom model', () => {
    const result = run({ selector: 'flash', state: locked('local_lm_studio') });
    expect(result.source).toBe('passthrough');
    expect(result.modelName).toBeUndefined();
  });

  it('still resolves an explicit saved custom model under a lock without a match', () => {
    const result = run({ selector: 'glm', state: locked('local_lm_studio') });
    expect(result).toEqual({ allowed: true, modelName: 'glm', resolvedTarget: 'glm', source: 'custom_model' });
  });
});

// ───────────────────────────── subagent overrides ─────────────────────────────

describe('resolveNativeSubagentToCustomModel — subagent overrides', () => {
  const researchFree = baseState({
    subagentOverrides: { research: { mode: 'free_then_cheap' } },
  });

  it.each(['inherit', 'flash'])('maps TypeName=research Model=%s to the Free→Cheap winner', (selector) => {
    expect(run({ selector, typeName: 'research', state: researchFree })).toEqual({
      allowed: true,
      modelName: 'free-chat',
      resolvedTarget: 'tier:free_then_cheap',
      source: 'hub_override',
    });
  });

  it('skips providers currently in cooldown', () => {
    const state = baseState({
      subagentOverrides: { research: { mode: 'free_then_cheap' } },
      cooldowns: {
        'openrouter_free:deepseek/deepseek-chat-v3-0324:free': { until: '2025-01-01T00:10:00.000Z', reason: '429' },
      },
    });
    const result = run({ selector: 'flash', typeName: 'research', state });
    expect(result.modelName).toBe('free-llama');
    expect(result.source).toBe('hub_override');
  });

  it('honours a fixed override pointing at a relay provider:model target', () => {
    const models = [
      ...customModels(),
      customModel('relay-gpt', {
        provider: 'openrouter',
        externalModelName: 'openai/gpt-4o-mini',
        apiUrl: `${OPENROUTER_BASE}/chat/completions`,
      }),
    ];
    const state = baseState({
      subagentOverrides: { self: { mode: 'fixed', target: 'openrouter:openai/gpt-4o-mini' } },
    });
    expect(run({ selector: 'inherit', typeName: 'self', state, models })).toEqual({
      allowed: true,
      modelName: 'relay-gpt',
      resolvedTarget: 'openrouter:openai/gpt-4o-mini',
      source: 'hub_override',
    });
  });

  it('keeps the override keyed by TypeName even when the selector is a custom model', () => {
    const state = baseState({
      subagentOverrides: { research: { mode: 'fixed', target: 'zhipu:glm-4.5' } },
    });
    const result = run({ selector: 'ds-chat', typeName: 'research', state });
    expect(result.modelName).toBe('glm');
    expect(result.source).toBe('hub_override');
  });

  it('ignores overrides while the routing lock is active', () => {
    const state = baseState({
      routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' },
      subagentOverrides: { research: { mode: 'fixed', target: 'zhipu:glm-4.5' } },
    });
    const result = run({ selector: 'inherit', typeName: 'research', state });
    expect(result.source).toBe('hub_lock');
    expect(result.modelName).toBe('free-llama');
  });

  it('applies an override keyed by a selector when no TypeName matches', () => {
    const state = baseState({ subagentOverrides: { flash: { mode: 'fixed', target: 'zhipu:glm-4.5' } } });
    expect(run({ selector: 'flash', state })).toEqual({
      allowed: true,
      modelName: 'glm',
      resolvedTarget: 'zhipu:glm-4.5',
      source: 'hub_override',
    });
  });
});

// ───────────────────────────── explicit Hub targets ─────────────────────────────

describe('resolveNativeSubagentToCustomModel — explicit Hub targets', () => {
  it.each([
    ['auto', 'free-chat'],
    ['free_first', 'free-llama'],
    ['cheap_workhorse', 'glm'],
    ['openrouter_free', 'free-llama'],
    ['tier:free_then_cheap', 'free-chat'],
    ['zhipu:glm-4.5', 'glm'],
  ])('resolves %s to an enabled custom model', (selector, expected) => {
    expect(run({ selector })).toEqual({
      allowed: true,
      modelName: expected,
      resolvedTarget: selector,
      source: 'hub_target',
    });
  });

  it('reports the original selector for the auto alias', () => {
    expect(run({ selector: 'auto' }).resolvedTarget).toBe('auto');
  });

  it('prefers an exact saved model name that contains a colon', () => {
    const models = [
      ...customModels(),
      customModel('zhipu:glm-4.5', { provider: 'zhipu', externalModelName: 'glm-4.5', apiUrl: ZHIPU_BASE }),
    ];
    expect(run({ selector: 'zhipu:glm-4.5', models })).toEqual({
      allowed: true,
      modelName: 'zhipu:glm-4.5',
      resolvedTarget: 'zhipu:glm-4.5',
      source: 'custom_model',
    });
  });
});

// ───────────────────────────── passthrough & saved models ─────────────────────────────

describe('resolveNativeSubagentToCustomModel — passthrough', () => {
  it.each(['inherit', 'flash_lite', 'flash', 'pro', ''])(
    'leaves the built-in tier %s untouched when nothing overrides it',
    (selector) => {
      expect(run({ selector })).toEqual({ allowed: true, source: 'passthrough' });
    },
  );

  it('leaves a built-in tier untouched when an unrelated subagent has an override', () => {
    const state = baseState({ subagentOverrides: { research: { mode: 'free_then_cheap' } } });
    expect(run({ selector: 'pro', typeName: 'self', state })).toEqual({ allowed: true, source: 'passthrough' });
  });

  it('resolves a saved custom-model selector directly', () => {
    expect(run({ selector: 'glm' })).toEqual({
      allowed: true,
      modelName: 'glm',
      resolvedTarget: 'glm',
      source: 'custom_model',
    });
  });

  it('reports an unknown custom model selector without blocking the spawn', () => {
    expect(run({ selector: 'not-configured' })).toEqual({
      allowed: true,
      modelName: undefined,
      resolvedTarget: undefined,
      source: 'custom_model',
    });
  });
});

// ───────────────────────────── subagentRouting end-to-end ─────────────────────────────

function spawnCall(entries: Record<string, unknown>[]) {
  return {
    content: {
      role: 'model',
      parts: [{ functionCall: { name: 'invoke_subagent', args: { Subagents: entries } } }],
    },
  };
}

type SpawnResult = ReturnType<typeof spawnCall>;
const spawnedEntry = (value: SpawnResult, index = 0): Record<string, unknown> =>
  (value.content.parts[0].functionCall.args as { Subagents: Record<string, unknown>[] }).Subagents[index];

describe('subagentRouting.rewriteCall with Hub metadata', () => {
  it('passes TypeName to the resolver and rewrites the tier to the Hub model', () => {
    const bridge = new SubagentRoutingBridge();
    const resolve = vi.fn((selector: string, meta?: SubagentResolveMeta) =>
      selector === 'flash' && meta?.typeName === 'research' ? 'free-chat' : undefined,
    );
    const context = bridge.prepareRequest(
      { conversationId: 'parent', contents: [{ role: 'user', parts: [{ text: 'Delegate.' }] }] },
      resolve,
    ).context;

    const rewritten = bridge.rewriteCandidate(
      spawnCall([{ Model: 'flash', TypeName: 'research', Prompt: 'Research the repo.' }]),
      context,
      resolve,
    );

    expect(resolve).toHaveBeenCalledWith('flash', { typeName: 'research' });
    const entry = spawnedEntry(rewritten);
    expect(entry.Model).toBe('inherit');
    expect(String(entry.Prompt)).toMatch(/\[antigravity-subagent-route:[0-9a-f-]{36}\]$/);
  });

  it('leaves the built-in tier untouched when the resolver has no override', () => {
    const bridge = new SubagentRoutingBridge();
    const resolve = vi.fn((selector: string, meta?: SubagentResolveMeta) => {
      void selector;
      void meta;
      return undefined;
    });
    const context = bridge.prepareRequest(
      { conversationId: 'parent', contents: [{ role: 'user', parts: [{ text: 'Delegate.' }] }] },
      resolve,
    ).context;

    const rewritten = bridge.rewriteCandidate(
      spawnCall([{ Model: 'flash', TypeName: 'self', Prompt: 'Check the tests.' }]),
      context,
      resolve,
    );

    expect(resolve).toHaveBeenCalledWith('flash', { typeName: 'self' });
    const entry = spawnedEntry(rewritten);
    expect(entry.Model).toBe('flash');
    expect(entry.Prompt).toBe('Check the tests.');
  });

  it('forwards only the role when a spawn has no TypeName', () => {
    const bridge = new SubagentRoutingBridge();
    const resolve = vi.fn((selector: string, meta?: SubagentResolveMeta) =>
      selector === 'inherit' && meta?.role === 'Reviewer' ? 'ds-reasoner' : undefined,
    );
    const context = bridge.prepareRequest(
      { conversationId: 'parent', contents: [{ role: 'user', parts: [{ text: 'Delegate.' }] }] },
      resolve,
    ).context;

    const rewritten = bridge.rewriteCandidate(
      spawnCall([{ Role: 'Reviewer', Prompt: 'Review the diff.' }]),
      context,
      resolve,
    );

    expect(resolve).toHaveBeenCalledWith('inherit', { role: 'Reviewer' });
    const entry = spawnedEntry(rewritten);
    expect(entry.Model).toBe('inherit');
    expect(String(entry.Prompt)).toMatch(/\[antigravity-subagent-route:[0-9a-f-]{36}\]$/);
  });

  it('requires a text Prompt before routing a built-in tier to a Hub model', () => {
    const bridge = new SubagentRoutingBridge();
    const resolve = vi.fn(() => 'free-chat');
    const context = bridge.prepareRequest(
      { conversationId: 'parent', contents: [{ role: 'user', parts: [{ text: 'Delegate.' }] }] },
      resolve,
    ).context;

    expect(() => bridge.rewriteCandidate(spawnCall([{ Model: 'flash' }]), context, resolve)).toThrow(
      'Custom-model subagents require a text Prompt for safe routing.',
    );
  });

  it('keeps routing a custom selector through requireModel with metadata', () => {
    const bridge = new SubagentRoutingBridge();
    const resolve = vi.fn((selector: string, meta?: SubagentResolveMeta) => {
      void meta;
      return selector === 'glm' ? 'glm' : undefined;
    });
    const context = bridge.prepareRequest(
      { conversationId: 'parent', contents: [{ role: 'user', parts: [{ text: 'Delegate.' }] }] },
      resolve,
    ).context;

    const rewritten = bridge.rewriteCandidate(
      spawnCall([{ Model: 'glm', TypeName: 'research', Prompt: 'Ask GLM.' }]),
      context,
      resolve,
    );

    expect(resolve).toHaveBeenCalledWith('glm', { typeName: 'research' });
    expect(spawnedEntry(rewritten).Model).toBe('inherit');
  });
});
