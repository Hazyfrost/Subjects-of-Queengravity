import { describe, expect, it, vi } from 'vitest';
import { evaluateNativeSubagentPolicy, evaluatePolicy } from '../hub/policyGuard';
import { applyFreeFirstProviderPriority, rankFreeThenCheapCandidates } from '../hub/costRouter';
import { selectCandidates } from '../hub/fallbackRouter';
import { resolveNativeSubagentToCustomModel, resolveTargetToCustomModel } from '../hub/nativeSubagentRouter';
import { TaskManager } from '../hub/taskManager';
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  TiersConfigFile,
  WorkbuddyRoutingModel,
} from '../hub/types';
import type { CustomModel } from '../proxy';

function model(id: string, extra: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id, context_window: 128_000, ...extra };
}

function provider(id: string, models: ProviderModelSpec[], extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return { id, driver: 'api_agent', quota_driver: 'rate_limit', models, ...extra };
}

function customModel(name: string, extra: Partial<CustomModel> = {}): CustomModel {
  return {
    name,
    displayName: name,
    description: '',
    provider: 'deepseek',
    apiKey: '',
    apiUrl: 'https://api.deepseek.com/v1/chat/completions',
    externalModelName: name,
    enabled: true,
    ...extra,
  };
}

const ORDER_CONFIGS: { providers: ProvidersConfigFile; tiers: TiersConfigFile } = {
  providers: {
    version: 1,
    providers: [
      provider('workbuddy', [], {
        driver: 'cli_subagent',
        quota_driver: 'local_ledger',
      }),
      provider(
        'ollama',
        [model('llama3', { price_per_1m_in: 0, price_per_1m_out: 0 })],
        { category: 'local', quota_driver: 'none', base_url: 'http://localhost:11434' },
      ),
      provider(
        'deepseek',
        [model('deepseek-chat', { price_per_1m_in: 0.27, price_per_1m_out: 1.1 })],
        { base_url: 'https://api.deepseek.com' },
      ),
      provider(
        'openrouter_free',
        [model('qwen-free', { is_free: true })],
        { base_url: 'https://openrouter.ai/api/v1' },
      ),
      provider(
        'google_gemini',
        [model('gemini-free', { is_free: true })],
        { base_url: 'https://generativelanguage.googleapis.com' },
      ),
      provider(
        'zhipu',
        [model('glm-4.5', { price_per_1m_in: 0.6, price_per_1m_out: 2.2 })],
        { base_url: 'https://open.bigmodel.cn/api/paas/v4' },
      ),
    ],
  },
  tiers: {
    version: 1,
    tiers: {
      free_first: {
        label: 'Free First',
        chain: [
          'deepseek:deepseek-chat',
          'openrouter_free:qwen-free',
          'google_gemini:gemini-free',
          'zhipu:glm-4.5',
          'ollama:llama3',
        ],
        fallback_on: ['429', '503', 'timeout', 'quota_exhausted'],
      },
      cheap_workhorse: {
        label: 'Cheap Workhorse',
        chain: ['deepseek:deepseek-chat', 'zhipu:glm-4.5', 'openrouter_free:qwen-free'],
        fallback_on: ['429', '503', 'timeout', 'quota_exhausted'],
      },
      workbuddy_cli: {
        label: 'WorkBuddy CLI',
        chain: ['workbuddy:active'],
        fallback_on: [],
      },
    },
  },
};

const ORDER_CUSTOM_MODELS: CustomModel[] = [
  customModel('ds-chat', { externalModelName: 'deepseek-chat', apiUrl: 'https://api.deepseek.com/chat/completions' }),
  customModel('models/deepseek-chat', { externalModelName: 'deepseek-chat' }),
  customModel('My DeepSeek', { externalModelName: 'deepseek-chat' }),
  customModel('ds-unlabeled-custom', {
    provider: '',
    apiUrl: 'https://api.deepseek.com/v1/chat/completions',
    externalModelName: 'deepseek-chat',
  }),
  customModel('free-chat', {
    provider: 'openrouter_free',
    apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
    externalModelName: 'qwen-free',
  }),
  customModel('gemini-free', {
    provider: 'google_gemini',
    apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    externalModelName: 'gemini-free',
  }),
  customModel('glm', {
    provider: 'zhipu',
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    externalModelName: 'glm-4.5',
  }),
  customModel('local-llama', {
    provider: 'ollama',
    apiUrl: 'http://localhost:11434/v1/chat/completions',
    externalModelName: 'llama3',
  }),
  customModel('wb-free', {
    provider: 'workbuddy',
    apiUrl: 'https://workbuddy.invalid/v1/chat/completions',
    externalModelName: 'wb-free',
  }),
];

const FREE_WB_MODELS: WorkbuddyRoutingModel[] = [
  { id: 'wb-free', multiplier: 0, badge: 'free_now', enabled: true },
];

