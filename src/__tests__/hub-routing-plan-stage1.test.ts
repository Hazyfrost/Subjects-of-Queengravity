import { describe, expect, it } from 'vitest';
import { resolveRoutingPlan } from '../hub/routingPlan';
import type { HubState } from '../hub/types';

type Loose = Record<string, any>;

const configs = {
  providers: {
    version: 1,
    providers: [
      {
        id: 'workbuddy-cn',
        label: 'WorkBuddy CN',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        cli_command: 'workbuddy',
        workbuddySource: 'cn',
        models: [
          { id: 'workbuddy-default', context_window: 200000 },
          { id: 'Fast', context_window: 128000 },
        ],
      },
      {
        id: 'workbuddy-intl',
        label: 'WorkBuddy Intl',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        cli_command: 'workbuddy',
        workbuddySource: 'intl',
        models: [
          { id: 'workbuddy-default', context_window: 200000 },
          { id: 'Fast', context_window: 128000 },
        ],
      },
      {
        id: 'deepseek',
        label: 'DeepSeek',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        api_format: 'openai',
        base_url: 'https://api.deepseek.com/v1',
        models: [
          { id: 'deepseek-chat', context_window: 128000 },
          { id: 'deepseek-reasoner', context_window: 128000 },
        ],
      },
    ],
  },
  tiers: {
    version: 1,
    tiers: {
      free_first: {
        label: 'Free First',
        chain: ['workbuddy-cn:free', 'workbuddy-intl:free', 'deepseek'],
        fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
      },
      cheap_workhorse: {
        label: 'Workhorse',
        chain: ['workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'deepseek'],
        fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
      },
    },
  },
} as any;

function makeState(routing: Partial<HubState['routing']> = {}, extra: Loose = {}): HubState {
  return {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto', ...routing },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: {} as any,
    workbuddySources: {} as any,
    workbuddyActiveSource: 'workbuddy-cn',
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    ...extra,
  } as HubState;
}

function makeRequest(overrides: Loose = {}) {
  return {
    channel: 'hub_mcp' as const,
    tool: 'offload_fast_task',
    estimatedTokens: 100,
    workbuddyModels: {
      'workbuddy-cn': [{ id: 'workbuddy-default', multiplier: 0, enabled: true }],
    },
    ...overrides,
  } as any;
}

describe('resolveRoutingPlan Stage 1 scope resolution', () => {
  it('global_lock ignores engine, tier, and workbuddyModel args and reports them', () => {
    const state = makeState(
      { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' },
      {
        subagentOverrides: {
          offload_fast_task: { mode: 'lock', target: 'workbuddy-cn' },
        },
      },
    );

    const result = resolveRoutingPlan(
      makeRequest({ engine: 'deepseek', tier: 'free_first', workbuddyModel: 'glm-4.5' }),
      state,
      configs,
    );

    expect(result.scope).toMatchObject({
      source: 'global_lock',
      strategy: 'cheap_workhorse',
      target: 'cheap_workhorse',
      tierId: 'cheap_workhorse',
      isExplicitLock: true,
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    });
    expect(result.scope.ignoredArgs).toEqual(
      expect.arrayContaining(['engine', 'tier', 'workbuddyModel']),
    );
  });

  it('subagent lock mode fixed preserves thinkingLevel and emits the legacy fixed reason', () => {
    const state = makeState(
      {},
      {
        subagentOverrides: {
          offload_fast_task: {
            mode: 'fixed',
            target: 'workbuddy-cn',
            thinkingLevel: 'high',
          },
        },
      },
    );

    const result = resolveRoutingPlan(
      makeRequest({ engine: 'deepseek', tier: 'free_first' }),
      state,
      configs,
    );

    expect(result.scope).toMatchObject({
      source: 'subagent_lock',
      strategy: 'single_target',
      target: 'workbuddy-cn',
      isExplicitLock: true,
      isExplicitSingleTarget: true,
      isCliSingleLock: true,
      thinkingLevel: 'high',
    });
    expect(result.scope.ignoredArgs).toEqual(expect.arrayContaining(['engine', 'tier']));
    expect(result.decisionMeta.reason).toBe('subagent_override:fixed');
  });

  it('subagent lock mode lock emits the legacy lock reason', () => {
    const state = makeState(
      {},
      {
        subagentOverrides: {
          offload_fast_task: { mode: 'lock', target: 'workbuddy-cn' },
        },
      },
    );

    const result = resolveRoutingPlan(makeRequest(), state, configs);

    expect(result.scope).toMatchObject({
      source: 'subagent_lock',
      strategy: 'single_target',
      target: 'workbuddy-cn',
      isExplicitLock: true,
      isExplicitSingleTarget: true,
      isCliSingleLock: true,
    });
    expect(result.decisionMeta.reason).toBe('subagent_override:lock');
  });

  it('explicit workbuddy_cli resolves to the broad cheap_workhorse tier', () => {
    const result = resolveRoutingPlan(
      makeRequest({ engine: 'workbuddy_cli' }),
      makeState(),
      configs,
    );

    expect(result.scope).toMatchObject({
      source: 'agent_explicit',
      strategy: 'cheap_workhorse',
      target: 'cheap_workhorse',
      tierId: 'cheap_workhorse',
      isExplicitLock: false,
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    });
  });

  it('explicit workbuddy-cn resolves to a single-target CLI lock', () => {
    const result = resolveRoutingPlan(
      makeRequest({ engine: 'workbuddy-cn' }),
      makeState(),
      configs,
    );

    expect(result.scope).toMatchObject({
      source: 'agent_explicit',
      strategy: 'single_target',
      target: 'workbuddy-cn',
      isExplicitLock: false,
      isExplicitSingleTarget: true,
      isCliSingleLock: true,
    });
  });

  it('workbuddyModel-only resolves to workbuddy_or_workhorse with the requested model', () => {
    const result = resolveRoutingPlan(
      makeRequest({ workbuddyModel: 'glm-4.5' }),
      makeState(),
      configs,
    );

    expect(result.scope).toMatchObject({
      source: 'agent_explicit',
      strategy: 'workbuddy_or_workhorse',
      target: 'workbuddy',
      tierId: 'cheap_workhorse',
      requestedWorkbuddyModel: 'glm-4.5',
      isExplicitLock: false,
      isExplicitSingleTarget: true,
      isCliSingleLock: false,
    });
  });
});

const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const FUTURE = '2099-01-01T00:00:00.000Z';
const lowcostModels = {
  'workbuddy-cn': [{ id: 'workbuddy-default', multiplier: 0.2, enabled: true }],
  'workbuddy-intl': [{ id: 'workbuddy-default', multiplier: 0.2, enabled: true }],
};
const exhaustedFreeModels = {
  'workbuddy-cn': [
    {
      id: 'workbuddy-default',
      multiplier: 0,
      enabled: true,
      exhaustedToday: true,
      resetAt: FUTURE,
    },
  ],
  'workbuddy-intl': [
    {
      id: 'workbuddy-default',
      multiplier: 0,
      enabled: true,
      exhaustedToday: true,
      resetAt: FUTURE,
    },
  ],
};

describe('resolveRoutingPlan Stage 2 hard eligibility gate', () => {
  it('rejects an explicit disabled target with POLICY_DISABLED', () => {
    const state = makeState({}, { disabledProviders: ['workbuddy-cn'] });
    const result = resolveRoutingPlan(makeRequest({ engine: 'workbuddy-cn' }), state, configs);

    expect(result.allowed).toBe(false);
    expect(result.decisionMeta).toMatchObject({
      allowed: false,
      rejectedCode: 'POLICY_DISABLED',
      reason: 'Provider workbuddy-cn is disabled by user',
      displayBadge: '⛔ workbuddy-cn (disabled)',
      providerId: 'workbuddy-cn',
    });
  });

  it('skips a disabled provider with provider_disabled when not explicitly targeted', () => {
    const state = makeState({}, { disabledProviders: ['deepseek'] });
    const result = resolveRoutingPlan(
      makeRequest({ workbuddyModels: lowcostModels }),
      state,
      configs,
    );

    expect(result.allowed).toBe(true);
    expect(result.decisionMeta.providerId).not.toBe('deepseek');
    expect(
      result.decisionMeta.skipped.some(
        (entry: Loose) =>
          entry.nodeKey.startsWith('deepseek:') && entry.reason === 'provider_disabled',
      ),
    ).toBe(true);
  });

  it('rejects with CLI_NOT_CONFIGURED when cliReady is false for an explicit CLI target', () => {
    const result = resolveRoutingPlan(
      makeRequest({ engine: 'workbuddy-cn', cliReady: false }),
      makeState(),
      configs,
    );

    expect(result.allowed).toBe(false);
    expect(result.decisionMeta.rejectedCode).toBe('CLI_NOT_CONFIGURED');
    expect(result.decisionMeta.reason).toContain('CLI_NOT_CONFIGURED');
    expect(
      result.decisionMeta.skipped.some((entry: Loose) => entry.reason === 'cli_not_configured'),
    ).toBe(true);
  });

  it('skips CLI providers with cli_not_configured when cliReady is false and falls back to API', () => {
    const result = resolveRoutingPlan(
      makeRequest({ engine: 'workbuddy_cli', cliReady: false, workbuddyModels: lowcostModels }),
      makeState(),
      configs,
    );

    expect(result.allowed).toBe(true);
    expect(result.decisionMeta.providerId).toBe('deepseek');
    expect(
      result.decisionMeta.skipped.some((entry: Loose) => entry.reason === 'cli_not_configured'),
    ).toBe(true);
  });

  it('rejects a native channel CLI lock with NO_CANDIDATES', () => {
    const result = resolveRoutingPlan(
      makeRequest({ channel: 'native_subagent', engine: 'workbuddy-cn' }),
      makeState(),
      configs,
    );

    expect(result.allowed).toBe(false);
    expect(result.decisionMeta).toMatchObject({
      rejectedCode: 'NO_CANDIDATES',
      reason:
        'Routing locked to CLI source (workbuddy-cn); use delegate_heavy_subagent instead.',
      target: 'workbuddy-cn',
    });
  });

  it('filters CLI providers with cli_channel_isolated on the native channel', () => {
    const result = resolveRoutingPlan(
      makeRequest({
        channel: 'native_subagent',
        engine: 'workbuddy_cli',
        workbuddyModels: lowcostModels,
      }),
      makeState(),
      configs,
    );

    expect(result.allowed).toBe(true);
    expect(result.decisionMeta.providerId).toBe('deepseek');
    expect(
      result.decisionMeta.skipped.some((entry: Loose) => entry.reason === 'cli_channel_isolated'),
    ).toBe(true);
  });

  it('keeps an explicit target with free_quota_exhausted_override warning', () => {
    const result = resolveRoutingPlan(
      makeRequest({ engine: 'workbuddy-cn', now: NOW, workbuddyModels: exhaustedFreeModels }),
      makeState(),
      configs,
    );

    expect(result.allowed).toBe(true);
    expect(result.decisionMeta.warning).toBe('free_quota_exhausted_override');
  });

  it('skips exhausted free-quota models with free_quota_exhausted when not explicitly targeted', () => {
    const result = resolveRoutingPlan(
      makeRequest({ tier: 'free_first', now: NOW, workbuddyModels: exhaustedFreeModels }),
      makeState(),
      configs,
    );

    expect(result.allowed).toBe(true);
    expect(result.decisionMeta.providerId).toBe('deepseek');
    expect(
      result.decisionMeta.skipped.some((entry: Loose) => entry.reason === 'free_quota_exhausted'),
    ).toBe(true);
    expect(result.decisionMeta.warning).toBeUndefined();
  });

  it('honors a provider wildcard cooldown key ${providerId}:*', () => {
    const state = makeState({}, { cooldowns: { 'deepseek:*': { until: FUTURE } } });
    const result = resolveRoutingPlan(
      makeRequest({ engine: 'deepseek', now: NOW }),
      state,
      configs,
    );

    expect(result.allowed).toBe(false);
    expect(result.decisionMeta.rejectedCode).toBe('NO_CANDIDATES');
    expect(result.decisionMeta.skipped.some((entry: Loose) => entry.reason === 'cooldown')).toBe(
      true,
    );
  });

  it('rejects with CONTEXT_TOO_LARGE when every candidate exceeds its context budget', () => {
    const result = resolveRoutingPlan(
      makeRequest({ engine: 'deepseek', estimatedTokens: 200000 }),
      makeState(),
      configs,
    );

    expect(result.allowed).toBe(false);
    expect(result.decisionMeta).toMatchObject({
      rejectedCode: 'CONTEXT_TOO_LARGE',
      reason: 'Request exceeds the context window of all available candidates',
    });
    expect(result.decisionMeta.skipped.length).toBeGreaterThan(0);
    expect(
      result.decisionMeta.skipped.every(
        (entry: Loose) => entry.reason === 'context_window_too_small',
      ),
    ).toBe(true);
  });
});
