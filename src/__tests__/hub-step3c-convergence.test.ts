import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateNativeSubagentPolicy } from '../hub/policyGuard';
import { resolveNativeSubagentToCustomModel } from '../hub/nativeSubagentRouter';
import {
  diagnoseProviderPriority,
  getProviderPriorityEffectiveStatus,
  resolveRoutingPlan,
} from '../hub/routingPlan';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager, TaskManagerError } from '../hub/taskManager';
import type { HubState, ProviderConfig, WorkbuddySourceState } from '../hub/types';

type Loose = Record<string, any>;

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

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
        models: [{ id: 'deepseek-chat', context_window: 128000 }],
      },
    ],
  },
  tiers: {
    version: 1,
    tiers: {
      cheap_workhorse: {
        label: 'Workhorse',
        chain: ['workbuddy-cn:Fast', 'workbuddy-cn:workbuddy-default'],
        fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
      },
    },
  },
} as any;

function wbSource(overrides: Partial<WorkbuddySourceState> = {}): WorkbuddySourceState {
  return {
    enabled: true,
    selectedModel: 'workbuddy-default',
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
    ...overrides,
  };
}

function makeState(extra: Loose = {}): HubState {
  const cn = wbSource();
  return {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: cn,
    workbuddySources: {
      'workbuddy-cn': cn,
      'workbuddy-intl': wbSource(),
    },
    workbuddyActiveSource: 'workbuddy-cn',
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    ...extra,
  } as HubState;
}

const workbuddyModels = {
  'workbuddy-cn': [
    { id: 'workbuddy-default', multiplier: 1.0, enabled: true },
    { id: 'Fast', multiplier: 0.2, enabled: true },
  ],
  'workbuddy-intl': [
    { id: 'workbuddy-default', multiplier: 1.0, enabled: true },
    { id: 'Fast', multiplier: 0.2, enabled: true },
  ],
};

function makeRequest(overrides: Loose = {}) {
  return {
    channel: 'hub_mcp' as const,
    tool: 'delegate_heavy_subagent',
    estimatedTokens: 100,
    now: NOW,
    workbuddyModels,
    ...overrides,
  } as any;
}

const keys = (nodes: Array<{ nodeKey: string }>): string[] => nodes.map((n) => n.nodeKey);

describe('delegate_heavy_subagent pinOrder chain convergence', () => {
  it('orders primary WB active (1.0x) > secondary WB active > cheap_workhorse lowcost and dedupes nodeKey', () => {
    const result = resolveRoutingPlan(makeRequest(), makeState(), configs);

    expect(result.allowed).toBe(true);
    expect(result.scope).toMatchObject({
      source: 'subagent_default',
      strategy: 'workbuddy_or_workhorse',
      target: 'workbuddy',
      tierId: 'cheap_workhorse',
    });
    expect(result.decisionMeta).toMatchObject({
      allowed: true,
      providerId: 'workbuddy-cn',
      modelId: 'workbuddy-default',
      target: 'workbuddy',
      tier: 'cheap_workhorse',
      scopeSource: 'subagent_default',
      reason: 'WorkBuddy default model',
      displayBadge: '🤖 workbuddy-cn/workbuddy-default',
    });

    expect(keys(result.candidates)).toEqual([
      'workbuddy-cn:workbuddy-default',
      'workbuddy-intl:workbuddy-default',
      'workbuddy-cn:Fast',
    ]);
    expect(result.candidates.map((node) => node.pinOrder)).toEqual([0, 1, 2]);
    expect(result.candidates.map((node) => node.nativeCost)).toEqual([1.0, 1.0, 0.2]);

    // Active CN model also appears later in the cheap_workhorse chain; nodeKey dedupe keeps pinOrder 0.
    const primary = result.candidates.filter(
      (node) => node.nodeKey === 'workbuddy-cn:workbuddy-default',
    );
    expect(primary).toHaveLength(1);
    expect(primary[0]).toMatchObject({ pinOrder: 0, chainIndex: 0 });
  });

  it('never lets another source 48h expiring credits overtake the primary active source', () => {
    const state = makeState({
      workbuddySources: {
        'workbuddy-cn': wbSource(),
        'workbuddy-intl': wbSource({ expiringSoon: [{ amount: 25, daysLeft: 1 }] }),
      },
    });

    const result = resolveRoutingPlan(makeRequest(), state, configs);

    expect(result.allowed).toBe(true);
    expect(keys(result.candidates)).toEqual([
      'workbuddy-cn:workbuddy-default',
      'workbuddy-intl:workbuddy-default',
      'workbuddy-cn:Fast',
    ]);
    expect(result.candidates[0]).toMatchObject({
      nodeKey: 'workbuddy-cn:workbuddy-default',
      pinOrder: 0,
      bucket: 2,
      expiringSoon: false,
    });
    expect(result.candidates[1]).toMatchObject({
      nodeKey: 'workbuddy-intl:workbuddy-default',
      pinOrder: 1,
      bucket: 1,
      expiringSoon: true,
    });
    expect(result.candidates[2]).toMatchObject({
      nodeKey: 'workbuddy-cn:Fast',
      pinOrder: 2,
      bucket: 2,
      nativeCost: 0.2,
    });
    expect(result.decisionMeta.providerId).toBe('workbuddy-cn');
    expect(result.decisionMeta.modelId).toBe('workbuddy-default');
  });
});

