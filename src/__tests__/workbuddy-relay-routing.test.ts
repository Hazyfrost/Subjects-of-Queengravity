/**
 * Contract v1 §A/B/D routing slice tests — source-aware WorkBuddy CN/INTL relay.
 *
 * Covers CN→INTL free→lowcost/paid relay, expiring-credit priority (<=48h),
 * disabled/logged-out/exhausted/cooldown skipping, free-before-paid invariant,
 * legacy aliases (`workbuddy`, `workbuddy_cli`, `workbuddy:active`, owner mapping),
 * policy guard/model-lock behavior, and native subagent routing.
 */
import { describe, expect, it } from 'vitest';
import {
  applyFreeFirstProviderPriority,
  findWorkbuddyModelOwnerSource,
  hasExpiringCreditsSoon,
  isWorkbuddySourceDisabled,
  isWorkbuddySourceEligible,
  orderExpiringWorkbuddyPaidEntries,
  orderedWorkbuddySourceIds,
  parseWorkbuddyActiveEntry,
  parseWorkbuddySentinelEntry,
  rankFreeThenCheapCandidates,
  resolveWorkbuddySentinelModels,
  resolveWorkbuddySentinelModelsForSource,
  workbuddySourceHasExpiringCredits,
} from '../hub/costRouter';
import { selectCandidates } from '../hub/fallbackRouter';
import { evaluateNativeSubagentPolicy, evaluatePolicy } from '../hub/policyGuard';
import {
  resolveNativeSubagentToCustomModel,
  resolveTargetToCustomModel,
} from '../hub/nativeSubagentRouter';
import type { CustomModel } from '../proxy';
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  TiersConfigFile,
  WorkbuddyRoutingModel,
  WorkbuddySourceState,
} from '../hub/types';
import { WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL } from '../hub/workbuddyProfiles';

// ───────────────────────────── fixtures ─────────────────────────────

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const HOUR = 3600_000;
const CN_FREE = 'cn-free';
const CN_LOW = 'cn-low';
const CN_DEEP = 'cn-deep';
const INTL_FREE = 'intl-free';
const INTL_LOW = 'intl-low';
const INTL_DEEP = 'intl-deep';
const INTL_ONLY = 'intl-only';

function model(id: string, extra: Partial<ProviderModelSpec> = {}): ProviderModelSpec {
  return { id, context_window: 128_000, ...extra };
}

const ALL_WB_MODELS = [
  CN_FREE,
  CN_LOW,
  CN_DEEP,
  INTL_FREE,
  INTL_LOW,
  INTL_DEEP,
  'cn-alt',
  'intl-alt',
];

function wbProvider(
  id: 'workbuddy' | 'workbuddy-cn' | 'workbuddy-intl',
  models: string[] = ALL_WB_MODELS,
): ProviderConfig {
  return {
    id,
    driver: 'cli_subagent',
    quota_driver: 'rate_limit',
    models: models.map((m) => model(m)),
    ...(id === 'workbuddy' ? {} : { workbuddySource: id }),
  } as ProviderConfig;
}

function freeProvider(): ProviderConfig {
  return {
    id: 'openrouter_free',
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    base_url: 'https://openrouter.ai/api/v1',
    models: [model('free-a', { is_free: true }), model('free-b', { is_free: true })],
  };
}

function deepseekProvider(): ProviderConfig {
  return {
    id: 'deepseek',
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    base_url: 'https://api.deepseek.com',
    models: [model('deepseek-chat', { price_per_1m_in: 2, price_per_1m_out: 8 })],
  };
}

function providersList(): ProviderConfig[] {
  return [wbProvider('workbuddy-cn'), wbProvider('workbuddy-intl'), freeProvider(), deepseekProvider()];
}

function tiersMap(
  overrides: Partial<TiersConfigFile['tiers']> = {},
): TiersConfigFile['tiers'] {
  return {
    free_first: {
      label: 'Free First',
      chain: [
        'workbuddy-cn:free',
        'workbuddy-intl:free',
        'openrouter_free',
        'workbuddy-cn:lowcost',
        'workbuddy-intl:lowcost',
        'deepseek',
      ],
      fallback_on: ['error'],
    },
    cheap_workhorse: {
      label: 'Cheap Workhorse',
      chain: ['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost'],
      fallback_on: ['error'],
    },
    ...overrides,
  };
}

function configs(
  options: { providers?: ProviderConfig[]; tiers?: TiersConfigFile['tiers'] } = {},
): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return {
    providers: { version: 1, providers: options.providers ?? providersList() } as ProvidersConfigFile,
    tiers: { version: 1, tiers: options.tiers ?? tiersMap() } as TiersConfigFile,
  };
}

function modelsMap(
  overrides: {
    cn?: WorkbuddyRoutingModel[];
    intl?: WorkbuddyRoutingModel[];
  } = {},
): { [key: string]: WorkbuddyRoutingModel[] } {
  return {
    [WORKBUDDY_SOURCE_CN]:
      overrides.cn ?? [
        { id: CN_FREE, multiplier: 0, enabled: true },
        { id: CN_LOW, multiplier: 0.2, enabled: true },
        { id: CN_DEEP, multiplier: 1, enabled: true },
      ],
    [WORKBUDDY_SOURCE_INTL]:
      overrides.intl ?? [
        { id: INTL_FREE, multiplier: 0, enabled: true },
        { id: INTL_LOW, multiplier: 0.3, enabled: true },
        { id: INTL_DEEP, multiplier: 1, enabled: true },
      ],
  };
}

function sourceState(overrides: Partial<WorkbuddySourceState> = {}): WorkbuddySourceState {
  return {
    enabled: true,
    selectedModel: CN_FREE,
    allowAutoModelSwitch: true,
    autoSwitchScope: 'per_task',
    allowedAutoModels: [CN_FREE, CN_LOW],
    maxTurns: 15,
    creditFuseLimit: 0,
    officialCredits: null,
    activeTaskSpentCredits: 0,
    expiringSoon: [],
    quotaSource: 'unconfigured',
    lastSyncAt: null,
    loggedIn: true,
    ...overrides,
  };
}

