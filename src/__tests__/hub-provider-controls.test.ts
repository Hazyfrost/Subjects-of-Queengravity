import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HubStateStore, isProviderDisabled } from '../hub/stateStore';
import { rankFreeThenCheapCandidates } from '../hub/costRouter';
import { selectCandidates } from '../hub/fallbackRouter';
import { evaluateNativeSubagentPolicy, evaluatePolicy } from '../hub/policyGuard';
import { resolveNativeSubagentToCustomModel, resolveTargetToCustomModel } from '../hub/nativeSubagentRouter';
import { getProviderLoginUrl, PROVIDER_LOGIN_URLS } from '../hub/iconResolver';
import type { ProvidersConfigFile, TiersConfigFile } from '../hub/types';
import type { CustomModel } from '../proxy';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-provider-controls-'));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_CONFIGS: { providers: ProvidersConfigFile; tiers: TiersConfigFile } = {
  providers: {
    version: 1,
    providers: [
      {
        id: 'openrouter_free',
        driver: 'api_agent',
        quota_driver: 'rate_limit',
        base_url: 'https://openrouter.ai/api/v1',
        models: [{ id: 'qwen-free', context_window: 65536, is_free: true }],
      },
      {
        id: 'deepseek',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        base_url: 'https://api.deepseek.com',
        models: [{ id: 'deepseek-chat', context_window: 131072, price_per_1m_in: 0.27, price_per_1m_out: 1.1 }],
      },
      {
        id: 'openai',
        driver: 'api_agent',
        quota_driver: 'local_ledger',
        base_url: 'https://api.openai.com/v1',
        models: [{ id: 'gpt-4o-mini', context_window: 128000, price_per_1m_in: 0.15, price_per_1m_out: 0.6 }],
      },
      {
        id: 'workbuddy',
        driver: 'cli_subagent',
        quota_driver: 'local_ledger',
        models: [{ id: 'workbuddy-default', context_window: 128000 }],
      },
    ],
  },
  tiers: {
    version: 1,
    tiers: {
      free_first: {
        label: 'Free First',
        chain: ['openrouter_free:qwen-free', 'deepseek:deepseek-chat', 'openai:gpt-4o-mini'],
        fallback_on: ['429', '503', 'timeout', 'quota_exhausted'],
      },
      cheap_workhorse: {
        label: 'Cheap Workhorse',
        chain: ['deepseek:deepseek-chat', 'openai:gpt-4o-mini'],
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

const CUSTOM_MODELS: CustomModel[] = [
  {
    name: 'models/deepseek-chat',
    displayName: 'DeepSeek Chat',
    provider: 'deepseek',
    apiUrl: 'https://api.deepseek.com/v1/chat/completions',
    externalModelName: 'deepseek-chat',
    enabled: true,
  },
  {
    name: 'models/gpt-4o-mini',
    displayName: 'GPT-4o Mini',
    provider: 'openai',
    apiUrl: 'https://api.openai.com/v1/chat/completions',
    externalModelName: 'gpt-4o-mini',
    enabled: true,
  },
];

describe('HubStateStore.setProviderDisabled', () => {
  it('maintains a deduplicated sorted list, persists atomically, and emits state changes', () => {
    const dir = makeTempDir();
    const store = new HubStateStore({ dataDir: dir });
    const events: string[][] = [];
    store.onStateChange((snap) => events.push([...(snap.state.disabledProviders ?? [])]));

    store.setProviderDisabled('openai', true);
    store.setProviderDisabled('deepseek', true);
    store.setProviderDisabled('openai', true); // duplicate
    expect(store.getState().disabledProviders).toEqual(['deepseek', 'openai']);
    expect(isProviderDisabled(store.getState(), 'deepseek')).toBe(true);
    expect(isProviderDisabled(store.getState(), 'workbuddy')).toBe(false);

    // Persisted across reload
    const reloaded = new HubStateStore({ dataDir: dir });
    expect(reloaded.getState().disabledProviders).toEqual(['deepseek', 'openai']);

    store.setProviderDisabled('deepseek', false);
    expect(store.getState().disabledProviders).toEqual(['openai']);
    expect(isProviderDisabled(store.getState(), 'deepseek')).toBe(false);
    expect(events.length).toBeGreaterThanOrEqual(4);

    store.dispose();
    reloaded.dispose();
  });
});

describe('disabledProviders enforcement across routers', () => {
  it('costRouter.rankFreeThenCheapCandidates skips disabled providers', () => {
    const store = new HubStateStore({ dataDir: makeTempDir() });
    store.setProviderDisabled('openrouter_free', true);
    store.setProviderDisabled('deepseek', true);

    const ranked = rankFreeThenCheapCandidates({
      state: store.getState(),
      configs: SAMPLE_CONFIGS,
      visibleProviderIds: new Set(['openrouter_free', 'deepseek', 'openai']),
      estimatedTokens: 1000,
    });
    expect(ranked.map((c) => c.provider.id)).toEqual(['openai']);
    store.dispose();
  });

  it('fallbackRouter.selectCandidates skips disabled providers', () => {
    const store = new HubStateStore({ dataDir: makeTempDir() });
    store.setProviderDisabled('deepseek', true);

    const candidates = selectCandidates({
      target: 'tier:cheap_workhorse',
      state: store.getState(),
      configs: SAMPLE_CONFIGS,
      visibleProviderIds: new Set(['deepseek', 'openai']),
      estimatedTokens: 1000,
    });
    expect(candidates.map((c) => c.provider.id)).toEqual(['openai']);
    store.dispose();
  });

  it('policyGuard.evaluatePolicy skips disabled providers in tiers/defaults and blocks explicit disabled targets', () => {
    const store = new HubStateStore({ dataDir: makeTempDir() });
    store.setWorkbuddyConfig({ auth: { state: 'unverified_local', verifiedAt: null } });
    store.setProviderDisabled('deepseek', true);

    // Default offload skips deepseek and picks workbuddy
    const defaultDecision = evaluatePolicy(store.getState(), SAMPLE_CONFIGS, {
      tool: 'offload_fast_task',
    });
    expect(defaultDecision.allowed).toBe(true);
    expect(defaultDecision.providerId).toBe('workbuddy');

    // Explicit engine=deepseek is blocked
    const explicitDecision = evaluatePolicy(store.getState(), SAMPLE_CONFIGS, {
      tool: 'offload_fast_task',
      engine: 'deepseek',
    });
    expect(explicitDecision.allowed).toBe(false);
    expect(explicitDecision.reason).toBe('Provider deepseek is disabled by user');

    // Locked to deepseek is blocked
    store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'deepseek' });
    const lockedDecision = evaluatePolicy(store.getState(), SAMPLE_CONFIGS, {
      tool: 'offload_fast_task',
    });
    expect(lockedDecision.allowed).toBe(false);
    expect(lockedDecision.reason).toBe('Provider deepseek is disabled by user');

    // Native subagent policy blocks disabled lockedTarget
    const nativeLocked = evaluateNativeSubagentPolicy(store.getState(), 'research');
    expect(nativeLocked.allowed).toBe(false);
    expect(nativeLocked.reason).toBe('Provider deepseek is disabled by user');

    store.dispose();
  });

  it('nativeSubagentRouter skips disabled candidates and blocks direct disabled selectors', () => {
    const store = new HubStateStore({ dataDir: makeTempDir() });
    store.setProviderDisabled('deepseek', true);

    // Direct target resolution returns undefined when provider is disabled
    const direct = resolveTargetToCustomModel('deepseek', {
      state: store.getState(),
      configs: SAMPLE_CONFIGS,
      customModels: CUSTOM_MODELS,
    });
    expect(direct).toBeUndefined();

    // Tier resolution skips disabled deepseek and picks openai
    const tierResolved = resolveTargetToCustomModel('tier:cheap_workhorse', {
      state: store.getState(),
      configs: SAMPLE_CONFIGS,
      customModels: CUSTOM_MODELS,
    });
    expect(tierResolved?.name).toBe('models/gpt-4o-mini');

    // resolveNativeSubagentToCustomModel blocks direct selector 'deepseek'
    const blocked = resolveNativeSubagentToCustomModel({
      state: store.getState(),
      configs: SAMPLE_CONFIGS,
      customModels: CUSTOM_MODELS,
      selector: 'deepseek',
    });
    expect(blocked).toMatchObject({
      allowed: false,
      reason: 'Provider deepseek is disabled by user',
      source: 'policy_block',
    });

    store.dispose();
  });
});

describe('getProviderLoginUrl & PROVIDER_LOGIN_URLS', () => {
  it('returns strict HTTPS official login URLs for all known providers and undefined for unknown', () => {
    const expectedIds = [
      'deepseek',
      'workbuddy',
      'openrouter',
      'openrouter_free',
      'google_gemini',
      'openai',
      'anthropic',
      'zhipu',
      'dashscope',
      'minimax',
      'ollama',
    ];
    for (const id of expectedIds) {
      const url = getProviderLoginUrl(id);
      expect(url, `missing URL for ${id}`).toBeDefined();
      expect(url!.startsWith('https://')).toBe(true);
      expect(PROVIDER_LOGIN_URLS[id]).toBe(url);
    }
    expect(getProviderLoginUrl('DEEPSEEK')).toBe('https://platform.deepseek.com/');
    expect(getProviderLoginUrl('unknown_provider')).toBeUndefined();
    expect(getProviderLoginUrl('')).toBeUndefined();
  });
});