describe('native policy/router convergence — WorkBuddy CLI lock compatibility', () => {
  const nativeConfigs = {
    ...configs,
    tiers: {
      ...configs.tiers,
      tiers: {
        ...configs.tiers.tiers,
        cheap_workhorse: {
          ...configs.tiers.tiers.cheap_workhorse,
          chain: ['deepseek:deepseek-chat'],
        },
      },
    },
  } as any;

  const nativeModels = [
    {
      name: 'ds-chat',
      displayName: 'ds-chat',
      description: '',
      provider: 'deepseek',
      apiKey: '',
      apiUrl: 'https://api.deepseek.com/v1/chat/completions',
      externalModelName: 'deepseek-chat',
    },
  ] as any;

  const locked = (target: string): HubState =>
    makeState({ routing: { allowAgentPickEngine: false, lockedTarget: target } });

  const cliLockReason = (target: string) =>
    `Routing locked to CLI source (${target}); use delegate_heavy_subagent instead.`;

  it('allows legacy workbuddy_cli as cheap_workhorse without warning (policy + router)', () => {
    const state = locked('workbuddy_cli');

    const policy = evaluateNativeSubagentPolicy(state, 'inherit', nativeConfigs);
    expect(policy).toEqual({ allowed: true, resolvedTarget: 'cheap_workhorse' });
    expect(policy.warning).toBeUndefined();

    const router = resolveNativeSubagentToCustomModel({
      state,
      configs: nativeConfigs,
      customModels: nativeModels,
      selector: 'inherit',
      nowMs: NOW,
    });
    expect(router).toEqual({
      allowed: true,
      modelName: 'ds-chat',
      resolvedTarget: 'cheap_workhorse',
      source: 'hub_lock',
    });
    expect(router.warning).toBeUndefined();
  });

  it.each(['workbuddy-cn', 'workbuddy-intl', 'workbuddy:active', 'workbuddy-cn:Fast'])(
    'blocks direct CLI-source lock %s with policy_block CLI-lock message',
    (target) => {
      const state = locked(target);
      const reason = cliLockReason(target);

      expect(evaluateNativeSubagentPolicy(state, 'inherit', nativeConfigs)).toEqual({
        allowed: false,
        reason,
        resolvedTarget: target,
      });

      expect(
        resolveNativeSubagentToCustomModel({
          state,
          configs: nativeConfigs,
          customModels: nativeModels,
          selector: 'inherit',
          nowMs: NOW,
        }),
      ).toEqual({
        allowed: false,
        reason,
        resolvedTarget: target,
        source: 'policy_block',
      });
    },
  );
});