function makeState(
  options: {
    cn?: Partial<WorkbuddySourceState>;
    intl?: Partial<WorkbuddySourceState>;
    state?: Partial<HubState>;
  } = {},
): HubState {
  const cn = sourceState({
    selectedModel: CN_FREE,
    allowedAutoModels: [CN_FREE, CN_LOW],
    ...options.cn,
  });
  const intl = sourceState({
    selectedModel: INTL_FREE,
    allowedAutoModels: [INTL_FREE, INTL_LOW],
    ...options.intl,
  });
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: cn,
    workbuddySources: {
      [WORKBUDDY_SOURCE_CN]: cn,
      [WORKBUDDY_SOURCE_INTL]: intl,
    },
    workbuddyActiveSource: WORKBUDDY_SOURCE_CN,
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    subagentOverrides: {},
    disabledProviders: [],
    providerPriority: { enabled: false, order: [] },
    ...options.state,
  };
}

function visibleIds(cfg: { providers: ProvidersConfigFile }): Set<string> {
  return new Set(cfg.providers.providers.map((p) => p.id));
}

function candidatesFor(
  state: HubState,
  cfg: { providers: ProvidersConfigFile; tiers: TiersConfigFile },
  target: string,
  extra: { workbuddyModels?: ReturnType<typeof modelsMap>; tier?: string } = {},
) {
  return selectCandidates({
    target,
    tier: extra.tier,
    state,
    configs: cfg,
    visibleProviderIds: visibleIds(cfg),
    estimatedTokens: 1000,
    now: NOW,
    workbuddyModels: extra.workbuddyModels ?? modelsMap(),
  });
}

function keys(candidates: ReturnType<typeof selectCandidates>): string[] {
  return candidates.map((c) => c.nodeKey);
}

function customModel(name: string, extra: Partial<CustomModel> = {}): CustomModel {
  return {
    name,
    displayName: name,
    description: '',
    provider: 'deepseek',
    apiKey: '',
    apiUrl: 'https://api.deepseek.com/chat/completions',
    externalModelName: name,
    ...extra,
  };
}

function customModels(): CustomModel[] {
  return [
    customModel('free-a', {
      provider: 'openrouter_free',
      externalModelName: 'free-a',
      apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
    }),
    customModel('ds-chat', {
      provider: 'deepseek',
      externalModelName: 'deepseek-chat',
      apiUrl: 'https://api.deepseek.com/chat/completions',
    }),
  ];
}

// ───────────────────────────── free → lowcost/paid relay ─────────────────────────────

describe('WorkBuddy CN→INTL relay ordering', () => {
  it('free_then_cheap ranks CN free → INTL free → other free → lowcost → paid', () => {
    const state = makeState();
    const cfg = configs();
    const candidates = candidatesFor(state, cfg, 'tier:free_then_cheap');
    const ordered = keys(candidates);

    expect(ordered[0]).toBe('workbuddy-cn:cn-free');
    expect(ordered[1]).toBe('workbuddy-intl:intl-free');
    expect(ordered.indexOf('openrouter_free:free-a')).toBeGreaterThan(ordered.indexOf('workbuddy-intl:intl-free'));
    expect(ordered).toContain('workbuddy-cn:cn-low');
    expect(ordered).toContain('workbuddy-intl:intl-low');
    expect(ordered).toContain('deepseek:deepseek-chat');

    const lastFree = Math.max(
      ordered.indexOf('workbuddy-cn:cn-free'),
      ordered.indexOf('workbuddy-intl:intl-free'),
      ordered.indexOf('openrouter_free:free-a'),
      ordered.indexOf('openrouter_free:free-b'),
    );
    const firstPaid = Math.min(
      ordered.indexOf('workbuddy-cn:cn-low'),
      ordered.indexOf('workbuddy-intl:intl-low'),
      ordered.indexOf('deepseek:deepseek-chat'),
    );
    expect(lastFree).toBeLessThan(firstPaid);
    expect(ordered.indexOf('workbuddy-cn:cn-low')).toBeLessThan(
      ordered.indexOf('deepseek:deepseek-chat'),
    );

    const ranked = rankFreeThenCheapCandidates({
      state,
      configs: cfg,
      visibleProviderIds: visibleIds(cfg),
      estimatedTokens: 1000,
      now: NOW,
      workbuddyModels: modelsMap(),
    });
    expect(ranked[0].nodeKey).toBe('workbuddy-cn:cn-free');
    expect(ranked[1].nodeKey).toBe('workbuddy-intl:intl-free');
  });

  it('free_first keeps every free entry ahead of paid even with providerPriority', () => {
    const state = makeState({
      state: {
        providerPriority: {
          enabled: true,
          order: ['deepseek', 'workbuddy-intl', 'workbuddy-cn', 'openrouter_free'],
        },
      },
    });
    const scrambledTiers = tiersMap({
      free_first: {
        label: 'Free First',
        chain: [
          'deepseek',
          'workbuddy-intl:lowcost',
          'workbuddy:free',
          'openrouter_free',
          'workbuddy-cn:lowcost',
        ],
        fallback_on: ['error'],
      },
    });
    const cfg = configs({ tiers: scrambledTiers });
    const candidates = candidatesFor(state, cfg, 'tier:free_first');
    const ordered = keys(candidates);

    const freeKeys = [
      'workbuddy-cn:cn-free',
      'workbuddy-intl:intl-free',
      'openrouter_free:free-a',
      'openrouter_free:free-b',
    ].filter((key) => ordered.includes(key));
    expect(freeKeys.length).toBeGreaterThanOrEqual(2);
    expect(ordered).toContain('workbuddy-cn:cn-free');
    expect(ordered).toContain('workbuddy-intl:intl-free');

    const maxFree = Math.max(...freeKeys.map((k) => ordered.indexOf(k)));
    const paidKeys = ordered.filter(
      (k) => k.includes('low') || k === 'deepseek:deepseek-chat',
    );
    expect(paidKeys.length).toBeGreaterThan(0);
    const minPaid = Math.min(...paidKeys.map((k) => ordered.indexOf(k)));
    expect(maxFree).toBeLessThan(minPaid);

    const reordered = applyFreeFirstProviderPriority(
      ['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:free', 'workbuddy-cn:free'],
      state,
      cfg,
      state.providerPriority,
      modelsMap(),
      NOW,
    );
    const reorderedFree = ['workbuddy-cn:free', 'workbuddy-intl:free'].map((k) =>
      reordered.indexOf(k),
    );
    const reorderedPaid = ['workbuddy-cn:lowcost', 'deepseek'].map((k) => reordered.indexOf(k));
    expect(reorderedFree.every((index) => index >= 0)).toBe(true);
    expect(Math.max(...reorderedFree)).toBeLessThan(Math.min(...reorderedPaid));
  });

  it('relays to INTL when CN is skipped, and falls through to lowcost/paid when free is exhausted', () => {
    const cfg = configs({
      tiers: tiersMap({
        free_first: {
          label: 'Free First',
          chain: ['workbuddy-cn:free', 'workbuddy-intl:free', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'deepseek'],
          fallback_on: ['error'],
        },
      }),
    });

    const disabledCn = makeState({ state: { disabledProviders: ['workbuddy-cn'] } });
    expect(keys(candidatesFor(disabledCn, cfg, 'tier:free_first'))[0]).toBe(
      'workbuddy-intl:intl-free',
    );

    const loggedOutCn = makeState({ cn: { loggedIn: false } });
    expect(keys(candidatesFor(loggedOutCn, cfg, 'tier:free_first'))[0]).toBe(
      'workbuddy-intl:intl-free',
    );

    const exhaustedFree = modelsMap({
      cn: [
        { id: CN_FREE, multiplier: 0, enabled: true, exhaustedToday: true, resetAt: new Date(NOW + 6 * HOUR).toISOString() },
        { id: CN_LOW, multiplier: 0.2, enabled: true },
      ],
      intl: [
        { id: INTL_FREE, multiplier: 0, enabled: true, exhaustedToday: true, resetAt: new Date(NOW + 6 * HOUR).toISOString() },
        { id: INTL_LOW, multiplier: 0.3, enabled: true },
      ],
    });
    const allExhausted = makeState();
    const relayed = candidatesFor(allExhausted, cfg, 'tier:free_first', { workbuddyModels: exhaustedFree });
    expect(keys(relayed)[0]).toBe('workbuddy-cn:cn-low');
    expect(keys(relayed)).toContain('workbuddy-intl:intl-low');
    expect(keys(relayed).indexOf('workbuddy-cn:cn-low')).toBeLessThan(
      keys(relayed).indexOf('deepseek:deepseek-chat'),
    );
  });
});

