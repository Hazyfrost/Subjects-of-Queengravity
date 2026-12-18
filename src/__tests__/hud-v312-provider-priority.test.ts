import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubStateStore } from '../hub/stateStore';
import {
  applyProviderPriorityOrder,
  applyProviderPriorityToChain,
  rankFreeThenCheapCandidates,
} from '../hub/costRouter';
import { selectCandidates } from '../hub/fallbackRouter';
import type { HubState, ProvidersConfigFile, TiersConfigFile } from '../hub/types';
import { renderOverviewPanel } from '../hud/overviewPanel';
import type { HubPublicSnapshot } from '../hud/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-priority-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeConfigs(): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return {
    providers: {
      version: 1,
      providers: [
        {
          id: 'openrouter',
          label: 'OpenRouter',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          models: [
            {
              id: 'free-model',
              label: 'Free Model',
              context_window: 128000,
              input_cost_per_1m: 0,
              output_cost_per_1m: 0,
            },
          ],
        },
        {
          id: 'deepseek',
          label: 'DeepSeek',
          driver: 'api_agent',
          quota_driver: 'balance',
          models: [
            {
              id: 'deepseek-chat',
              label: 'DeepSeek Chat',
              context_window: 128000,
              input_cost_per_1m: 0.27,
              output_cost_per_1m: 1.1,
            },
          ],
        },
        {
          id: 'ollama',
          label: 'Ollama',
          driver: 'api_agent',
          quota_driver: 'none',
          models: [
            {
              id: 'llama3',
              label: 'Llama 3',
              context_window: 64000,
              input_cost_per_1m: 0,
              output_cost_per_1m: 0,
            },
          ],
        },
      ],
    },
    tiers: {
      version: 1,
      tiers: {
        free_first: {
          chain: ['openrouter:free-model', 'ollama:llama3', 'deepseek:deepseek-chat'],
          fallback_on: ['rate_limit', 'server_error'],
        },
        cheap_workhorse: {
          chain: ['deepseek:deepseek-chat', 'openrouter:free-model', 'ollama:llama3'],
          fallback_on: ['rate_limit', 'server_error'],
        },
      },
    },
  };
}

function makeBaseState(providerPriority?: HubState['providerPriority']): HubState {
  return {
    version: 1,
    updatedAt: new Date(1_700_000_000_000).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 10 },
    workbuddy: {
      enabled: false,
      edition: 'cn',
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
    ui: { pinnedSlots: ['deepseek'] },
    subagentOverrides: {},
    disabledProviders: [],
    providerPriority: providerPriority ?? { enabled: false, order: [] },
  };
}

