import { describe, expect, it } from 'vitest';
import {
  canonicalProviderId,
  computeContextBudget,
  diagnoseProviderPriority,
  getProviderPriorityEffectiveStatus,
  getWorkbuddySourceOrder,
  rankCandidates,
} from '../hub/routingPlan';
import type {
  EligibleNode,
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  RoutingConfigs,
  WorkbuddySourceState,
} from '../hub/types';

const CN = 'workbuddy-cn';
const INTL = 'workbuddy-intl';

function model(overrides: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id: 'model-a', context_window: 128000, ...overrides };
}

function provider(
  id: string,
  driver: ProviderConfig['driver'] = 'api_agent',
  overrides: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id,
    driver,
    quota_driver: driver === 'cli_subagent' ? 'local_ledger' : 'balance_api',
    models: [model()],
    ...overrides,
  };
}

function workbuddySourceState(): WorkbuddySourceState {
  return {
    enabled: true,
    selectedModel: 'model-a',
    allowAutoModelSwitch: false,
    autoSwitchScope: 'per_task',
    allowedAutoModels: [],
    maxTurns: 1,
    creditFuseLimit: 0,
    officialCredits: null,
    activeTaskSpentCredits: 0,
    expiringSoon: [],
    quotaSource: 'local_ledger',
    lastSyncAt: null,
  };
}

type RoutingWithPaidFamily = HubState['routing'] & {
  paidFamilyOrder?: 'workbuddy_first' | 'api_first';
};
type StateOverrides = Omit<Partial<HubState>, 'routing'> & {
  routing?: RoutingWithPaidFamily;
};

function makeState(overrides: StateOverrides = {}): HubState {
  return {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'off', balanceCny: null },
    workbuddy: workbuddySourceState(),
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    ...overrides,
  };
}

function node(nodeKey: string, overrides: Partial<EligibleNode> = {}): EligibleNode {
  const providerConfig = overrides.provider ?? provider(overrides.canonicalProviderId ?? 'provider-a');
  const canonical = overrides.canonicalProviderId ?? canonicalProviderId(providerConfig.id);
  return {
    nodeKey,
    provider: providerConfig,
    model: overrides.model ?? model(),
    canonicalProviderId: canonical,
    bucket: overrides.bucket ?? 1,
    costFamily: overrides.costFamily ?? (canonical.startsWith('workbuddy') ? 'workbuddy' : 'api'),
    nativeCost: overrides.nativeCost ?? 0,
    chainIndex: overrides.chainIndex ?? 0,
    ...overrides,
  };
}

const configs: RoutingConfigs = {
  providers: {
    version: 1,
    providers: [
      provider('workbuddy-cn', 'cli_subagent', { workbuddySource: 'cn' }),
      provider('workbuddy-intl', 'cli_subagent', { workbuddySource: 'intl' }),
      provider('openrouter'),
      provider('openrouter_free'),
    ],
  },
  tiers: { version: 1, tiers: {} },
};

const keys = (nodes: Array<{ nodeKey: string }>): string[] => nodes.map((n) => n.nodeKey);

describe('canonicalProviderId', () => {
  it('normalizes WorkBuddy aliases and strips suffixes only from WorkBuddy aliases', () => {
    expect(canonicalProviderId('workbuddy')).toBe(CN);
    expect(canonicalProviderId('workbuddy_cli')).toBe(CN);
    expect(canonicalProviderId('workbuddy-cn')).toBe(CN);
    expect(canonicalProviderId('wb-cn')).toBe(CN);
    expect(canonicalProviderId('cn')).toBe(CN);
    expect(canonicalProviderId('workbuddy-intl')).toBe(INTL);
    expect(canonicalProviderId('wb-intl')).toBe(INTL);
    expect(canonicalProviderId('intl')).toBe(INTL);
    expect(canonicalProviderId('workbuddy_cli:free')).toBe(CN);
    expect(canonicalProviderId('wb-intl:lowcost')).toBe(INTL);
    expect(canonicalProviderId('workbuddy-cn:active/model-x')).toBe(CN);
    expect(canonicalProviderId('workbuddy-intl:model-x')).toBe(INTL);
    expect(canonicalProviderId('')).toBe('');
  });

  it('keeps non-WorkBuddy ids exact, case-sensitive, and openrouter_free independent', () => {
    expect(canonicalProviderId('openrouter')).toBe('openrouter');
    expect(canonicalProviderId('openrouter_free')).toBe('openrouter_free');
    expect(canonicalProviderId('openrouter_free')).not.toBe(canonicalProviderId('openrouter'));
    expect(canonicalProviderId('openrouter_free:free')).toBe('openrouter_free:free');
    expect(canonicalProviderId('OpenRouter')).toBe('OpenRouter');
    expect(canonicalProviderId('WB-CN')).toBe('WB-CN');
  });
});