describe('cliReady=false fallback and CLI_NOT_CONFIGURED convergence', () => {
  const mixedConfigs = {
    ...configs,
    tiers: {
      ...configs.tiers,
      tiers: {
        ...configs.tiers.tiers,
        cheap_workhorse: {
          ...configs.tiers.tiers.cheap_workhorse,
          chain: ['workbuddy-cn:Fast', 'deepseek:deepseek-chat'],
        },
      },
    },
  } as any;

  it('skips CLI source with cli_not_configured when cliReady=false and falls back to the API candidate', () => {
    const result = resolveRoutingPlan(
      makeRequest({ tier: 'cheap_workhorse', cliReady: false }),
      makeState(),
      mixedConfigs,
    );

    expect(result.allowed).toBe(true);
    expect(result.candidates.map((node) => node.nodeKey)).toEqual(['deepseek:deepseek-chat']);
    expect(result.decisionMeta.providerId).toBe('deepseek');
    expect(result.decisionMeta.modelId).toBe('deepseek-chat');
    expect(result.decisionMeta.skipped).toContainEqual({
      nodeKey: 'workbuddy-cn:Fast',
      reason: 'cli_not_configured',
    });
  });

  it('rejects an explicit single CLI target with CLI_NOT_CONFIGURED when cliReady=false', () => {
    const result = resolveRoutingPlan(
      makeRequest({ tier: 'workbuddy-cn', cliReady: false }),
      makeState(),
      mixedConfigs,
    );

    expect(result.allowed).toBe(false);
    expect(result.candidates).toEqual([]);
    expect(result.decisionMeta.rejectedCode).toBe('CLI_NOT_CONFIGURED');
    expect(result.decisionMeta.skipped.some((entry) => entry.reason === 'cli_not_configured')).toBe(
      true,
    );
  });
});

describe('TaskManager CLI_NOT_CONFIGURED convergence', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  function makeTempDir(prefix = 'agy-step3c-conv-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function seedWorkbuddyConfigs(dataDir: string): void {
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const provider: ProviderConfig = {
      id: 'workbuddy',
      label: 'WorkBuddy CLI',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      models: [
        { id: 'workbuddy-default', context_window: 200000 },
        { id: 'workbuddy-deep', context_window: 200000 },
      ],
    };
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({ version: 1, providers: [provider] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          workbuddy_cli: {
            label: 'WorkBuddy CLI',
            chain: ['workbuddy:active'],
            fallback_on: ['error'],
            timeout_ms: 45_000,
          },
        },
      }),
      'utf8',
    );
  }

  it('maps rejected CLI plan to TaskManagerError CLI_NOT_CONFIGURED 409 with skipped_candidates', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({
      dataDir,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
    });
    store.setWorkbuddyConfig({ auth: { state: 'unverified_local', verifiedAt: null } });
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    const tasks = new TaskManager({ store, quota, cliReady: false });

    await expect(
      tasks.runDelegate({ prompt: 'review code', tier: 'workbuddy_cli' }),
    ).rejects.toMatchObject({
      name: 'TaskManagerError',
      code: 'CLI_NOT_CONFIGURED',
      status: 409,
      details: expect.objectContaining({
        skipped_candidates: expect.arrayContaining([
          expect.stringContaining('cli_not_configured'),
        ]),
      }),
    });
    expect(TaskManagerError).toBeDefined();
  });

  it('returns TaskManagerError for a rejected no-candidates plan and never spawns the CLI', async () => {
    const dataDir = makeTempDir();
    seedWorkbuddyConfigs(dataDir);
    const store = new HubStateStore({
      dataDir,
      watch: false,
      cliReady: true,
      env: {} as NodeJS.ProcessEnv,
    });
    store.setProviderDisabled('workbuddy', true);
    store.setProviderDisabled('workbuddy-cn', true);
    store.setProviderDisabled('workbuddy-intl', true);
    const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
    const runCliTask = vi.fn();
    const tasks = new TaskManager({
      store,
      quota,
      cliReady: true,
      runCliTask: runCliTask as never,
    });

    await expect(
      tasks.runDelegate({ prompt: 'review code', tier: 'workbuddy_cli' }),
    ).rejects.toMatchObject({
      name: 'TaskManagerError',
      code: 'NO_CANDIDATES',
    });
    expect(runCliTask).not.toHaveBeenCalled();
  });
});