describe('Subagents Provider Priority Order', () => {
  it('persists and deduplicates providerPriority in HubStateStore', () => {
    const dataDir = makeTempDir();
    const store = new HubStateStore({ dataDir });
    expect(store.getState().providerPriority).toEqual({ enabled: false, order: [] });

    const updated = store.setProviderPriority({
      enabled: true,
      order: ['  deepseek ', 'ollama', 'deepseek', '', '  ', 'openrouter'],
    });
    expect(updated.providerPriority).toEqual({
      enabled: true,
      order: ['deepseek', 'ollama', 'openrouter'],
    });
    store.flush();

    // Reload from disk to verify persistence.
    const reloaded = new HubStateStore({ dataDir });
    expect(reloaded.getState().providerPriority).toEqual({
      enabled: true,
      order: ['deepseek', 'ollama', 'openrouter'],
    });

    // Toggling enabled preserves order.
    const toggledOff = reloaded.setProviderPriority({ enabled: false });
    expect(toggledOff.providerPriority).toEqual({
      enabled: false,
      order: ['deepseek', 'ollama', 'openrouter'],
    });
  });

  it('canonicalizes and expands legacy WorkBuddy priority aliases in place while deduping', () => {
    const dataDir = makeTempDir();
    const store = new HubStateStore({ dataDir });
    const expanded = store.setProviderPriority({
      enabled: true,
      order: [' workbuddy ', 'ollama', 'deepseek', 'workbuddy_cli', 'wb-cn', 'cn', 'wb-intl', 'intl', 'openrouter'],
    });
    expect(expanded.providerPriority.order).toEqual([
      'workbuddy-cn',
      'workbuddy-intl',
      'ollama',
      'deepseek',
      'openrouter',
    ]);

    // Live legacy order expands to CN, INTL, ollama, deepseek, openrouter.
    const live = store.setProviderPriority({
      enabled: true,
      order: ['workbuddy', 'ollama', 'deepseek', 'openrouter'],
    });
    expect(live.providerPriority.order).toEqual([
      'workbuddy-cn',
      'workbuddy-intl',
      'ollama',
      'deepseek',
      'openrouter',
    ]);
    store.flush();

    const reloaded = new HubStateStore({ dataDir });
    expect(reloaded.getState().providerPriority.order).toEqual([
      'workbuddy-cn',
      'workbuddy-intl',
      'ollama',
      'deepseek',
      'openrouter',
    ]);
  });

  it('reorders candidates and chains when enabled, and leaves unchanged when disabled', () => {
    const items = [{ provider: 'openrouter' }, { provider: 'deepseek' }, { provider: 'ollama' }];
    expect(
      applyProviderPriorityOrder(items, { enabled: false, order: ['ollama', 'deepseek'] }).map(
        (i) => i.provider,
      ),
    ).toEqual(['openrouter', 'deepseek', 'ollama']);
    expect(
      applyProviderPriorityOrder(items, { enabled: true, order: ['ollama', 'deepseek'] }).map(
        (i) => i.provider,
      ),
    ).toEqual(['ollama', 'deepseek', 'openrouter']);

    const chain = ['openrouter:free-model', 'deepseek:deepseek-chat', 'ollama:llama3'];
    expect(
      applyProviderPriorityToChain(chain, { enabled: true, order: ['ollama', 'deepseek'] }),
    ).toEqual(['ollama:llama3', 'deepseek:deepseek-chat', 'openrouter:free-model']);
    expect(
      applyProviderPriorityToChain(chain, { enabled: false, order: ['ollama', 'deepseek'] }),
    ).toEqual(chain);

    const configs = makeConfigs();
    const visibleProviderIds = new Set(['openrouter', 'deepseek', 'ollama']);

    // costRouter: disabled -> default free-then-cheap order (not ollama-first).
    const rankedDefault = rankFreeThenCheapCandidates({
      state: makeBaseState({ enabled: false, order: ['ollama', 'openrouter'] }),
      configs,
      visibleProviderIds,
      estimatedTokens: 1000,
    });
    expect(rankedDefault.map((c) => c.provider.id)[0]).not.toBe('ollama');

    // costRouter: enabled -> ollama first, then openrouter, then deepseek.
    const rankedPriority = rankFreeThenCheapCandidates({
      state: makeBaseState({ enabled: true, order: ['ollama', 'openrouter'] }),
      configs,
      visibleProviderIds,
      estimatedTokens: 1000,
    });
    expect(rankedPriority.map((c) => c.provider.id)).toEqual(['ollama', 'openrouter', 'deepseek']);

    // fallbackRouter: enabled -> free_first guarantees free entries precede paid
    // entries; provider priority only orders within the free group and within the
    // paid group (here ollama+openrouter are free, deepseek is paid).
    const selectedPriority = selectCandidates({
      target: 'tier:free_first',
      state: makeBaseState({ enabled: true, order: ['ollama', 'deepseek'] }),
      configs,
      visibleProviderIds,
      estimatedTokens: 1000,
    });
    expect(selectedPriority.map((c) => c.provider.id)).toEqual(['ollama', 'openrouter', 'deepseek']);

    // fallbackRouter: disabled -> original tier chain order.
    const selectedDefault = selectCandidates({
      target: 'tier:free_first',
      state: makeBaseState({ enabled: false, order: ['ollama', 'deepseek'] }),
      configs,
      visibleProviderIds,
      estimatedTokens: 1000,
    });
    expect(selectedDefault.map((c) => c.provider.id)).toEqual(['openrouter', 'ollama', 'deepseek']);
  });

  it('keeps free openrouter_free/google_gemini ahead of paid deepseek under real provider priority', () => {
    const freeChainConfigs: { providers: ProvidersConfigFile; tiers: TiersConfigFile } = {
      providers: {
        version: 1,
        providers: [
          {
            id: 'workbuddy',
            label: 'WorkBuddy',
            driver: 'cli_subagent',
            quota_driver: 'local_ledger',
            models: [],
          },
          {
            id: 'ollama',
            label: 'Ollama',
            driver: 'api_agent',
            quota_driver: 'none',
            category: 'local',
            models: [
              { id: 'llama3', label: 'Llama 3', context_window: 64000, price_per_1m_in: 0, price_per_1m_out: 0 },
            ],
          },
          {
            id: 'deepseek',
            label: 'DeepSeek',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            models: [
              { id: 'deepseek-chat', label: 'DeepSeek Chat', context_window: 128000, price_per_1m_in: 0.27, price_per_1m_out: 1.1 },
            ],
          },
          {
            id: 'openrouter_free',
            label: 'OpenRouter Free',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            models: [{ id: 'qwen-free', label: 'Qwen Free', context_window: 65536, is_free: true }],
          },
          {
            id: 'google_gemini',
            label: 'Google Gemini',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            models: [{ id: 'gemini-free', label: 'Gemini Free', context_window: 1048576, is_free: true }],
          },
        ],
      },
      tiers: {
        version: 1,
        tiers: {
          free_first: {
            chain: [
              'deepseek:deepseek-chat',
              'openrouter_free:qwen-free',
              'google_gemini:gemini-free',
              'workbuddy:free',
              'ollama:llama3',
            ],
            fallback_on: ['rate_limit', 'server_error'],
          },
          cheap_workhorse: {
            chain: ['deepseek:deepseek-chat', 'ollama:llama3'],
            fallback_on: ['rate_limit', 'server_error'],
          },
        },
      },
    };
    const state = makeBaseState({ enabled: true, order: ['workbuddy', 'ollama', 'deepseek', 'openrouter'] });
    const visibleProviderIds = new Set(['workbuddy', 'ollama', 'deepseek', 'openrouter_free', 'google_gemini']);

    const ranked = rankFreeThenCheapCandidates({
      state,
      configs: freeChainConfigs,
      visibleProviderIds,
      estimatedTokens: 1000,
    });
    const rankedIds = ranked.map((c) => c.provider.id);
    expect(rankedIds[0]).toBe('workbuddy');
    expect(rankedIds.indexOf('openrouter_free')).toBeLessThan(rankedIds.indexOf('deepseek'));
    expect(rankedIds.indexOf('google_gemini')).toBeLessThan(rankedIds.indexOf('deepseek'));
    expect(rankedIds[rankedIds.length - 1]).toBe('deepseek');

    const selected = selectCandidates({
      target: 'tier:free_first',
      state,
      configs: freeChainConfigs,
      visibleProviderIds,
      estimatedTokens: 1000,
    });
    const selectedIds = selected.map((c) => c.provider.id);
    expect(selectedIds[0]).toBe('workbuddy');
    expect(selectedIds.indexOf('openrouter_free')).toBeLessThan(selectedIds.indexOf('deepseek'));
    expect(selectedIds.indexOf('google_gemini')).toBeLessThan(selectedIds.indexOf('deepseek'));
    expect(selectedIds[selectedIds.length - 1]).toBe('deepseek');
  });

  it('renders Subagents Priority button below provider list and modal when open', () => {
    const snapshot: HubPublicSnapshot = {
      schemaVersion: 1,
      cliReady: false,
      state: makeBaseState({ enabled: true, order: ['ollama', 'deepseek'] }),
      providers: [
        {
          id: 'deepseek',
          label: 'DeepSeek',
          driver: 'api_agent',
          quota_driver: 'balance',
          configured: true,
          models: [],
          thinkingKinds: 'model_switch',
          hasApiKey: true,
        },
        {
          id: 'ollama',
          label: 'Ollama',
          driver: 'api_agent',
          quota_driver: 'none',
          configured: true,
          models: [],
          thinkingKinds: 'none',
          hasApiKey: false,
        },
      ],
      providerStats: {},
      activeSubagents: [],
    };

    const closedHtml = renderOverviewPanel({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: 1_700_000_000_000,
      selectedProviderId: 'overview',
      priorityModalOpen: false,
    });
    const listIdx = closedHtml.indexOf('agy-hub-prov-list');
    const btnIdx = closedHtml.indexOf('data-agy-hub-control="open-priority-modal"');
    expect(listIdx).toBeGreaterThan(-1);
    expect(btnIdx).toBeGreaterThan(listIdx);
    expect(closedHtml).toContain('Subagents Priority');
    expect(closedHtml).toContain('>On<');
    expect(closedHtml).not.toContain('agy-hub-priority-modal');

    const openHtml = renderOverviewPanel({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: 1_700_000_000_000,
      selectedProviderId: 'overview',
      priorityModalOpen: true,
    });
    expect(openHtml).toContain('agy-hub-priority-modal');
    expect(openHtml).toContain('data-agy-hub-control="priority-toggle"');
    expect(openHtml).toContain('aria-pressed="true"');
    expect(openHtml).toContain('data-agy-hub-control="priority-move-up"');
    expect(openHtml).toContain('data-agy-hub-control="priority-move-down"');
    expect(openHtml).toContain('data-agy-hub-control="priority-modal-close"');
    // Ollama is #1, DeepSeek is #2 according to saved order.
    expect(openHtml.indexOf('data-agy-hub-provider="ollama"')).toBeLessThan(
      openHtml.indexOf('data-agy-hub-provider="deepseek"'),
    );
  });
});