// ───────────────────────────── expiring credits <=48h ─────────────────────────────

describe('expiring credits priority (<=48h)', () => {
  it('hasExpiringCreditsSoon handles daysLeft, hoursLeft, remaining/total and ignores exhausted', () => {
    expect(hasExpiringCreditsSoon([{ amount: 50, daysLeft: 1 }], NOW)).toBe(true);
    expect(hasExpiringCreditsSoon([{ amount: 50, daysLeft: 3 }], NOW)).toBe(false);
    expect(hasExpiringCreditsSoon([{ remaining: 10, total: 100, hoursLeft: 20 }], NOW)).toBe(true);
    expect(hasExpiringCreditsSoon([{ remaining: 10, total: 100, hoursLeft: 60 }], NOW)).toBe(false);
    expect(
      hasExpiringCreditsSoon(
        [{ remaining: 0, total: 100, hoursLeft: 5, exhausted: true }],
        NOW,
      ),
    ).toBe(false);
    expect(
      hasExpiringCreditsSoon(
        [{ amount: 5, expiresAt: new Date(NOW + 12 * HOUR).toISOString() }],
        NOW,
      ),
    ).toBe(true);
  });

  it('prioritizes INTL lowcost when INTL has credits expiring <=48h', () => {
    const expiringIntl = makeState({ intl: { expiringSoon: [{ amount: 50, daysLeft: 1 }] } });
    const cfg = configs();

    expect(workbuddySourceHasExpiringCredits(expiringIntl, WORKBUDDY_SOURCE_INTL, NOW)).toBe(true);
    expect(workbuddySourceHasExpiringCredits(expiringIntl, WORKBUDDY_SOURCE_CN, NOW)).toBe(false);
    expect(
      orderedWorkbuddySourceIds(expiringIntl, [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL], {
        preferExpiring: true,
        now: NOW,
      }),
    ).toEqual([WORKBUDDY_SOURCE_INTL, WORKBUDDY_SOURCE_CN]);

    const ranked = rankFreeThenCheapCandidates({
      state: expiringIntl,
      configs: cfg,
      visibleProviderIds: visibleIds(cfg),
      estimatedTokens: 1000,
      now: NOW,
      workbuddyModels: modelsMap(),
    });
    const rankedKeys = ranked.map((c) => c.nodeKey);
    expect(rankedKeys.indexOf('workbuddy-intl:intl-low')).toBeLessThan(
      rankedKeys.indexOf('workbuddy-cn:cn-low'),
    );

    const freeFirst = keys(candidatesFor(expiringIntl, cfg, 'tier:free_first'));
    expect(freeFirst.indexOf('workbuddy-intl:intl-low')).toBeLessThan(
      freeFirst.indexOf('workbuddy-cn:cn-low'),
    );

    const cheap = keys(candidatesFor(expiringIntl, cfg, 'tier:cheap_workhorse'));
    expect(cheap.indexOf('workbuddy-intl:intl-low')).toBeLessThan(
      cheap.indexOf('workbuddy-cn:cn-low'),
    );

    const legacySentinel = keys(candidatesFor(expiringIntl, cfg, 'workbuddy:lowcost'));
    expect(legacySentinel[0]).toBe('workbuddy-intl:intl-low');

    const reordered = orderExpiringWorkbuddyPaidEntries(
      ['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost'],
      expiringIntl,
      cfg,
      modelsMap(),
      NOW,
    );
    expect(reordered).toEqual([
      'deepseek',
      'workbuddy-intl:lowcost',
      'workbuddy-cn:lowcost',
    ]);
  });

  it('does not prioritize credits expiring beyond 48h', () => {
    const later = makeState({ intl: { expiringSoon: [{ amount: 50, daysLeft: 3 }] } });
    const cfg = configs();
    expect(workbuddySourceHasExpiringCredits(later, WORKBUDDY_SOURCE_INTL, NOW)).toBe(false);
    expect(
      orderedWorkbuddySourceIds(later, [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL], {
        preferExpiring: true,
        now: NOW,
      }),
    ).toEqual([WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL]);

    const cheap = keys(candidatesFor(later, cfg, 'tier:cheap_workhorse'));
    expect(cheap.indexOf('workbuddy-cn:cn-low')).toBeLessThan(
      cheap.indexOf('workbuddy-intl:intl-low'),
    );
    expect(
      orderExpiringWorkbuddyPaidEntries(
        ['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost'],
        later,
        cfg,
        modelsMap(),
        NOW,
      ),
    ).toEqual(['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost']);
  });

  it('detects expiring credit packages from source state and quota snapshots', () => {
    const quotaState = makeState();
    (quotaState as unknown as { quotas: Record<string, unknown> }).quotas = {
      [WORKBUDDY_SOURCE_INTL]: {
        packages: [{ remaining: 20, total: 100, hoursLeft: 12 }],
      },
    };
    expect(workbuddySourceHasExpiringCredits(quotaState, WORKBUDDY_SOURCE_INTL, NOW)).toBe(true);
    const cfg = configs();
    const cheap = keys(candidatesFor(quotaState, cfg, 'tier:cheap_workhorse'));
    expect(cheap.indexOf('workbuddy-intl:intl-low')).toBeLessThan(
      cheap.indexOf('workbuddy-cn:cn-low'),
    );

    const packagesState = makeState();
    (
      packagesState.workbuddySources![WORKBUDDY_SOURCE_INTL] as unknown as {
        packages?: Array<{ amount: number; hoursLeft: number }>;
      }
    ).packages = [{ amount: 15, hoursLeft: 24 }];
    expect(workbuddySourceHasExpiringCredits(packagesState, WORKBUDDY_SOURCE_INTL, NOW)).toBe(true);
    expect(
      hasExpiringCreditsSoon(
        [{ amount: 5, expiresAt: new Date(NOW - HOUR).toISOString() }],
        NOW,
      ),
    ).toBe(false);
  });
});