describe('native broad tier fallback convergence', () => {
  const nativeConfigs = {
    ...configs,
    tiers: {
      ...configs.tiers,
      tiers: {
        ...configs.tiers.tiers,
        cheap_workhorse: {
          ...configs.tiers.tiers.cheap_workhorse,
          chain: ['deepseek:deepseek-chat'],
        },
      },
    },
  } as any;

  const locked = (target: string): HubState =>
    makeState({ routing: { allowAgentPickEngine: false, lockedTarget: target } });

  const resolve = (state: HubState, extra: Loose = {}) =>
    resolveNativeSubagentToCustomModel({
      state,
      configs: nativeConfigs,
      customModels: [],
      selector: 'inherit',
      nowMs: NOW,
      ...extra,
    });

  it('passes through with warning by default when no API custom model matches', () => {
    expect(resolve(locked('workbuddy_cli'))).toEqual({
      allowed: true,
      source: 'passthrough',
      resolvedTarget: 'cheap_workhorse',
      warning: 'No API custom model matched cheap_workhorse; passing through to native subagent.',
    });
  });

  it('blocks when state.routing.nativeTierFallbackMode=block', () => {
    const state = makeState({
      routing: {
        allowAgentPickEngine: false,
        lockedTarget: 'workbuddy_cli',
        nativeTierFallbackMode: 'block',
      },
    });
    expect(resolve(state)).toEqual({
      allowed: false,
      source: 'policy_block',
      resolvedTarget: 'cheap_workhorse',
      reason: 'Native tier fallback blocked for cheap_workhorse; no API custom model matched.',
    });
  });

  it('request nativeTierFallbackMode override beats state in both directions', () => {
    const blockedState = makeState({
      routing: {
        allowAgentPickEngine: false,
        lockedTarget: 'workbuddy_cli',
        nativeTierFallbackMode: 'block',
      },
    });
    expect(
      resolve(blockedState, { nativeTierFallbackMode: 'passthrough_with_warning' }),
    ).toEqual({
      allowed: true,
      source: 'passthrough',
      resolvedTarget: 'cheap_workhorse',
      warning: 'No API custom model matched cheap_workhorse; passing through to native subagent.',
    });

    const passthroughState = makeState({
      routing: {
        allowAgentPickEngine: false,
        lockedTarget: 'workbuddy_cli',
        nativeTierFallbackMode: 'passthrough_with_warning',
      },
    });
    expect(resolve(passthroughState, { nativeTierFallbackMode: 'block' })).toEqual({
      allowed: false,
      source: 'policy_block',
      resolvedTarget: 'cheap_workhorse',
      reason: 'Native tier fallback blocked for cheap_workhorse; no API custom model matched.',
    });
  });
});

