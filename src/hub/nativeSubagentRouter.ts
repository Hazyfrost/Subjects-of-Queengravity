/**
 * Native `invoke_subagent` → Hub routing bridge (Contract Native-Hub v1 §2).
 *
 * A native subagent selector may be a built-in Gemini tier (`inherit` / `flash`
 * / `pro` / `flash_lite`), a saved custom-model name, the `deepseek` alias, or a
 * Hub routing target (`auto`, `free_first`, `cheap_workhorse`,
 * `free_then_cheap`, `tier:<id>`, `<providerId>`, `<providerId>:<modelId>`).
 * This module resolves every one of those through the same policy guard,
 * routing lock, subagent overrides, and fallback router the Hub MCP tools use,
 * so HUD settings actually reach the IDE's native subagents.
 */
import type { CustomModel } from '../proxy';
import { isDeepseekModel } from '../proxy/deepseekMonitor';
import { resolveConfiguredSubagentModel } from '../proxy/subagentModels';
import { selectCandidates, type SelectOptions } from './fallbackRouter';
import {
  isWorkbuddySentinelEntry,
  parseWorkbuddyActiveEntry,
  parseWorkbuddySentinelEntry,
  type WorkbuddyRoutingModelsInput,
} from './costRouter';
import { resolveRoutingPlan, type RoutingScopeSource } from './routingPlan';
import { isProviderDisabled, normalizeLockedTarget, type HubState, type ProviderConfig, type ProvidersConfigFile, type TiersConfigFile } from './types';
import { isWorkbuddyProviderId, normalizeWorkbuddySourceId } from './workbuddyProfiles';

export interface NativeSubagentResolveInput {
  state: HubState;
  configs: { providers: ProvidersConfigFile; tiers: TiersConfigFile };
  customModels: CustomModel[];
  selector: string;
  typeName?: string;
  role?: string;
  preferredDeepseek?: string | null;
  nowMs?: number;
  /** Live WorkBuddy routing metadata (per-source map or legacy snapshot). */
  workbuddyModels?: WorkbuddyRoutingModelsInput;
  /** Override for the broad-tier fallback when no API custom model matched. */
  nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
}

export interface NativeSubagentResolveResult {
  allowed: boolean;
  reason?: string;
  modelName?: string;
  resolvedTarget?: string;
  source: 'policy_block' | 'hub_lock' | 'hub_override' | 'hub_target' | 'custom_model' | 'passthrough';
  /** Set when an explicit HUD lock overrides an exhausted free-quota stoploss. */
  warning?: string;
}

/** The IDE's fixed Gemini tiers, mirrored from `proxy/subagentRouting`. */
const BUILTIN_TIERS = new Set(['inherit', 'flash_lite', 'flash', 'pro']);

/** Routing strategies that expand into a broad candidate pool. */
const BROAD_ROUTING_STRATEGIES = new Set([
  'free_first',
  'free_then_cheap',
  'cheap_workhorse',
  'custom_tier',
  'workbuddy_or_workhorse',
]);

/** Bare selectors that always mean "let the Hub pick", never a model name. */
const HUB_TARGET_ALIASES = new Set([
  'auto',
  'free_first',
  'cheap_workhorse',
  'free_then_cheap',
  'workbuddy_cli',
  'workbuddy',
  'workbuddy-cn',
  'workbuddy-intl',
  'workbuddy:active',
  'workbuddy-cn:active',
  'workbuddy-intl:active',
]);

/**
 * API paths a saved custom-model URL may append to its provider base URL.
 * The bare method tails come first so a version segment the provider base
 * already carries (`https://openrouter.ai/api/v1`) survives normalization;
 * the `/v1/...` forms remain for URLs that only expose the versioned tail.
 */
const ENDPOINT_SUFFIXES = ['/chat/completions', '/messages', '/v1/chat/completions', '/v1/messages'];

type CustomModelWithEndpoint = CustomModel & { endpoint?: string };

/** A saved custom model's endpoint: an explicit `endpoint` wins over `apiUrl`. */
function customModelEndpoint(model: CustomModel): string {
  const entry = model as CustomModelWithEndpoint;
  if (typeof entry.endpoint === 'string' && entry.endpoint.trim()) return entry.endpoint;
  return typeof model.apiUrl === 'string' ? model.apiUrl : '';
}