// ───────────────────────────── skip unavailable sources/models ─────────────────────────────

describe('skip disabled, logged-out, exhausted and cooled-down routes', () => {
  it('skips disabled sources and honors legacy alias disables', () => {
    const cfg = configs();
    const disabledIntl = makeState({ state: { disabledProviders: ['workbuddy-intl'] } });
    const intlOff = keys(candidatesFor(disabledIntl, cfg, 'tier:free_first'));
    expect(intlOff[0]).toBe('workbuddy-cn:cn-free');
    expect(intlOff.some((k) => k.startsWith('workbuddy-intl:'))).toBe(false);

    const legacyDisable = makeState({ state: { disabledProviders: ['workbuddy'] } });
    expect(isWorkbuddySourceDisabled(legacyDisable, WORKBUDDY_SOURCE_CN)).toBe(true);
    expect(isWorkbuddySourceDisabled(legacyDisable, WORKBUDDY_SOURCE_INTL)).toBe(false);
    expect(isWorkbuddySourceEligible(legacyDisable, WORKBUDDY_SOURCE_CN)).toBe(false);
    const legacyRelay = keys(candidatesFor(legacyDisable, cfg, 'tier:free_first'));
    expect(legacyRelay[0]).toBe('workbuddy-intl:intl-free');
    expect(legacyRelay.some((k) => k.startsWith('workbuddy-cn:'))).toBe(false);

    for (const alias of ['workbuddy-cn', 'workbuddy', 'workbuddy_cli', 'wb-cn', 'cn']) {
      expect(
        isWorkbuddySourceDisabled(
          makeState({ state: { disabledProviders: [alias] } }),
          WORKBUDDY_SOURCE_CN,
        ),
      ).toBe(true);
    }
    for (const alias of ['workbuddy-intl', 'wb-intl', 'intl']) {
      const s = makeState({ state: { disabledProviders: [alias] } });
      expect(isWorkbuddySourceDisabled(s, WORKBUDDY_SOURCE_INTL)).toBe(true);
      expect(isWorkbuddySourceDisabled(s, WORKBUDDY_SOURCE_CN)).toBe(false);
    }
  });

  it('skips logged-out and unhealthy sources', () => {
    const cfg = configs();
    const cnLoggedOut = makeState({ cn: { loggedIn: false } });
    expect(isWorkbuddySourceEligible(cnLoggedOut, WORKBUDDY_SOURCE_CN)).toBe(false);
    expect(keys(candidatesFor(cnLoggedOut, cfg, 'tier:free_first'))[0]).toBe(
      'workbuddy-intl:intl-free',
    );

    const cnPaused = makeState({
      cn: {
        credentialHealth: {
          status: 'paused',
          cliInstalled: true,
          consecutiveFailures: 2,
        },
      },
    });
    expect(isWorkbuddySourceEligible(cnPaused, WORKBUDDY_SOURCE_CN)).toBe(false);
    expect(keys(candidatesFor(cnPaused, cfg, 'tier:free_first'))[0]).toBe(
      'workbuddy-intl:intl-free',
    );

    const bothUnavailable = makeState({
      cn: { loggedIn: false },
      intl: {
        credentialHealth: {
          status: 'cli_missing',
          cliInstalled: false,
          consecutiveFailures: 0,
        },
      },
    });
    const candidates = candidatesFor(bothUnavailable, cfg, 'tier:free_first');
    expect(candidates.every((c) => c.provider.id !== 'workbuddy-cn')).toBe(true);
    expect(candidates.every((c) => c.provider.id !== 'workbuddy-intl')).toBe(true);
    expect(keys(candidates)[0]).toBe('openrouter_free:free-a');
  });

  it('skips exhausted free models and cooled-down nodes', () => {
    const cfg = configs();
    const exhaustedCnFree = modelsMap({
      cn: [
        {
          id: CN_FREE,
          multiplier: 0,
          enabled: true,
          exhaustedToday: true,
          resetAt: new Date(NOW + 6 * HOUR).toISOString(),
        },
      ],
    });
    const exhaustedState = makeState();
    const afterExhaust = keys(
      candidatesFor(exhaustedState, cfg, 'tier:free_first', { workbuddyModels: exhaustedCnFree }),
    );
    expect(afterExhaust).not.toContain('workbuddy-cn:cn-free');
    expect(afterExhaust[0]).toBe('workbuddy-intl:intl-free');

    const cooledCn = makeState({
      state: {
        cooldowns: {
          [`workbuddy-cn:${CN_FREE}`]: {
            until: new Date(NOW + HOUR).toISOString(),
            reason: '429',
          },
        },
      },
    });
    const afterCooldown = keys(candidatesFor(cooledCn, cfg, 'tier:free_first'));
    expect(afterCooldown).not.toContain('workbuddy-cn:cn-free');
    expect(afterCooldown[0]).toBe('workbuddy-intl:intl-free');

    const cooledIntlWildcard = makeState({
      state: {
        cooldowns: {
          'workbuddy-intl:*': {
            until: new Date(NOW + HOUR).toISOString(),
            reason: '503',
          },
        },
      },
    });
    const intlSkipped = keys(candidatesFor(cooledIntlWildcard, cfg, 'tier:free_first'));
    expect(intlSkipped[0]).toBe('workbuddy-cn:cn-free');
    expect(intlSkipped.some((k) => k.startsWith('workbuddy-intl:'))).toBe(false);

    const cooledLegacyAlias = makeState({
      state: {
        cooldowns: {
          [`workbuddy:${CN_FREE}`]: {
            until: new Date(NOW + HOUR).toISOString(),
            reason: '429',
          },
        },
      },
    });
    expect(keys(candidatesFor(cooledLegacyAlias, cfg, 'tier:free_first'))).not.toContain(
      `workbuddy-cn:${CN_FREE}`,
    );
  });

  it('resolves workbuddy:active across CN→INTL and skips unavailable sources', () => {
    const cfg = configs();
    const state = makeState();
    expect(keys(candidatesFor(state, cfg, 'workbuddy:active'))).toEqual([
      'workbuddy-cn:cn-free',
      'workbuddy-intl:intl-free',
    ]);
    expect(parseWorkbuddyActiveEntry('workbuddy:active')?.sourceIds).toEqual([
      WORKBUDDY_SOURCE_CN,
      WORKBUDDY_SOURCE_INTL,
    ]);

    const cnUnavailable = makeState({ cn: { loggedIn: false } });
    expect(keys(candidatesFor(cnUnavailable, cfg, 'workbuddy:active'))).toEqual([
      'workbuddy-intl:intl-free',
    ]);
  });
});