describe('getWorkbuddySourceOrder', () => {
  it('falls back to CN -> INTL when priority is absent, disabled, or empty', () => {
    expect(getWorkbuddySourceOrder(makeState())).toEqual([CN, INTL]);
    expect(
      getWorkbuddySourceOrder(
        makeState({ providerPriority: { enabled: false, order: [INTL, CN] } }),
      ),
    ).toEqual([CN, INTL]);
    expect(
      getWorkbuddySourceOrder(makeState({ providerPriority: { enabled: true, order: [] } })),
    ).toEqual([CN, INTL]);
  });

  it('sorts both listed sources by first canonical index, including aliases', () => {
    expect(
      getWorkbuddySourceOrder(
        makeState({ providerPriority: { enabled: true, order: [INTL, CN] } }),
      ),
    ).toEqual([INTL, CN]);
    expect(
      getWorkbuddySourceOrder(
        makeState({ providerPriority: { enabled: true, order: ['intl', 'wb-cn'] } }),
      ),
    ).toEqual([INTL, CN]);
    expect(
      getWorkbuddySourceOrder(
        makeState({ providerPriority: { enabled: true, order: ['workbuddy_cli:free', 'wb-intl'] } }),
      ),
    ).toEqual([CN, INTL]);
  });

  it('puts the single listed source first and defaults the unlisted one', () => {
    expect(
      getWorkbuddySourceOrder(
        makeState({ providerPriority: { enabled: true, order: ['openrouter', 'wb-intl'] } }),
      ),
    ).toEqual([INTL, CN]);
    expect(
      getWorkbuddySourceOrder(
        makeState({ providerPriority: { enabled: true, order: ['workbuddy-cn', 'openrouter'] } }),
      ),
    ).toEqual([CN, INTL]);
  });
});

describe('computeContextBudget', () => {
  it('applies 128k API/CLI budgets at default pct and pct 0.8', () => {
    expect(computeContextBudget(model({ context_window: 128000 }), 'api_agent')).toBe(123904);
    expect(computeContextBudget(model({ context_window: 128000 }), 'api_agent', 0.8)).toBe(98304);
    expect(computeContextBudget(model({ context_window: 128000 }), 'cli_subagent')).toBe(116000);
    expect(computeContextBudget(model({ context_window: 128000 }), 'cli_subagent', 0.8)).toBe(90400);
  });

  it('clamps reserved output to 25% of small windows', () => {
    expect(computeContextBudget(model({ context_window: 8000 }), 'api_agent')).toBe(6000);
    expect(computeContextBudget(model({ context_window: 8000 }), 'api_agent', 0.8)).toBe(4400);
    expect(computeContextBudget(model({ context_window: 8000 }), 'cli_subagent')).toBe(6000);
    expect(computeContextBudget(model({ context_window: 8000 }), 'cli_subagent', 0.8)).toBe(4400);
  });

  it('returns zero for zero/negative windows and zero pct', () => {
    expect(computeContextBudget(model({ context_window: 0 }), 'api_agent')).toBe(0);
    expect(computeContextBudget(model({ context_window: 0 }), 'cli_subagent', 0.8)).toBe(0);
    expect(computeContextBudget(model({ context_window: -100 }), 'api_agent')).toBe(0);
    expect(computeContextBudget(model({ context_window: 128000 }), 'api_agent', 0)).toBe(0);
  });
});