/**
 * Trim a trailing slash and any API path so `base_url` and a saved custom-model
 * URL compare on the same origin/prefix (`https://api.deepseek.com`).
 */
export function normalizeHubEndpoint(url: string | undefined | null): string {
  let value = typeof url === 'string' ? url.trim() : '';
  if (!value) return '';
  value = value.replace(/\/+$/, '');
  for (const suffix of ENDPOINT_SUFFIXES) {
    if (value.endsWith(suffix)) {
      value = value.slice(0, value.length - suffix.length).replace(/\/+$/, '');
      break;
    }
  }
  return value;
}

function enabledCustomModels(customModels: CustomModel[]): CustomModel[] {
  return (customModels || []).filter((model) => Boolean(model) && model.enabled !== false);
}

function matchesModelName(model: CustomModel, modelId: string): boolean {
  if (!modelId) return false;
  return (
    model.externalModelName === modelId || model.name === modelId || model.name === `models/${modelId}`
  );
}

function nameCarriesModelId(model: CustomModel, modelId: string): boolean {
  if (!modelId) return false;
  const external = typeof model.externalModelName === 'string' ? model.externalModelName : '';
  return external.includes(modelId) || (typeof model.name === 'string' && model.name.includes(modelId));
}

function matchesProviderEndpoint(model: CustomModel, normalizedBaseUrl: string): boolean {
  if (!normalizedBaseUrl) return false;
  const endpoint = normalizeHubEndpoint(customModelEndpoint(model));
  return Boolean(endpoint) && endpoint.startsWith(normalizedBaseUrl);
}

/** Provider id the Hub derives for a saved custom model (`provider`, else API host). */
function customModelProviderId(model: CustomModel): string {
  const raw = typeof model.provider === 'string' ? model.provider.trim().toLowerCase() : '';
  if (raw) return raw;
  const url = typeof model.apiUrl === 'string' ? model.apiUrl.trim().toLowerCase() : '';
  if (!url) return '';
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host.split('.')[0] || '';
  } catch {
    return '';
  }
}

function findDisabledAliasForSource(state: HubState, sourceId: string): string | undefined {
  const canonical = normalizeWorkbuddySourceId(sourceId);
  if (!canonical) return undefined;
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  if (disabled.includes(canonical)) return canonical;
  return disabled.find(
    (id): id is string => typeof id === 'string' && normalizeWorkbuddySourceId(id) === canonical,
  );
}

function isWorkbuddySelectorDisabled(state: HubState, providerId: string): boolean {
  if (!providerId) return false;
  if (isProviderDisabled(state, providerId)) return true;
  const sourceId = normalizeWorkbuddySourceId(providerId);
  if (!sourceId) return false;
  if (isProviderDisabled(state, sourceId)) return true;
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  return disabled.some(
    (id) => typeof id === 'string' && normalizeWorkbuddySourceId(id) === sourceId,
  );
}

function disabledWorkbuddySelector(state: HubState, selector: string): string | undefined {
  const trimmed = (selector || '').trim();
  if (!trimmed) return undefined;
  const sentinel = parseWorkbuddySentinelEntry(trimmed);
  if (sentinel) {
    const allDisabled = sentinel.sourceIds.every((sourceId) => isWorkbuddySelectorDisabled(state, sourceId));
    if (!allDisabled) return undefined;
    const first = sentinel.sourceIds[0] ?? 'workbuddy-cn';
    return findDisabledAliasForSource(state, first) ?? first;
  }
  const active = parseWorkbuddyActiveEntry(trimmed);
  if (active) {
    const allDisabled = active.sourceIds.every((sourceId) => isWorkbuddySelectorDisabled(state, sourceId));
    if (!allDisabled) return undefined;
    const first = active.sourceIds[0] ?? 'workbuddy-cn';
    return findDisabledAliasForSource(state, first) ?? first;
  }
  const colon = trimmed.indexOf(':');
  const prefix = (colon > 0 ? trimmed.slice(0, colon) : trimmed).trim();
  if (colon <= 0 && prefix.toLowerCase() === 'workbuddy_cli') {
    if (!isWorkbuddySelectorDisabled(state, 'workbuddy')) return undefined;
    return findDisabledAliasForSource(state, 'workbuddy-cn') ?? 'workbuddy';
  }
  const sourceId = normalizeWorkbuddySourceId(prefix);
  if (!sourceId) return undefined;
  if (!isWorkbuddySelectorDisabled(state, sourceId)) return undefined;
  return findDisabledAliasForSource(state, sourceId) ?? prefix;
}