// ───────────────────────────── policy guard ─────────────────────────────

describe('policyGuard source-aware routing', () => {
  it('tier free_first picks CN free then relays to INTL/lowcost when sources are skipped', () => {
    const cfg = configs({
      tiers: tiersMap({
        free_first: {
          label: 'Free First',
          chain: [
            'workbuddy-cn:free',
            'workbuddy-intl:free',
            'workbuddy-cn:lowcost',
            'workbuddy-intl:lowcost',
            'deepseek',
          ],
          fallback_on: ['error'],
        },
      }),
    });
    const models = modelsMap();

    const cnDecision = evaluatePolicy(makeState(), cfg, {
      tool: 'offload_fast_task',
      tier: 'free_first',
      now: NOW,
      workbuddyModels: models,
    });
    expect(cnDecision.allowed).toBe(true);
    expect(cnDecision.providerId).toBe('workbuddy-cn');
    expect(cnDecision.modelId).toBe(CN_FREE);

    const intlDecision = evaluatePolicy(
      makeState({ state: { disabledProviders: ['workbuddy-cn'] } }),
      cfg,
      { tool: 'offload_fast_task', tier: 'free_first', now: NOW, workbuddyModels: models },
    );
    expect(intlDecision.providerId).toBe('workbuddy-intl');
    expect(intlDecision.modelId).toBe(INTL_FREE);

    const exhaustedFree = modelsMap({
      cn: [
        { id: CN_FREE, multiplier: 0, enabled: true, exhaustedToday: true, resetAt: new Date(NOW + 6 * HOUR).toISOString() },
        { id: CN_LOW, multiplier: 0.2, enabled: true },
      ],
      intl: [
        { id: INTL_FREE, multiplier: 0, enabled: true, exhaustedToday: true, resetAt: new Date(NOW + 6 * HOUR).toISOString() },
        { id: INTL_LOW, multiplier: 0.3, enabled: true },
      ],
    });
    const lowcostDecision = evaluatePolicy(makeState(), cfg, {
      tool: 'offload_fast_task',
      tier: 'free_first',
      now: NOW,
      workbuddyModels: exhaustedFree,
    });
    expect(lowcostDecision.providerId).toBe('workbuddy-cn');
    expect(lowcostDecision.modelId).toBe(CN_LOW);

    const expiringIntl = makeState({ intl: { expiringSoon: [{ amount: 50, daysLeft: 1 }] } });
    const expiringDecision = evaluatePolicy(expiringIntl, cfg, {
      tool: 'offload_fast_task',
      tier: 'free_first',
      now: NOW,
      workbuddyModels: exhaustedFree,
    });
    expect(expiringDecision.providerId).toBe('workbuddy-intl');
    expect(expiringDecision.modelId).toBe(INTL_LOW);
  });

  it('engine workbuddy-intl honors per-source selectedModel, whitelist and auto-switch lock', () => {
    const cfg = configs();
    const models = modelsMap();
    const state = makeState({
      intl: {
        selectedModel: 'intl-alt',
        allowedAutoModels: ['intl-alt', INTL_LOW],
        allowAutoModelSwitch: true,
        autoSwitchScope: 'overwrite_default',
      },
    });
    const base = evaluatePolicy(state, cfg, {
      tool: 'delegate_heavy_subagent',
      engine: 'workbuddy-intl',
      now: NOW,
      workbuddyModels: models,
    });
    expect(base.allowed).toBe(true);
    expect(base.providerId).toBe('workbuddy-intl');
    expect(base.modelId).toBe('intl-alt');

    const whitelisted = evaluatePolicy(state, cfg, {
      tool: 'delegate_heavy_subagent',
      engine: 'workbuddy-intl',
      workbuddyModel: INTL_LOW,
      now: NOW,
      workbuddyModels: models,
    });
    expect(whitelisted.modelId).toBe(INTL_LOW);
    expect(whitelisted.autoSwitched).toBe(true);
    expect(whitelisted.overwriteDefault).toBe(true);

    const rejected = evaluatePolicy(state, cfg, {
      tool: 'delegate_heavy_subagent',
      engine: 'workbuddy-intl',
      workbuddyModel: 'not-whitelisted',
      now: NOW,
      workbuddyModels: models,
    });
    expect(rejected.modelId).toBe('intl-alt');
    expect(rejected.reason).toContain('not in whitelist');

    const locked = makeState({
      intl: {
        selectedModel: 'intl-alt',
        allowedAutoModels: ['intl-alt', INTL_LOW],
        allowAutoModelSwitch: false,
      },
    });
    const lockedDecision = evaluatePolicy(locked, cfg, {
      tool: 'delegate_heavy_subagent',
      engine: 'workbuddy-intl',
      workbuddyModel: INTL_LOW,
      now: NOW,
      workbuddyModels: models,
    });
    expect(lockedDecision.modelId).toBe('intl-alt');
    expect(lockedDecision.reason).toBe('WorkBuddy model locked by user');
  });

  it('rejects disabled or logged-out WorkBuddy source targets', () => {
    const cfg = configs();
    const disabled = evaluatePolicy(
      makeState({ state: { disabledProviders: ['workbuddy-intl'] } }),
      cfg,
      { tool: 'delegate_heavy_subagent', engine: 'workbuddy-intl', now: NOW, workbuddyModels: modelsMap() },
    );
    expect(disabled.allowed).toBe(false);
    expect(disabled.reason).toBe('Provider workbuddy-intl is disabled by user');

    const loggedOut = evaluatePolicy(
      makeState({ intl: { loggedIn: false } }),
      cfg,
      { tool: 'delegate_heavy_subagent', engine: 'workbuddy-intl', now: NOW, workbuddyModels: modelsMap() },
    );
    expect(loggedOut.allowed).toBe(false);
    expect(loggedOut.reason).toContain('CLI_NOT_CONFIGURED');

    const lockedDisabled = makeState({
      state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' }, disabledProviders: ['workbuddy-intl'] },
    });
    const lockedDecision = evaluatePolicy(lockedDisabled, cfg, {
      tool: 'offload_fast_task',
      now: NOW,
      workbuddyModels: modelsMap(),
    });
    expect(lockedDecision.allowed).toBe(false);
    expect(lockedDecision.reason).toBe('Provider workbuddy-intl is disabled by user');
  });

  it('locked legacy sentinel and model selectors expand CN→INTL and map owners', () => {
    const cfg = configs();
    const models = modelsMap({
      cn: [
        { id: CN_FREE, multiplier: 0, enabled: true },
        { id: CN_LOW, multiplier: 0.2, enabled: true },
      ],
      intl: [
        { id: INTL_FREE, multiplier: 0, enabled: true },
        { id: INTL_LOW, multiplier: 0.3, enabled: true },
        { id: INTL_ONLY, multiplier: 0, enabled: true },
      ],
    });
    const locked = (lockedTarget: string) =>
      makeState({ state: { routing: { allowAgentPickEngine: false, lockedTarget } } });

    const legacyFreeCn = evaluatePolicy(locked('workbuddy:free'), cfg, {
      tool: 'offload_fast_task',
      now: NOW,
      workbuddyModels: models,
    });
    expect(legacyFreeCn.providerId).toBe('workbuddy-cn');
    expect(legacyFreeCn.modelId).toBe(CN_FREE);

    const legacyFreeIntl = evaluatePolicy(
      makeState({
        cn: { loggedIn: false },
        state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy:free' } },
      }),
      cfg,
      { tool: 'offload_fast_task', now: NOW, workbuddyModels: models },
    );
    expect(legacyFreeIntl.providerId).toBe('workbuddy-intl');
    expect(legacyFreeIntl.modelId).toBe(INTL_FREE);

    const legacyModelOwner = evaluatePolicy(locked(`workbuddy:${INTL_ONLY}`), cfg, {
      tool: 'offload_fast_task',
      now: NOW,
      workbuddyModels: models,
    });
    expect(legacyModelOwner.providerId).toBe('workbuddy-intl');
    expect(legacyModelOwner.modelId).toBe(INTL_ONLY);

    const expiringIntl = makeState({
      intl: { expiringSoon: [{ amount: 50, daysLeft: 1 }] },
      state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy:lowcost' } },
    });
    const lowcost = evaluatePolicy(expiringIntl, cfg, {
      tool: 'offload_fast_task',
      now: NOW,
      workbuddyModels: models,
    });
    expect(lowcost.providerId).toBe('workbuddy-intl');
    expect(lowcost.modelId).toBe(INTL_LOW);

    const exhaustedLock = modelsMap({
      cn: [{ id: CN_FREE, multiplier: 0, enabled: true, exhaustedToday: true, resetAt: new Date(NOW + HOUR).toISOString() }],
    });
    const explicitExhausted = evaluatePolicy(
      locked(`workbuddy-cn:${CN_FREE}`),
      cfg,
      { tool: 'offload_fast_task', now: NOW, workbuddyModels: exhaustedLock },
    );
    expect(explicitExhausted.allowed).toBe(true);
    expect(explicitExhausted.providerId).toBe('workbuddy-cn');
    expect(explicitExhausted.modelId).toBe(CN_FREE);
    expect(explicitExhausted.warning).toBe('free_quota_exhausted_override');
  });

  it('allows broad workbuddy_cli locks and blocks CLI source locks', () => {
    const lockedState = (lockedTarget: string, disabledProviders: string[] = []) =>
      makeState({
        state: {
          routing: { allowAgentPickEngine: false, lockedTarget },
          disabledProviders,
        },
      });

    const broadVerdict = evaluateNativeSubagentPolicy(lockedState('workbuddy_cli'), 'flash');
    expect(broadVerdict.allowed).toBe(true);
    expect(broadVerdict.resolvedTarget).toBe('cheap_workhorse');
    expect(broadVerdict.warning).toBeUndefined();

    for (const lockedTarget of [
      'workbuddy',
      'workbuddy-cn',
      'workbuddy-intl',
      'workbuddy-cn:active',
      'workbuddy-intl:active',
    ]) {
      const verdict = evaluateNativeSubagentPolicy(lockedState(lockedTarget), 'flash');
      expect(verdict.allowed).toBe(false);
      expect(verdict.resolvedTarget).toBe(lockedTarget);
      expect(verdict.reason).toContain('Routing locked to CLI source');
      expect(verdict.warning).toBeUndefined();
    }

    const disabledIntl = evaluateNativeSubagentPolicy(
      lockedState('workbuddy-intl', ['workbuddy-intl']),
      'flash',
    );
    expect(disabledIntl.allowed).toBe(false);
    expect(disabledIntl.reason).toBe('Provider workbuddy-intl is disabled by user');

    const disabledCnLegacy = evaluateNativeSubagentPolicy(
      lockedState('workbuddy-cn', ['workbuddy']),
      'flash',
    );
    expect(disabledCnLegacy.allowed).toBe(false);
    expect(disabledCnLegacy.reason).toBe('Provider workbuddy is disabled by user');

    const pickEngineDisabled = evaluateNativeSubagentPolicy(
      makeState({ state: { disabledProviders: ['workbuddy-intl'] } }),
      'workbuddy-intl',
    );
    expect(pickEngineDisabled.allowed).toBe(false);
    expect(pickEngineDisabled.reason).toBe('Provider workbuddy-intl is disabled by user');

    const activeAllDisabled = evaluateNativeSubagentPolicy(
      lockedState('workbuddy:active', ['workbuddy-cn', 'workbuddy-intl']),
      'flash',
    );
    expect(activeAllDisabled.allowed).toBe(false);
  });
});