function baseState(overrides: Partial<HubState> = {}): HubState {
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: {
      enabled: false,
      selectedModel: 'wb-free',
      allowAutoModelSwitch: true,
      autoSwitchScope: 'per_task',
      allowedAutoModels: ['wb-free'],
      maxTurns: 15,
      creditFuseLimit: 0,
      officialCredits: null,
      activeTaskSpentCredits: 0,
      expiringSoon: [],
      quotaSource: 'unconfigured',
      lastSyncAt: null,
    },
    providerSettings: { openrouter_free: { selectedModel: 'qwen-free' } },
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    subagentOverrides: {},
    disabledProviders: [],
    providerPriority: { enabled: false, order: [] },
    ...overrides,
  };
}

function runNative(input: {
  selector: string;
  state?: HubState;
  typeName?: string;
  customModels?: CustomModel[];
}) {
  return resolveNativeSubagentToCustomModel({
    state: input.state ?? baseState(),
    configs: ORDER_CONFIGS,
    customModels: input.customModels ?? ORDER_CUSTOM_MODELS,
    selector: input.selector,
    typeName: input.typeName,
    nowMs: Date.parse('2025-01-01T00:00:00.000Z'),
    workbuddyModels: FREE_WB_MODELS,
  });
}

describe('Round 1 fixes — disabled provider enforcement', () => {
  it('policyGuard skips disabled deepseek and blocks when every provider is disabled', () => {
    const deepseekOff = baseState({ disabledProviders: ['deepseek'] });
    const next = evaluatePolicy(deepseekOff, ORDER_CONFIGS, { tool: 'offload_fast_task' });
    expect(next.allowed).toBe(true);
    expect(next.providerId).toBe('workbuddy');

    const lockedTier = evaluatePolicy(
      baseState({ disabledProviders: ['deepseek'], routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' } }),
      ORDER_CONFIGS,
      { tool: 'offload_fast_task' },
    );
    expect(lockedTier.allowed).toBe(true);
    expect(lockedTier.providerId).toBe('openrouter_free');

    const allDisabled = baseState({
      disabledProviders: ['deepseek', 'openrouter_free', 'google_gemini', 'zhipu', 'ollama', 'workbuddy'],
    });
    expect(evaluatePolicy(allDisabled, ORDER_CONFIGS, { tool: 'offload_fast_task' }).allowed).toBe(false);
    expect(
      evaluatePolicy(
        { ...allDisabled, routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' } },
        ORDER_CONFIGS,
        { tool: 'offload_fast_task' },
      ).allowed,
    ).toBe(false);
    expect(
      evaluatePolicy(
        { ...allDisabled, subagentOverrides: { explore: { mode: 'free_then_cheap' } } },
        ORDER_CONFIGS,
        { tool: 'delegate_heavy_subagent', subagentKey: 'explore' },
      ).allowed,
    ).toBe(false);
  });

  it('policyGuard rejects disabled deepseek aliases, model paths, and overrides', () => {
    const off = baseState({
      disabledProviders: ['deepseek'],
      subagentOverrides: { research: { mode: 'fixed', target: 'models/deepseek-chat' } },
    });
    for (const engine of ['deepseek', 'ds', 'models/deepseek/deepseek-chat', 'deepseek:deepseek-chat']) {
      const decision = evaluatePolicy(off, ORDER_CONFIGS, { tool: 'offload_fast_task', engine });
      expect(decision.allowed, engine).toBe(false);
      expect(decision.reason, engine).toBe('Provider deepseek is disabled by user');
    }
    for (const selector of ['deepseek', 'ds', 'models/deepseek/deepseek-chat', 'deepseek:deepseek-chat']) {
      const verdict = evaluateNativeSubagentPolicy(off, selector);
      expect(verdict.allowed, selector).toBe(false);
      expect(verdict.reason, selector).toBe('Provider deepseek is disabled by user');
    }
    expect(evaluateNativeSubagentPolicy(off, 'research').allowed).toBe(false);
  });

  it('nativeSubagentRouter blocks disabled deepseek selectors, custom model names, and overrides', () => {
    const off = baseState({ disabledProviders: ['deepseek'] });
    for (const selector of [
      'deepseek',
      'ds',
      'models/deepseek/deepseek-chat',
      'models/deepseek-chat',
      'deepseek:deepseek-chat',
      'ds-chat',
      'My DeepSeek',
      'ds-unlabeled-custom',
    ]) {
      const result = runNative({ selector, state: off });
      expect(result, selector).toMatchObject({
        allowed: false,
        reason: 'Provider deepseek is disabled by user',
        source: 'policy_block',
      });
    }

    const fixedModel = runNative({
      selector: 'flash',
      typeName: 'research',
      state: baseState({
        disabledProviders: ['deepseek'],
        subagentOverrides: { research: { mode: 'fixed', target: 'ds-chat' } },
      }),
    });
    expect(fixedModel).toMatchObject({
      allowed: false,
      reason: 'Provider deepseek is disabled by user',
      source: 'policy_block',
    });

    const fixedPath = runNative({
      selector: 'flash',
      typeName: 'research',
      state: baseState({
        disabledProviders: ['deepseek'],
        subagentOverrides: { research: { mode: 'fixed', target: 'models/deepseek/deepseek-chat' } },
      }),
    });
    expect(fixedPath.allowed).toBe(false);

    const freeFallback = runNative({
      selector: 'flash',
      typeName: 'research',
      state: baseState({
        disabledProviders: ['deepseek'],
        subagentOverrides: { research: { mode: 'free_then_cheap' } },
      }),
    });
    expect(freeFallback).toEqual({
      allowed: true,
      modelName: 'free-chat',
      resolvedTarget: 'tier:free_then_cheap',
      source: 'hub_override',
    });

    const allDisabled = runNative({
      selector: 'flash',
      typeName: 'research',
      state: baseState({
        disabledProviders: ['deepseek', 'openrouter_free', 'google_gemini', 'zhipu', 'ollama', 'workbuddy'],
        subagentOverrides: { research: { mode: 'free_then_cheap' } },
      }),
    });
    expect(allDisabled.allowed).toBe(false);
    expect(allDisabled.source).toBe('policy_block');
  });

  it('HUD locks and target resolution never select disabled providers', () => {
    const deepseekOff = baseState({ disabledProviders: ['deepseek'] });
    expect(
      runNative({
        selector: 'inherit',
        state: { ...deepseekOff, routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek' } },
      }),
    ).toMatchObject({ allowed: false, reason: 'Provider deepseek is disabled by user', source: 'policy_block' });
    expect(
      runNative({
        selector: 'inherit',
        state: { ...deepseekOff, routing: { allowAgentPickEngine: false, lockedTarget: 'ds-chat' } },
      }),
    ).toMatchObject({ allowed: false, reason: 'Provider deepseek is disabled by user', source: 'policy_block' });

    expect(
      resolveTargetToCustomModel('ds-chat', {
        state: deepseekOff,
        configs: ORDER_CONFIGS,
        customModels: ORDER_CUSTOM_MODELS,
      }),
    ).toBeUndefined();
    expect(
      resolveTargetToCustomModel('models/deepseek/deepseek-chat', {
        state: deepseekOff,
        configs: ORDER_CONFIGS,
        customModels: ORDER_CUSTOM_MODELS,
      }),
    ).toBeUndefined();
    expect(
      resolveTargetToCustomModel('free_first', {
        state: deepseekOff,
        configs: ORDER_CONFIGS,
        customModels: ORDER_CUSTOM_MODELS,
      })?.name,
    ).toBe('free-chat');
    expect(
      resolveTargetToCustomModel('cheap_workhorse', {
        state: deepseekOff,
        configs: ORDER_CONFIGS,
        customModels: ORDER_CUSTOM_MODELS,
      })?.name,
    ).toBe('free-chat');
  });

  it('TaskManager refuses a disabled WorkBuddy CLI request before spawning', async () => {
    const state = baseState({ disabledProviders: ['workbuddy'] });
    const runCliTask = vi.fn();
    const manager = new TaskManager({
      store: { getState: () => state, getConfigs: () => ORDER_CONFIGS } as never,
      quota: {} as never,
      cliReady: true,
      runCliTask: runCliTask as never,
      now: () => Date.parse('2025-01-01T00:00:00.000Z'),
    });

    await expect(manager.runDelegate({ prompt: 'hello', workbuddy_model: 'wb-free' })).rejects.toMatchObject({
      code: 'NO_CANDIDATES',
      message: 'Provider workbuddy is disabled by user',
    });
    expect(runCliTask).not.toHaveBeenCalled();
  });
});

describe('Round 1 fixes — free_first ordering ignores paid provider priority', () => {
  it('rankFreeThenCheapCandidates keeps every free model ahead of paid deepseek', () => {
    const state = baseState({
      providerPriority: { enabled: true, order: ['workbuddy', 'ollama', 'deepseek', 'openrouter'] },
    });
    const ranked = rankFreeThenCheapCandidates({
      state,
      configs: ORDER_CONFIGS,
      visibleProviderIds: new Set(['workbuddy', 'ollama', 'deepseek', 'openrouter_free', 'google_gemini']),
      estimatedTokens: 1000,
      now: Date.parse('2025-01-01T00:00:00.000Z'),
      workbuddyModels: FREE_WB_MODELS,
    });
    expect(ranked.map((c) => c.provider.id)).toEqual([
      'workbuddy',
      'ollama',
      'openrouter_free',
      'google_gemini',
      'deepseek',
    ]);
    const deepseekIndex = ranked.findIndex((c) => c.provider.id === 'deepseek');
    expect(deepseekIndex).toBe(ranked.length - 1);
    expect(ranked.slice(0, deepseekIndex).every((c) => c.costTier === 'free')).toBe(true);
  });

  it('selectCandidates free_first partitions chain into free and paid before applying priority', () => {
    const state = baseState({
      providerPriority: { enabled: true, order: ['workbuddy', 'ollama', 'deepseek', 'openrouter'] },
    });
    const selected = selectCandidates({
      target: 'tier:free_first',
      state,
      configs: ORDER_CONFIGS,
      visibleProviderIds: new Set(['workbuddy', 'ollama', 'deepseek', 'openrouter_free', 'google_gemini']),
      estimatedTokens: 1000,
      now: Date.parse('2025-01-01T00:00:00.000Z'),
      workbuddyModels: FREE_WB_MODELS,
    });
    // free_first chain in ORDER_CONFIGS does not include workbuddy:free; assert free entries precede deepseek.
    expect(selected.map((c) => c.provider.id)).toEqual([
      'ollama',
      'openrouter_free',
      'google_gemini',
      'deepseek',
    ]);
  });

  it('selectCandidates free_first keeps free sentinel + openrouter_free/google_gemini ahead of deepseek', () => {
    const configs: { providers: ProvidersConfigFile; tiers: TiersConfigFile } = {
      providers: ORDER_CONFIGS.providers,
      tiers: {
        version: 1,
        tiers: {
          ...ORDER_CONFIGS.tiers.tiers,
          free_first: {
            label: 'Free First',
            chain: [
              'deepseek:deepseek-chat',
              'google_gemini:gemini-free',
              'openrouter_free:qwen-free',
              'ollama:llama3',
              'workbuddy:free',
            ],
            fallback_on: ['429'],
          },
        },
      },
    };
    const state = baseState({
      providerPriority: { enabled: true, order: ['workbuddy', 'ollama', 'deepseek', 'openrouter'] },
    });
    const selected = selectCandidates({
      target: 'tier:free_first',
      state,
      configs,
      visibleProviderIds: new Set(['workbuddy', 'ollama', 'deepseek', 'openrouter_free', 'google_gemini']),
      estimatedTokens: 1000,
      now: Date.parse('2025-01-01T00:00:00.000Z'),
      workbuddyModels: FREE_WB_MODELS,
    });
    expect(selected.map((c) => c.provider.id)).toEqual([
      'workbuddy',
      'ollama',
      'google_gemini',
      'openrouter_free',
      'deepseek',
    ]);
  });

  it('selectCandidates free_then_cheap keeps free providers ahead of high-priority deepseek', () => {
    const state = baseState({
      providerPriority: { enabled: true, order: ['deepseek', 'openrouter', 'ollama'] },
    });
    const selected = selectCandidates({
      target: 'tier:free_then_cheap',
      state,
      configs: ORDER_CONFIGS,
      visibleProviderIds: new Set(['ollama', 'deepseek', 'openrouter_free', 'google_gemini', 'zhipu']),
      estimatedTokens: 1000,
      now: Date.parse('2025-01-01T00:00:00.000Z'),
    });
    const ids = selected.map((c) => c.provider.id);
    const deepseekIndex = ids.indexOf('deepseek');
    expect(deepseekIndex).toBeGreaterThan(ids.indexOf('openrouter_free'));
    expect(deepseekIndex).toBeGreaterThan(ids.indexOf('google_gemini'));
    expect(deepseekIndex).toBeGreaterThan(ids.indexOf('ollama'));
  });

  it('applyFreeFirstProviderPriority preserves relative order when pricing is unknown and maps workbuddy_cli', () => {
    const state = baseState({
      providerPriority: { enabled: false, order: [] },
    });
    expect(
      applyFreeFirstProviderPriority(
        ['unknown_b:model', 'deepseek:deepseek-chat', 'unknown_a:model', 'openrouter_free:qwen-free'],
        state,
        ORDER_CONFIGS,
        state.providerPriority,
        FREE_WB_MODELS,
      ),
    ).toEqual(['openrouter_free:qwen-free', 'unknown_b:model', 'deepseek:deepseek-chat', 'unknown_a:model']);

    const priorityState = baseState({ providerPriority: { enabled: true, order: ['workbuddy', 'deepseek'] } });
    const mapped = applyFreeFirstProviderPriority(
      ['deepseek:deepseek-chat', 'workbuddy_cli'],
      priorityState,
      ORDER_CONFIGS,
      priorityState.providerPriority,
      [{ id: 'wb-paid', multiplier: 0.15, badge: null, enabled: true }],
    );
    expect(mapped).toEqual(['workbuddy_cli', 'deepseek:deepseek-chat']);
  });
});