function disabledProviderForCustomModel(
  state: HubState,
  configs: { providers: ProvidersConfigFile },
  model: CustomModel | undefined,
): string | undefined {
  if (!model) return undefined;
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  if (!disabled.length) return undefined;
  const candidates = new Set<string>();
  const rawProvider = typeof model.provider === 'string' ? model.provider.trim() : '';
  if (rawProvider) {
    candidates.add(rawProvider);
    candidates.add(rawProvider.toLowerCase());
  }
  const derived = customModelProviderId(model);
  if (derived) {
    candidates.add(derived);
    candidates.add(derived.toLowerCase());
  }
  if (isDeepseekModel(model)) candidates.add('deepseek');
  // Only infer the provider from the endpoint when the model has no explicit
  // provider; shared gateways (e.g. openrouter vs openrouter_free) must not cross-block.
  if (!rawProvider) {
    for (const provider of configs.providers.providers) {
      if (matchesProviderEndpoint(model, normalizeHubEndpoint(provider.base_url))) {
        candidates.add(provider.id);
      }
    }
  }
  for (const id of candidates) {
    if (isProviderDisabled(state, id)) return id;
  }
  for (const id of candidates) {
    const wbDisabled = disabledWorkbuddySelector(state, id);
    if (wbDisabled) return wbDisabled;
  }
  for (const disabledId of disabled) {
    if (typeof disabledId !== 'string' || !disabledId.trim()) continue;
    for (const id of candidates) {
      if (id.toLowerCase() === disabledId.trim().toLowerCase()) return disabledId.trim();
    }
  }
  return undefined;
}