// ───────────────────────────── legacy aliases & sentinel helpers ─────────────────────────────

describe('legacy WorkBuddy aliases and owner mapping', () => {
  it('parses canonical and legacy sentinels/active entries', () => {
    expect(parseWorkbuddySentinelEntry('workbuddy:free')).toEqual({
      sourceIds: [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL],
      tier: 'free',
      legacy: true,
    });
    expect(parseWorkbuddySentinelEntry('workbuddy-cn:free')).toEqual({
      sourceIds: [WORKBUDDY_SOURCE_CN],
      tier: 'free',
      legacy: false,
    });
    expect(parseWorkbuddySentinelEntry('workbuddy-intl:lowcost')).toEqual({
      sourceIds: [WORKBUDDY_SOURCE_INTL],
      tier: 'lowcost',
      legacy: false,
    });
    expect(parseWorkbuddySentinelEntry('workbuddy-intl:fast')).toBeNull();
    expect(parseWorkbuddyActiveEntry('workbuddy-intl:active')?.sourceIds).toEqual([
      WORKBUDDY_SOURCE_INTL,
    ]);
  });

  it('expands legacy workbuddy:free across CN and INTL without dropping duplicate ids', () => {
    const shared = modelsMap({
      cn: [{ id: 'shared-free', multiplier: 0, enabled: true }],
      intl: [{ id: 'shared-free', multiplier: 0, enabled: true }],
    });
    expect(resolveWorkbuddySentinelModels('workbuddy:free', shared, NOW).map((m) => m.id)).toEqual([
      'shared-free',
      'shared-free',
    ]);
    expect(
      resolveWorkbuddySentinelModelsForSource('workbuddy:free', WORKBUDDY_SOURCE_CN, shared, NOW).map(
        (m) => m.id,
      ),
    ).toEqual(['shared-free']);
    expect(
      resolveWorkbuddySentinelModelsForSource('workbuddy:free', WORKBUDDY_SOURCE_INTL, shared, NOW).map(
        (m) => m.id,
      ),
    ).toEqual(['shared-free']);

    expect(resolveWorkbuddySentinelModels('workbuddy:free', modelsMap(), NOW).map((m) => m.id)).toEqual([
      CN_FREE,
      INTL_FREE,
    ]);
  });

  it('keeps legacy provider config id workbuddy working with workbuddy:free', () => {
    const legacyProviders = [wbProvider('workbuddy'), freeProvider(), deepseekProvider()];
    const cfg = configs({
      providers: legacyProviders,
      tiers: tiersMap({
        free_first: {
          label: 'Free First',
          chain: ['workbuddy:free', 'openrouter_free'],
          fallback_on: ['error'],
        },
      }),
    });
    const state = makeState();
    const first = candidatesFor(state, cfg, 'tier:free_first');
    expect(first[0].provider.id).toBe('workbuddy');
    expect(first[0].model.id).toBe(CN_FREE);

    const exhausted = modelsMap({
      cn: [{ id: CN_FREE, multiplier: 0, enabled: true, exhaustedToday: true }],
    });
    const fallback = candidatesFor(state, cfg, 'tier:free_first', { workbuddyModels: exhausted });
    expect(fallback[0].nodeKey).toBe('openrouter_free:free-a');
  });

  it('maps model names to their owning source for legacy workbuddy:<model>', () => {
    const cfg = configs({
      providers: [wbProvider('workbuddy-cn'), wbProvider('workbuddy-intl', ALL_WB_MODELS), freeProvider()],
    });
    const models = modelsMap({
      cn: [{ id: CN_FREE, multiplier: 0, enabled: true }],
      intl: [{ id: INTL_ONLY, multiplier: 0, enabled: true }],
    });
    expect(
      findWorkbuddyModelOwnerSource(INTL_ONLY, models, makeState(), cfg.providers.providers),
    ).toBe(WORKBUDDY_SOURCE_INTL);

    const candidates = candidatesFor(makeState(), cfg, `workbuddy:${INTL_ONLY}`, {
      workbuddyModels: models,
    });
    expect(candidates[0].nodeKey).toBe(`workbuddy-intl:${INTL_ONLY}`);
    expect(candidates[0].provider.id).toBe('workbuddy-intl');
  });
});