describe('diagnoseProviderPriority', () => {
  it('reports stale, disabled, and active raw order entries after canonical matching', () => {
    const result = diagnoseProviderPriority(
      {
        enabled: true,
        order: ['workbuddy_cli', 'openrouter', 'ghost', 'openrouter_free', 'wb-intl'],
      },
      ['workbuddy-cn', 'openrouter', 'openrouter_free'],
      ['openrouter', 'workbuddy-intl'],
    );

    expect(result).toEqual({
      staleOrderIds: ['ghost', 'wb-intl'],
      disabledOrderIds: ['openrouter'],
      activeOrderIds: ['workbuddy_cli', 'openrouter_free'],
      matchingCount: 3,
    });
  });

  it('matches WorkBuddy alias entries against canonical configured ids', () => {
    const result = diagnoseProviderPriority(
      { enabled: true, order: ['wb-intl', 'workbuddy_cli'] },
      ['workbuddy-intl', 'workbuddy-cn'],
    );

    expect(result).toEqual({
      staleOrderIds: [],
      disabledOrderIds: [],
      activeOrderIds: ['wb-intl', 'workbuddy_cli'],
      matchingCount: 2,
    });
  });
});

describe('getProviderPriorityEffectiveStatus', () => {
  it('reports disabled when priority is off', () => {
    const state = makeState({
      providerPriority: { enabled: false, order: ['workbuddy_cli', 'openrouter', 'ghost'] },
      disabledProviders: ['openrouter'],
    });

    expect(getProviderPriorityEffectiveStatus(state, configs)).toEqual({
      active: false,
      state: 'disabled',
      orderIds: ['workbuddy_cli', 'openrouter', 'ghost'],
      effectiveOrderIds: ['workbuddy-cn'],
      staleOrderIds: ['ghost'],
      disabledOrderIds: ['openrouter'],
      label: 'Disabled',
    });
  });

  it('reports inactive_single_target_locked for a global single-target lock', () => {
    const state = makeState({
      providerPriority: { enabled: true, order: ['workbuddy_cli', 'openrouter'] },
      routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' },
    });

    expect(getProviderPriorityEffectiveStatus(state, configs)).toEqual({
      active: false,
      state: 'inactive_single_target_locked',
      lockedTarget: 'workbuddy-intl',
      orderIds: ['workbuddy_cli', 'openrouter'],
      effectiveOrderIds: ['workbuddy-cn', 'openrouter'],
      staleOrderIds: [],
      disabledOrderIds: [],
      label: 'Inactive (Single Target Locked)',
    });
  });

  it('treats broad strategy locks such as workbuddy_cli/cheap_workhorse as active', () => {
    const state = makeState({
      providerPriority: { enabled: true, order: ['openrouter'] },
      routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' },
    });

    const status = getProviderPriorityEffectiveStatus(state, configs);
    expect(status.active).toBe(true);
    expect(status.state).toBe('active');
    expect(status.label).toBe('Active');
    expect(status.lockedTarget).toBeUndefined();
  });

  it('reports inactive_no_matching_providers when every order entry is stale or disabled', () => {
    const state = makeState({
      providerPriority: { enabled: true, order: ['ghost', 'workbuddy_cli', 'openrouter'] },
      disabledProviders: ['workbuddy-cn', 'openrouter'],
    });

    expect(getProviderPriorityEffectiveStatus(state, configs)).toEqual({
      active: false,
      state: 'inactive_no_matching_providers',
      orderIds: ['ghost', 'workbuddy_cli', 'openrouter'],
      effectiveOrderIds: [],
      staleOrderIds: ['ghost'],
      disabledOrderIds: ['workbuddy_cli', 'openrouter'],
      label: 'Inactive (No matching providers)',
    });
  });

  it('reports active and dedupes canonical effectiveOrderIds while preserving raw orderIds', () => {
    const state = makeState({
      providerPriority: {
        enabled: true,
        order: ['workbuddy_cli', 'wb-cn', 'openrouter', 'openrouter_free', 'ghost'],
      },
      disabledProviders: ['openrouter_free'],
    });

    expect(getProviderPriorityEffectiveStatus(state, configs)).toEqual({
      active: true,
      state: 'active',
      orderIds: ['workbuddy_cli', 'wb-cn', 'openrouter', 'openrouter_free', 'ghost'],
      effectiveOrderIds: ['workbuddy-cn', 'openrouter'],
      staleOrderIds: ['ghost'],
      disabledOrderIds: ['openrouter_free'],
      label: 'Active',
    });
  });
});