describe('migrated subagentDefaults and override precedence', () => {
  const nativeRequest = (extra: Loose = {}) =>
    ({
      channel: 'native_subagent',
      selector: 'research',
      subagentKey: 'research',
      estimatedTokens: 0,
      cliReady: true,
      now: NOW,
      ...extra,
    }) as any;

  it('honors subagentDefaults free_then_cheap for native research', () => {
    const state = makeState({
      subagentDefaults: { research: { strategy: 'free_then_cheap' } },
    });
    const result = resolveRoutingPlan(nativeRequest(), state, configs);
    expect(result.scope).toMatchObject({
      source: 'subagent_default',
      strategy: 'free_then_cheap',
      target: 'free_then_cheap',
      tierId: 'free_then_cheap',
    });
    expect(result.decisionMeta.scopeSource).toBe('subagent_default');
  });

  it('honors subagentDefaults for MCP offload_fast_task', () => {
    const sameState = makeState({
      subagentDefaults: { research: { strategy: 'free_then_cheap' } },
    });
    const inherited = resolveRoutingPlan(
      makeRequest({ tool: 'offload_fast_task' }),
      sameState,
      configs,
    );
    expect(inherited.scope).toMatchObject({
      source: 'subagent_default',
      strategy: 'free_then_cheap',
      target: 'free_then_cheap',
      tierId: 'free_then_cheap',
    });
    expect(inherited.decisionMeta.scopeSource).toBe('subagent_default');

    const explicitDefaultState = makeState({
      subagentDefaults: { offload_fast_task: { strategy: 'cheap_workhorse' } },
    });
    const overridden = resolveRoutingPlan(
      makeRequest({ tool: 'offload_fast_task' }),
      explicitDefaultState,
      configs,
    );
    expect(overridden.scope).toMatchObject({
      source: 'subagent_default',
      strategy: 'cheap_workhorse',
      target: 'cheap_workhorse',
      tierId: 'cheap_workhorse',
    });
    expect(overridden.decisionMeta.scopeSource).toBe('subagent_default');
  });

  it('explicit tier/engine produces agent_explicit and does not use subagentDefaults', () => {
    const state = makeState({
      subagentDefaults: { research: { strategy: 'free_then_cheap' } },
    });

    const tierResult = resolveRoutingPlan(nativeRequest({ tier: 'free_first' }), state, configs);
    expect(tierResult.scope).toMatchObject({
      source: 'agent_explicit',
      strategy: 'free_first',
      target: 'free_first',
      tierId: 'free_first',
    });
    expect(tierResult.decisionMeta.scopeSource).toBe('agent_explicit');

    const engineResult = resolveRoutingPlan(nativeRequest({ engine: 'deepseek' }), state, configs);
    expect(engineResult.scope).toMatchObject({
      source: 'agent_explicit',
      strategy: 'single_target',
      target: 'deepseek',
    });
    expect(engineResult.decisionMeta.scopeSource).toBe('agent_explicit');
  });

  it('subagentOverrides lock/fixed wins over subagentDefaults with subagent_lock source', () => {
    const nativeState = makeState({
      subagentDefaults: { research: { strategy: 'free_then_cheap' } },
      subagentOverrides: { research: { mode: 'fixed', target: 'workbuddy-intl' } },
    });
    const nativeResult = resolveRoutingPlan(nativeRequest(), nativeState, configs);
    expect(nativeResult.scope).toMatchObject({
      source: 'subagent_lock',
      strategy: 'single_target',
      target: 'workbuddy-intl',
      isExplicitLock: true,
    });
    expect(nativeResult.decisionMeta.scopeSource).toBe('subagent_lock');

    const mcpState = makeState({
      subagentDefaults: { offload_fast_task: { strategy: 'free_then_cheap' } },
      subagentOverrides: { offload_fast_task: { mode: 'lock', target: 'deepseek' } },
    });
    const mcpResult = resolveRoutingPlan(
      makeRequest({ tool: 'offload_fast_task' }),
      mcpState,
      configs,
    );
    expect(mcpResult.scope).toMatchObject({
      source: 'subagent_lock',
      strategy: 'single_target',
      target: 'deepseek',
      isExplicitLock: true,
    });
    expect(mcpResult.decisionMeta.scopeSource).toBe('subagent_lock');
  });

  it('openrouter_free stays independent and stale providerPriority order entries diagnose without dropping', () => {
    const order = ['openrouter_free', 'ghost', 'openrouter'];
    const diag = diagnoseProviderPriority(
      { enabled: true, order },
      ['openrouter_free', 'openrouter'],
      ['openrouter'],
    );
    expect(diag.activeOrderIds).toEqual(['openrouter_free']);
    expect(diag.disabledOrderIds).toEqual(['openrouter']);
    expect(diag.staleOrderIds).toEqual(['ghost']);
    expect(diag.matchingCount).toBe(2);

    const priorityConfigs = {
      ...configs,
      providers: {
        ...configs.providers,
        providers: [
          ...configs.providers.providers,
          { id: 'openrouter', label: 'OpenRouter', driver: 'api_agent', quota_driver: 'balance_api', api_format: 'openai', base_url: 'https://openrouter.ai/api/v1', models: [] },
          { id: 'openrouter_free', label: 'OpenRouter Free', driver: 'api_agent', quota_driver: 'balance_api', api_format: 'openai', base_url: 'https://openrouter.ai/api/v1', models: [] },
        ],
      },
    } as any;
    const state = makeState({
      providerPriority: { enabled: true, order },
      disabledProviders: ['openrouter'],
    });
    const status = getProviderPriorityEffectiveStatus(state, priorityConfigs);
    expect(status.active).toBe(true);
    expect(status.state).toBe('active');
    expect(status.orderIds).toEqual(order);
    expect(status.effectiveOrderIds).toEqual(['openrouter_free']);
    expect(status.staleOrderIds).toEqual(['ghost']);
    expect(status.disabledOrderIds).toEqual(['openrouter']);
  });
});