function disabledProviderForSelector(
  state: HubState,
  configs: NativeSubagentResolveInput['configs'],
  selector: string,
): string | undefined {
  const trimmed = (selector || '').trim();
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  if (!trimmed || !disabled.length) return undefined;
  if (trimmed === 'ds') return isProviderDisabled(state, 'deepseek') ? 'deepseek' : undefined;
  const wbDisabled = disabledWorkbuddySelector(state, trimmed);
  if (wbDisabled) return wbDisabled;
  if (trimmed === 'workbuddy_cli') {
    return isProviderDisabled(state, 'workbuddy') ? 'workbuddy' : undefined;
  }
  if (!trimmed.startsWith('tier:')) {
    const colon = trimmed.indexOf(':');
    if (colon > 0) {
      const pid = trimmed.slice(0, colon);
      if (isProviderDisabled(state, pid)) return pid;
    } else if (isProviderDisabled(state, trimmed)) {
      return trimmed;
    }
  }
  const withoutModels = trimmed.replace(/^models\//, '');
  if (withoutModels !== trimmed) {
    const slash = withoutModels.indexOf('/');
    const segment = slash > 0 ? withoutModels.slice(0, slash) : withoutModels;
    if (isProviderDisabled(state, segment)) return segment;
    const wbSegment = disabledWorkbuddySelector(state, segment);
    if (wbSegment) return wbSegment;
    const prefixed = disabled.find(
      (id): id is string =>
        typeof id === 'string' && Boolean(id) && segment.startsWith(`${id}-`),
    );
    if (prefixed) return prefixed;
  }
  return undefined;
}

function disabledProviderForTarget(
  state: HubState,
  configs: NativeSubagentResolveInput['configs'],
  customModels: CustomModel[],
  target: string,
  preferredDeepseek?: string | null,
): string | undefined {
  const selectorProvider = disabledProviderForSelector(state, configs, target);
  if (selectorProvider) return selectorProvider;
  const matched = resolveConfiguredSubagentModel(customModels, target, preferredDeepseek);
  return disabledProviderForCustomModel(state, configs, matched);
}

function hasAnyEnabledProvider(
  state: HubState,
  configs: NativeSubagentResolveInput['configs'],
): boolean {
  if (!configs.providers.providers.length) return true;
  return configs.providers.providers.some(
    (provider) =>
      !isProviderDisabled(state, provider.id) &&
      !(isWorkbuddyProviderId(provider.id) && disabledWorkbuddySelector(state, provider.id)),
  );
}

function firstDisabledProviderInTier(
  state: HubState,
  configs: NativeSubagentResolveInput['configs'],
  target: string,
): string | undefined {
  const tierId = target.startsWith('tier:') ? target.slice('tier:'.length) : target;
  const chain = configs.tiers.tiers[tierId]?.chain;
  if (!chain?.length) return undefined;
  let disabledId: string | undefined;
  let sawEnabled = false;
  for (const entry of chain) {
    const trimmed = (entry || '').trim();
    if (!trimmed) continue;
    const withoutModels = trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed;
    const colon = withoutModels.indexOf(':');
    const rawProvider = (colon > 0 ? withoutModels.slice(0, colon) : withoutModels).trim();
    if (!rawProvider) continue;
    const wbDisabled = disabledWorkbuddySelector(state, rawProvider);
    if (wbDisabled) {
      disabledId ??= wbDisabled;
      continue;
    }
    if (normalizeWorkbuddySourceId(rawProvider)) {
      sawEnabled = true;
      continue;
    }
    const providerId = rawProvider === 'workbuddy_cli' ? 'workbuddy' : rawProvider;
    if (isProviderDisabled(state, providerId)) disabledId ??= providerId;
    else sawEnabled = true;
  }
  return sawEnabled ? undefined : disabledId;
}

/**
 * Map one fallback-router candidate (provider + upstream model id) onto an
 * enabled saved custom model. DeepSeek honours the HUD's selected model first;
 * otherwise name matches win over endpoint matches, which win over aliases.
 */
export function matchHubCandidateToCustomModel(
  customModels: CustomModel[],
  provider: ProviderConfig | undefined,
  modelId: string | undefined,
  preferredDeepseek?: string | null,
): CustomModel | undefined {
  const enabled = enabledCustomModels(customModels);
  if (!enabled.length) return undefined;
  const id = (modelId || '').trim();

  // DeepSeek: the HUD's chosen DeepSeek model is the canonical target.
  if (provider?.id === 'deepseek') {
    const deepseek = resolveConfiguredSubagentModel(enabled, id || 'deepseek', preferredDeepseek);
    if (deepseek) return deepseek;
  }

  const normalizedBaseUrl = normalizeHubEndpoint(provider?.base_url);
  if (id) {
    const byName = enabled.filter((model) => matchesModelName(model, id));
    // 1. Same upstream model name behind the same provider endpoint.
    if (byName.length) {
      const atProvider = byName.find((model) => matchesProviderEndpoint(model, normalizedBaseUrl));
      if (atProvider) return atProvider;
      // 2. Same upstream model name anywhere.
      return byName[0];
    }
  }

  // 3. Only the provider endpoint is known: prefer a model whose name carries the id.
  if (normalizedBaseUrl) {
    const byEndpoint = enabled.filter((model) => matchesProviderEndpoint(model, normalizedBaseUrl));
    if (byEndpoint.length) {
      const preferred = byEndpoint.find((model) => nameCarriesModelId(model, id));
      return preferred || byEndpoint[0];
    }
  }

  // 4. Loose alias resolution (catalog slugs, `models/` prefix, saved names).
  return id ? resolveConfiguredSubagentModel(enabled, id, preferredDeepseek) : undefined;
}

/**
 * Resolve any Hub routing target (`deepseek`, a tier, a bare provider id, a
 * `provider:model` node key, or a saved model name) to an enabled custom model.
 * Providers in cooldown are skipped by the fallback router's candidate list.
 */
export function resolveTargetToCustomModel(
  target: string,
  input: Pick<
    NativeSubagentResolveInput,
    'state' | 'configs' | 'customModels' | 'preferredDeepseek' | 'nowMs' | 'workbuddyModels'
  >,
): CustomModel | undefined {
  const normalized = normalizeLockedTarget((target || '').trim());
  if (!normalized) return undefined;

  if (disabledProviderForSelector(input.state, input.configs, normalized)) return undefined;

  // The `deepseek` alias always follows the HUD's selected DeepSeek model.
  if (normalized === 'deepseek' || normalized === 'ds') {
    if (isProviderDisabled(input.state, 'deepseek')) return undefined;
    const preferred = resolveConfiguredSubagentModel(input.customModels, 'deepseek', input.preferredDeepseek);
    if (preferred) return preferred;
  }

  if (isProviderDisabled(input.state, normalized)) return undefined;
  if (disabledWorkbuddySelector(input.state, normalized)) return undefined;
  const directColon = normalized.indexOf(':');
  if (directColon > 0 && !normalized.startsWith('tier:')) {
    const directProvider = normalized.slice(0, directColon);
    if (isProviderDisabled(input.state, directProvider)) return undefined;
    if (disabledWorkbuddySelector(input.state, directProvider)) return undefined;
  }

  const visibleProviderIds = new Set<string>();
  for (const provider of input.configs.providers.providers) {
    if (isProviderDisabled(input.state, provider.id)) continue;
    if (isWorkbuddyProviderId(provider.id) && disabledWorkbuddySelector(input.state, provider.id)) {
      continue;
    }
    visibleProviderIds.add(provider.id);
  }
  for (const model of enabledCustomModels(input.customModels)) {
    const providerId = customModelProviderId(model);
    if (providerId && !isProviderDisabled(input.state, providerId)) visibleProviderIds.add(providerId);
  }

  const options: SelectOptions & { allowApiFallback: true } = {
    target: normalized,
    state: input.state,
    configs: input.configs,
    visibleProviderIds,
    // Native subagents never carry a prompt budget here: context fit is
    // validated by the Hub task runner once the child request arrives.
    estimatedTokens: 0,
    now: input.nowMs,
    ...(input.workbuddyModels ? { workbuddyModels: input.workbuddyModels } : {}),
    // Native subagents are never downgraded to Google: an unmatched target maps
    // back to a saved custom model or falls through to passthrough.
    allowApiFallback: true,
  };

  for (const candidate of selectCandidates(options)) {
    // WorkBuddy CLI candidates are not saved custom models; skip so native
    // `invoke_subagent` never routes a CLI-only node to the proxy.
    if (candidate.provider.driver === 'cli_subagent') continue;
    const matched = matchHubCandidateToCustomModel(
      input.customModels,
      candidate.provider,
      candidate.model.id,
      input.preferredDeepseek,
    );
    if (matched) {
      if (disabledProviderForCustomModel(input.state, input.configs, matched)) continue;
      return matched;
    }
  }

  // `provider:model` (or an alias provider) that providers.json cannot expand.
  const colon = normalized.indexOf(':');
  if (colon > 0) {
    const providerId = normalized.slice(0, colon);
    const modelId = normalized.slice(colon + 1);
    const provider =
      input.configs.providers.providers.find((entry) => entry.id === providerId) ||
      ({ id: providerId, driver: 'api_agent', quota_driver: 'rate_limit', models: [] } as ProviderConfig);
    const matched = matchHubCandidateToCustomModel(
      input.customModels,
      provider,
      modelId || undefined,
      input.preferredDeepseek,
    );
    if (matched) {
      if (disabledProviderForCustomModel(input.state, input.configs, matched)) return undefined;
      return matched;
    }
  }

  const fallbackModel = resolveConfiguredSubagentModel(input.customModels, normalized, input.preferredDeepseek);
  if (fallbackModel && disabledProviderForCustomModel(input.state, input.configs, fallbackModel)) {
    return undefined;
  }
  return fallbackModel;
}

/** True when a selector names a Hub routing target rather than a saved model. */
function isHubTargetSelector(selector: string, configs: NativeSubagentResolveInput['configs'], customModels: CustomModel[]): boolean {
  if (!selector) return false;
  // An exact saved name always wins, even when it contains `:`.
  if (enabledCustomModels(customModels).some((model) => model.name === selector)) return false;
  if (HUB_TARGET_ALIASES.has(selector) || selector.startsWith('tier:')) return true;
  if (configs.tiers.tiers[selector]) return true;
  if (isWorkbuddyProviderId(selector) || isWorkbuddySentinelEntry(selector) || parseWorkbuddyActiveEntry(selector)) {
    return true;
  }
  const providerIds = new Set(configs.providers.providers.map((provider) => provider.id));
  if (providerIds.has(selector)) return true;
  const colon = selector.indexOf(':');
  if (colon > 0) {
    const prefix = selector.slice(0, colon).trim();
    if (providerIds.has(prefix)) return true;
    if (isWorkbuddyProviderId(prefix) || normalizeWorkbuddySourceId(prefix)) return true;
  }
  return false;
}

/** Map a unified routing scope onto the native-subagent result source label. */
function nativeSourceForScope(source: RoutingScopeSource): NativeSubagentResolveResult['source'] {
  switch (source) {
    case 'global_lock':
      return 'hub_lock';
    case 'subagent_lock':
    case 'subagent_default':
      return 'hub_override';
    case 'agent_explicit':
      return 'hub_target';
    default:
      return 'passthrough';
  }
}

/**
 * Full native-subagent resolution, converged on the unified routing plan:
 * policy/CLI locks → HUD lock / override / default → explicit Hub target →
 * built-in tier passthrough → saved custom model.
 */
export function resolveNativeSubagentToCustomModel(
  input: NativeSubagentResolveInput,
): NativeSubagentResolveResult {
  const { state, configs, customModels, preferredDeepseek, nowMs } = input;
  const selector = (input.selector || '').trim();
  const typeName = (input.typeName || '').trim();
  const overrides = state.subagentOverrides || {};
  const defaults = state.subagentDefaults || {};

  // Prefer the most specific key that actually carries a policy; otherwise use
  // the selector (or the TypeName when no selector was supplied).
  const overrideKey =
    typeName && (overrides[typeName] || defaults[typeName])
      ? typeName
      : selector && (overrides[selector] || defaults[selector])
        ? selector
        : selector || typeName;

  const explicitTarget = Boolean(selector && isHubTargetSelector(selector, configs, customModels));

  const plan = resolveRoutingPlan(
    {
      channel: 'native_subagent',
      selector: overrideKey,
      ...(typeName ? { subagentKey: typeName } : {}),
      ...(explicitTarget ? { engine: selector } : {}),
      estimatedTokens: 0,
      cliReady: true,
      ...(input.workbuddyModels ? { workbuddyModels: input.workbuddyModels } : {}),
      ...(nowMs !== undefined ? { now: nowMs } : {}),
      ...(input.nativeTierFallbackMode
        ? { nativeTierFallbackMode: input.nativeTierFallbackMode }
        : {}),
    },
    state,
    configs,
  );
  const { scope, decisionMeta } = plan;

  const resolve = (target: string): CustomModel | undefined =>
    resolveTargetToCustomModel(target, {
      state,
      configs,
      customModels,
      preferredDeepseek,
      nowMs,
      ...(input.workbuddyModels ? { workbuddyModels: input.workbuddyModels } : {}),
    });

  /** No API custom model matched a broad tier: block or pass through per mode. */
  const tierFallback = (resolvedTarget: string): NativeSubagentResolveResult => {
    if (!hasAnyEnabledProvider(state, configs)) {
      return {
        allowed: false,
        reason: 'No eligible provider available',
        resolvedTarget,
        source: 'policy_block',
      };
    }
    const mode =
      input.nativeTierFallbackMode ??
      state.routing.nativeTierFallbackMode ??
      'passthrough_with_warning';
    if (mode === 'block') {
      return {
        allowed: false,
        source: 'policy_block',
        resolvedTarget,
        reason: `Native tier fallback blocked for ${resolvedTarget}; no API custom model matched.`,
      };
    }
    return {
      allowed: true,
      source: 'passthrough',
      resolvedTarget,
      warning: `No API custom model matched ${resolvedTarget}; passing through to native subagent.`,
    };
  };

  // 1 — Policy / CLI-source locks reject native subagents outright.
  if (
    decisionMeta.rejectedCode === 'POLICY_DISABLED' ||
    scope.isCliSingleLock ||
    (!plan.allowed && decisionMeta.rejectedCode === 'NO_CANDIDATES' && scope.isCliSingleLock)
  ) {
    return {
      allowed: false,
      reason:
        decisionMeta.reason ||
        `Routing locked to CLI source (${scope.target}); use delegate_heavy_subagent instead.`,
      resolvedTarget: scope.target,
      source: 'policy_block',
    };
  }

  const isBroad =
    BROAD_ROUTING_STRATEGIES.has(scope.strategy) || scope.target.startsWith('tier:');

  // 2 — HUD routing lock / subagent override / default strategy.
  if (
    scope.source === 'global_lock' ||
    scope.source === 'subagent_lock' ||
    scope.source === 'subagent_default'
  ) {
    const source = nativeSourceForScope(scope.source);
    if (isBroad) {
      const broadTarget =
        scope.strategy === 'free_then_cheap'
          ? 'tier:free_then_cheap'
          : scope.strategy === 'workbuddy_or_workhorse'
            ? 'cheap_workhorse'
            : scope.tierId || scope.target;
      const resolvedTarget =
        scope.strategy === 'free_then_cheap'
          ? 'tier:free_then_cheap'
          : scope.strategy === 'workbuddy_or_workhorse'
            ? 'cheap_workhorse'
            : scope.target;
      const matched =
        resolve(broadTarget) ||
        (scope.strategy === 'workbuddy_or_workhorse' ? resolve('cheap_workhorse') : undefined);
      if (matched) {
        return { allowed: true, modelName: matched.name, resolvedTarget, source };
      }
      return tierFallback(resolvedTarget);
    }
    if (scope.strategy === 'single_target') {
      const matched = resolve(scope.target);
      if (matched) {
        return { allowed: true, modelName: matched.name, resolvedTarget: scope.target, source };
      }
      if (scope.source === 'global_lock' || scope.source === 'subagent_lock') {
        const disabledProvider = disabledProviderForTarget(
          state,
          configs,
          customModels,
          scope.target,
          preferredDeepseek,
        );
        if (disabledProvider) {
          return {
            allowed: false,
            reason: `Provider ${disabledProvider} is disabled by user`,
            resolvedTarget: scope.target,
            source: 'policy_block',
          };
        }
      }
      // No custom model for the lock/override — built-in/custom flow still applies.
    }
  }

  // 3 — Explicit Hub target passed as the subagent model selector.
  if (explicitTarget && scope.source === 'agent_explicit') {
    const target =
      selector === 'auto'
        ? 'tier:free_then_cheap'
        : selector === 'workbuddy_cli'
          ? 'cheap_workhorse'
          : selector;
    const matched =
      resolve(target) || (selector === 'auto' ? resolve('tier:cheap_workhorse') : undefined);
    if (matched) {
      return { allowed: true, modelName: matched.name, resolvedTarget: selector, source: 'hub_target' };
    }
    const broadSelector =
      selector === 'auto' ||
      selector === 'workbuddy_cli' ||
      selector.startsWith('tier:') ||
      ['free_first', 'cheap_workhorse', 'free_then_cheap'].includes(selector);
    if (broadSelector) return tierFallback(selector);
    // Single provider/provider:model target with no match — fall through.
  }

  // 4 — Built-in Gemini tiers / empty selector stay untouched.
  if (!selector || BUILTIN_TIERS.has(selector)) return { allowed: true, source: 'passthrough' };

  // 5 — Standard saved custom-model selector.
  const selectorDisabled = disabledProviderForSelector(state, configs, selector);
  if (selectorDisabled) {
    return {
      allowed: false,
      reason: `Provider ${selectorDisabled} is disabled by user`,
      resolvedTarget: selector,
      source: 'policy_block',
    };
  }
  const matched = resolveConfiguredSubagentModel(customModels, selector, preferredDeepseek);
  const matchedDisabled = disabledProviderForCustomModel(state, configs, matched);
  if (matchedDisabled) {
    return {
      allowed: false,
      reason: `Provider ${matchedDisabled} is disabled by user`,
      resolvedTarget: matched?.name,
      source: 'policy_block',
    };
  }
  return { allowed: true, modelName: matched?.name, resolvedTarget: matched?.name, source: 'custom_model' };
}