describe('rankCandidates', () => {
  it('free_first orders buckets, family rank for paid, and honors priority on/off', () => {
    const nodes = [
      node('free', {
        provider: provider('openrouter_free'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 5,
      }),
      node('cheap', {
        provider: provider('openrouter'),
        bucket: 1,
        nativeCost: 1,
        chainIndex: 1,
      }),
      node('paid-wb', {
        provider: provider('workbuddy-cn', 'cli_subagent'),
        bucket: 2,
        costFamily: 'workbuddy',
        nativeCost: 10,
        chainIndex: 9,
      }),
      node('paid-api', {
        provider: provider('openrouter'),
        bucket: 2,
        costFamily: 'api',
        nativeCost: 1,
        chainIndex: 0,
      }),
    ];

    const off = makeState({
      providerPriority: { enabled: false, order: ['openrouter', 'workbuddy-cn', 'openrouter_free'] },
    });
    expect(keys(rankCandidates(nodes, 'free_first', off))).toEqual([
      'free',
      'cheap',
      'paid-wb',
      'paid-api',
    ]);

    const on = makeState({
      providerPriority: { enabled: true, order: ['openrouter', 'workbuddy-cn', 'openrouter_free'] },
    });
    expect(keys(rankCandidates(nodes, 'free_first', on))).toEqual([
      'free',
      'cheap',
      'paid-api',
      'paid-wb',
    ]);
  });

  it('free_then_cheap breaks ties by cost, priority, chainIndex, then nodeKey', () => {
    const state = makeState({
      providerPriority: { enabled: true, order: ['provider-a', 'provider-b'] },
    });
    const nodes = [
      node('free-b', {
        provider: provider('provider-b'),
        bucket: 0,
        nativeCost: 99,
        chainIndex: 8,
      }),
      node('free-a', {
        provider: provider('provider-a'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 7,
      }),
      node('cheap-costly', {
        provider: provider('provider-a'),
        bucket: 1,
        nativeCost: 5,
        chainIndex: 1,
      }),
      node('cheap-cheap', {
        provider: provider('provider-b'),
        bucket: 1,
        nativeCost: 1,
        chainIndex: 9,
      }),
      node('tie-a', {
        provider: provider('provider-a'),
        bucket: 1,
        nativeCost: 2,
        chainIndex: 5,
      }),
      node('tie-b', {
        provider: provider('provider-b'),
        bucket: 1,
        nativeCost: 2,
        chainIndex: 1,
      }),
    ];

    expect(keys(rankCandidates(nodes, 'free_then_cheap', state))).toEqual([
      'free-a',
      'free-b',
      'cheap-cheap',
      'tie-a',
      'tie-b',
      'cheap-costly',
    ]);

    const sameRankNodes = [
      node('n-b', { provider: provider('provider-a'), bucket: 1, nativeCost: 2, chainIndex: 1 }),
      node('n-a', { provider: provider('provider-a'), bucket: 1, nativeCost: 2, chainIndex: 1 }),
      node('n-chain-first', {
        provider: provider('provider-a'),
        bucket: 1,
        nativeCost: 2,
        chainIndex: 0,
      }),
    ];
    expect(keys(rankCandidates(sameRankNodes, 'free_then_cheap', makeState()))).toEqual([
      'n-chain-first',
      'n-a',
      'n-b',
    ]);
  });

  it('free_then_cheap applies costFamilyRank only to bucket 2 and honors paidFamilyOrder', () => {
    const nodes = [
      node('cheap-wb', {
        provider: provider('workbuddy-cn', 'cli_subagent'),
        bucket: 1,
        costFamily: 'workbuddy',
        nativeCost: 1,
        chainIndex: 3,
      }),
      node('cheap-api', {
        provider: provider('openrouter'),
        bucket: 1,
        costFamily: 'api',
        nativeCost: 50,
        chainIndex: 0,
      }),
      node('paid-wb', {
        provider: provider('workbuddy-cn', 'cli_subagent'),
        bucket: 2,
        costFamily: 'workbuddy',
        nativeCost: 100,
        chainIndex: 9,
      }),
      node('paid-api', {
        provider: provider('openrouter'),
        bucket: 2,
        costFamily: 'api',
        nativeCost: 500,
        chainIndex: 0,
      }),
    ];

    const workbuddyFirst = makeState({ routing: { allowAgentPickEngine: true, lockedTarget: 'auto' } });
    expect(keys(rankCandidates(nodes, 'free_then_cheap', workbuddyFirst))).toEqual([
      'cheap-wb',
      'cheap-api',
      'paid-wb',
      'paid-api',
    ]);

    const apiFirst = makeState({
      routing: {
        allowAgentPickEngine: true,
        lockedTarget: 'auto',
        paidFamilyOrder: 'api_first',
      },
    });
    expect(keys(rankCandidates(nodes, 'free_then_cheap', apiFirst))).toEqual([
      'cheap-wb',
      'cheap-api',
      'paid-api',
      'paid-wb',
    ]);
  });

  it('cheap_workhorse family prefers expiring bucket-1 nodes by default and exposes preferExpiring', () => {
    const nodes = [
      node('expiring', {
        provider: provider('provider-a'),
        bucket: 1,
        nativeCost: 5,
        chainIndex: 5,
      }),
      node('free', {
        provider: provider('provider-a'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 0,
      }),
      node('paid', {
        provider: provider('provider-a'),
        bucket: 2,
        costFamily: 'api',
        nativeCost: 10,
        chainIndex: 9,
      }),
    ];
    const state = makeState();

    for (const strategy of ['cheap_workhorse', 'custom_tier', 'workbuddy_or_workhorse'] as const) {
      const ranked = rankCandidates(nodes, strategy, state);
      expect(keys(ranked)).toEqual(['expiring', 'free', 'paid']);
      expect(ranked[0]).toMatchObject({
        costTier: 'cheap',
        blendedCost: 5,
        expiringSoon: true,
      });
      expect(ranked[1]).toMatchObject({
        costTier: 'free',
        blendedCost: 0,
        expiringSoon: false,
      });
    }

    expect(
      keys(rankCandidates(nodes, 'cheap_workhorse', state, { preferExpiring: false })),
    ).toEqual(['free', 'expiring', 'paid']);
  });

  it('single_target sorts by chainIndex then nodeKey after pinOrder', () => {
    const state = makeState({
      providerPriority: { enabled: true, order: ['provider-a'] },
    });
    const nodes = [
      node('primary', {
        provider: provider('provider-b'),
        bucket: 2,
        chainIndex: 99,
        pinOrder: 0,
      }),
      node('c', { provider: provider('provider-a'), bucket: 1, chainIndex: 0 }),
      node('b', { provider: provider('provider-a'), bucket: 0, chainIndex: 1 }),
      node('a', { provider: provider('provider-a'), bucket: 2, chainIndex: 1 }),
    ];

    expect(keys(rankCandidates(nodes, 'single_target', state))).toEqual([
      'primary',
      'c',
      'a',
      'b',
    ]);
  });

  it('places primary/secondary pins before the cheap pool, where undefined and pinOrder 2 are equal', () => {
    const nodes = [
      node('primary', {
        provider: provider('workbuddy-cn', 'cli_subagent'),
        bucket: 2,
        costFamily: 'workbuddy',
        nativeCost: 100,
        chainIndex: 99,
        pinOrder: 0,
      }),
      node('secondary', {
        provider: provider('workbuddy-cn', 'cli_subagent'),
        bucket: 2,
        costFamily: 'workbuddy',
        nativeCost: 100,
        chainIndex: 98,
        pinOrder: 1,
      }),
      node('cheap-late', {
        provider: provider('openrouter_free'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 5,
      }),
      node('cheap-early', {
        provider: provider('openrouter_free'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 1,
      }),
      node('cheap-explicit-pool', {
        provider: provider('openrouter_free'),
        bucket: 0,
        nativeCost: 0,
        chainIndex: 3,
        pinOrder: 2,
      }),
    ];

    expect(keys(rankCandidates(nodes, 'free_first', makeState()))).toEqual([
      'primary',
      'secondary',
      'cheap-early',
      'cheap-explicit-pool',
      'cheap-late',
    ]);
  });

  it('dedupes duplicate providerPriority entries by first occurrence when ranking', () => {
    const state = makeState({
      providerPriority: { enabled: true, order: ['provider-b', 'provider-a', 'provider-b'] },
    });
    const nodes = [
      node('node-a', {
        provider: provider('provider-a'),
        bucket: 1,
        nativeCost: 1,
        chainIndex: 0,
      }),
      node('node-b', {
        provider: provider('provider-b'),
        bucket: 1,
        nativeCost: 1,
        chainIndex: 5,
      }),
    ];

    expect(keys(rankCandidates(nodes, 'free_then_cheap', state))).toEqual(['node-b', 'node-a']);
  });
});