// ───────────────────────────── native subagent router ─────────────────────────────

describe('nativeSubagentRouter WorkBuddy source routing', () => {
  it('free_then_cheap skips CLI-only WorkBuddy candidates and picks a free API custom model', () => {
    const cfg = configs();
    const state = makeState();
    const matched = resolveTargetToCustomModel('free_then_cheap', {
      state,
      configs: cfg,
      customModels: customModels(),
      nowMs: NOW,
      workbuddyModels: modelsMap(),
    });
    expect(matched?.name).toBe('free-a');

    const exhausted = modelsMap({
      cn: [{ id: CN_FREE, multiplier: 0, enabled: true, exhaustedToday: true }],
      intl: [{ id: INTL_FREE, multiplier: 0, enabled: true, exhaustedToday: true }],
    });
    const exhaustedMatched = resolveTargetToCustomModel('free_then_cheap', {
      state,
      configs: cfg,
      customModels: customModels(),
      nowMs: NOW,
      workbuddyModels: exhausted,
    });
    expect(exhaustedMatched?.name).toBe('free-a');

    expect(
      resolveTargetToCustomModel('workbuddy-cn:free', {
        state,
        configs: cfg,
        customModels: customModels(),
        nowMs: NOW,
        workbuddyModels: modelsMap(),
      }),
    ).toBeUndefined();
  });

  it('blocks locked WorkBuddy sources as CLI source locks', () => {
    const cfg = configs();
    const state = makeState({
      state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' } },
    });
    const result = resolveNativeSubagentToCustomModel({
      state,
      configs: cfg,
      customModels: customModels(),
      selector: 'flash',
      nowMs: NOW,
      workbuddyModels: modelsMap(),
    });
    expect(result.allowed).toBe(false);
    expect(result.source).toBe('policy_block');
    expect(result.resolvedTarget).toBe('workbuddy-intl');
    expect(result.reason).toContain('Routing locked to CLI source');
    expect(result.warning).toBeUndefined();
  });

  it('blocks native selectors/locks whose WorkBuddy source is disabled', () => {
    const cfg = configs();
    const lockedDisabled = makeState({
      state: {
        routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' },
        disabledProviders: ['workbuddy-intl'],
      },
    });
    const lockedResult = resolveNativeSubagentToCustomModel({
      state: lockedDisabled,
      configs: cfg,
      customModels: customModels(),
      selector: 'flash',
      nowMs: NOW,
      workbuddyModels: modelsMap(),
    });
    expect(lockedResult.allowed).toBe(false);
    expect(lockedResult.source).toBe('policy_block');
    expect(lockedResult.reason).toBe('Provider workbuddy-intl is disabled by user');

    const selectorDisabled = resolveNativeSubagentToCustomModel({
      state: makeState({ state: { disabledProviders: ['workbuddy'] } }),
      configs: cfg,
      customModels: customModels(),
      selector: 'workbuddy-cn',
      nowMs: NOW,
      workbuddyModels: modelsMap(),
    });
    expect(selectorDisabled.allowed).toBe(false);
    expect(selectorDisabled.source).toBe('policy_block');
    expect(selectorDisabled.reason).toBe('Provider workbuddy is disabled by user');
  });

  it('blocks canonical WorkBuddy targets as CLI source locks', () => {
    const cfg = configs();
    const result = resolveNativeSubagentToCustomModel({
      state: makeState(),
      configs: cfg,
      customModels: customModels(),
      selector: 'workbuddy-intl',
      nowMs: NOW,
      workbuddyModels: modelsMap(),
    });
    expect(result.allowed).toBe(false);
    expect(result.source).toBe('policy_block');
    expect(result.resolvedTarget).toBe('workbuddy-intl');
    expect(result.reason).toContain('Routing locked to CLI source');
  });

  it('blocks source-aware WorkBuddy CLI locks even when free quota is exhausted', () => {
    const cfg = configs({
      providers: [
        wbProvider('workbuddy-cn'),
        wbProvider('workbuddy-intl'),
        freeProvider(),
        deepseekProvider(),
      ],
    });
    const models = {
      ...modelsMap({
        cn: [
          {
            id: CN_FREE,
            multiplier: 0,
            enabled: true,
            exhaustedToday: true,
            resetAt: new Date(NOW + 6 * HOUR).toISOString(),
          },
        ],
        intl: [
          {
            id: 'hy4',
            multiplier: 0,
            enabled: true,
            exhaustedToday: true,
            resetAt: new Date(NOW + 6 * HOUR).toISOString(),
          },
        ],
      }),
    };
    const modelsWithCn = customModels().concat([
      customModel(CN_FREE, { provider: 'workbuddy-cn', externalModelName: CN_FREE }),
      customModel('hy4', { provider: 'workbuddy-intl', externalModelName: 'hy4' }),
    ]);
    const state = makeState({
      state: { routing: { allowAgentPickEngine: false, lockedTarget: `workbuddy-cn:${CN_FREE}` } },
    });
    const cnResult = resolveNativeSubagentToCustomModel({
      state,
      configs: cfg,
      customModels: modelsWithCn,
      selector: 'flash',
      nowMs: NOW,
      workbuddyModels: models,
    });
    expect(cnResult.allowed).toBe(false);
    expect(cnResult.source).toBe('policy_block');
    expect(cnResult.resolvedTarget).toBe(`workbuddy-cn:${CN_FREE}`);
    expect(cnResult.reason).toContain('Routing locked to CLI source');
    expect(cnResult.warning).toBeUndefined();

    const intlState = makeState({
      state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl:hy4' } },
    });
    const intlResult = resolveNativeSubagentToCustomModel({
      state: intlState,
      configs: cfg,
      customModels: modelsWithCn,
      selector: 'flash',
      nowMs: NOW,
      workbuddyModels: models,
    });
    expect(intlResult.allowed).toBe(false);
    expect(intlResult.source).toBe('policy_block');
    expect(intlResult.resolvedTarget).toBe('workbuddy-intl:hy4');
    expect(intlResult.reason).toContain('Routing locked to CLI source');
    expect(intlResult.warning).toBeUndefined();
  });
});
