/**
 * Cost-aware candidate ranking for per-subagent model switching (Contract UI v3.3 §1.1).
 * Pure TS, Node stdlib only; no Electron imports.
 *
 * Strategy: prefer Free models first, then Cheap models (ascending blended cost).
 * WorkBuddy CN/INTL virtual sources participate in both tiers:
 *  - `free_first`: WorkBuddy `0.00x` / `free_now` models (non-drifted, non-cooled-down)
 *  - `cheap_workhorse`: WorkBuddy low-multiplier models (`<= 0.35x`)
 */
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProviderPriorityConfig,
  ProvidersConfigFile,
  SubagentOverridePolicy,
  TiersConfigFile,
  WorkbuddyRoutingModel,
  WorkbuddySourceId,
  WorkbuddySourceState,
} from './types';
import {
  WORKBUDDY_LOW_COST_MAX_MULTIPLIER,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_IDS,
  WORKBUDDY_SOURCE_INTL,
  isProviderDisabled,
  nodeKey,
} from './types';
import {
  isWorkbuddyProviderId,
  normalizeWorkbuddySourceId,
} from './workbuddyProfiles';
import { DEFAULT_WORKBUDDY_MODELS } from './workbuddyModels';
import {
  buildPlanCandidates,
  canonicalProviderId,
  getWorkbuddySourceOrder,
  rankFreeThenCheapNodes,
} from './routingPlan';

export const WORKBUDDY_FREE_SENTINEL = 'workbuddy:free';
export const WORKBUDDY_LOWCOST_SENTINEL = 'workbuddy:lowcost';

/** Per-source WorkBuddy routing metadata map (canonical source keys, aliases tolerated). */
export interface WorkbuddyRoutingModelsBySource {
  'workbuddy-cn'?: WorkbuddyRoutingModel[];
  'workbuddy-intl'?: WorkbuddyRoutingModel[];
  [key: string]: WorkbuddyRoutingModel[] | undefined;
}

/**
 * Contract v1 §D — accept either a per-source models map or a legacy single
 * snapshot array (which applies to legacy/CN routing and all legacy helpers).
 */
export type WorkbuddyRoutingModelsInput =
  | WorkbuddyRoutingModel[]
  | WorkbuddyRoutingModelsBySource;

export function isWorkbuddyRoutingModelsMap(
  input: unknown,
): input is WorkbuddyRoutingModelsBySource {
  return Boolean(input) && typeof input === 'object' && !Array.isArray(input);
}

// ───────────────────────────── Source indirection helpers ─────────────────────────────

/** Canonical ordered source ids for a source-agnostic legacy selector (`CN` then `INTL`). */
export const WORKBUDDY_ROUTING_SOURCE_ORDER: readonly WorkbuddySourceId[] = WORKBUDDY_SOURCE_IDS;

/** Resolve the WorkBuddy virtual source owned by a provider config (if any). */
export function workbuddySourceForProvider(
  provider: ProviderConfig | undefined,
): WorkbuddySourceId | undefined {
  if (!provider) return undefined;
  const byField = normalizeWorkbuddySourceId(provider.workbuddySource);
  if (byField) return byField;
  if (isWorkbuddyProviderId(provider.id)) {
    return normalizeWorkbuddySourceId(provider.id) ?? undefined;
  }
  return undefined;
}

/** Find the provider config backing a WorkBuddy virtual source (canonical first, then legacy). */
export function resolveWorkbuddyProviderForSource(
  providers: readonly ProviderConfig[] | undefined,
  sourceId: WorkbuddySourceId | string | null | undefined,
): ProviderConfig | undefined {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (!Array.isArray(providers)) return undefined;
  const exact = providers.find((p) => p && p.id === canonical);
  if (exact) return exact;
  if (canonical === WORKBUDDY_SOURCE_CN) {
    for (const alias of ['workbuddy', 'workbuddy_cli']) {
      const match = providers.find(
        (p) => p && p.id === alias && workbuddySourceForProvider(p) === canonical,
      );
      if (match) return match;
    }
  }
  return providers.find((p) => p && workbuddySourceForProvider(p) === canonical);
}

/** Read the per-source WorkBuddy state (legacy `state.workbuddy` mirrors CN). */
export function resolveWorkbuddySourceState(
  state: HubState | undefined,
  sourceId: WorkbuddySourceId | string | null | undefined,
): WorkbuddySourceState | undefined {
  if (!state) return undefined;
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  const map = state.workbuddySources;
  if (map && typeof map === 'object') {
    const direct = map[canonical];
    if (direct) return direct;
    for (const [key, value] of Object.entries(map)) {
      if (value && normalizeWorkbuddySourceId(key) === canonical) return value;
    }
  }
  if (canonical === WORKBUDDY_SOURCE_CN) return state.workbuddy;
  return undefined;
}

/** True when a WorkBuddy source is unavailable (logged out/auth-invalid or unhealthy CLI/credential). */
function workbuddyStateUnavailable(sourceState: WorkbuddySourceState | undefined): boolean {
  if (!sourceState) return false;
  if (sourceState.loggedIn === false) return true;
  const authState = sourceState.auth?.state;
  if (authState === 'disconnected' || authState === 'auth_expired' || authState === 'account_restricted') {
    return true;
  }
  const health = sourceState.credentialHealth;
  if (health) {
    if (health.cliInstalled === false) return true;
    if (health.status === 'paused' || health.status === 'cli_missing') return true;
  }
  return false;
}

export function isWorkbuddySourceUnavailable(
  state: HubState,
  sourceId: WorkbuddySourceId | string | null | undefined,
): boolean {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  const sourceState = resolveWorkbuddySourceState(state, canonical);
  if (workbuddyStateUnavailable(sourceState)) return true;
  // Legacy `state.workbuddy` mirrors CN; honor explicit login/health flags set
  // there even when a per-source map entry exists with undefined fields.
  if (
    canonical === WORKBUDDY_SOURCE_CN &&
    state.workbuddy &&
    state.workbuddy !== sourceState &&
    (!sourceState || (sourceState.loggedIn === undefined && sourceState.credentialHealth === undefined))
  ) {
    if (workbuddyStateUnavailable(state.workbuddy)) return true;
  }
  return false;
}

/** True when a WorkBuddy source is disabled via any canonical/legacy alias. */
export function isWorkbuddySourceDisabled(
  state: HubState,
  sourceId: WorkbuddySourceId | string | null | undefined,
  providerId?: string,
): boolean {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (providerId && isProviderDisabled(state, providerId)) return true;
  if (isProviderDisabled(state, canonical)) return true;
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  return disabled.some(
    (id) => typeof id === 'string' && normalizeWorkbuddySourceId(id) === canonical,
  );
}

/** True when a WorkBuddy source is enabled (not disabled/substituted), logged in, and healthy. */
export function isWorkbuddySourceEligible(
  state: HubState,
  sourceId: WorkbuddySourceId | string | null | undefined,
  provider?: ProviderConfig,
): boolean {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (provider && isProviderDisabled(state, provider.id)) return false;
  if (isWorkbuddySourceDisabled(state, canonical, provider?.id)) return false;
  return !isWorkbuddySourceUnavailable(state, canonical);
}

/** True when a provider config is visible for a given WorkBuddy source (aliases accepted). */
export function isWorkbuddyProviderVisible(
  visibleProviderIds: Set<string> | undefined,
  provider: ProviderConfig,
  sourceId?: WorkbuddySourceId | string | null,
): boolean {
  if (!visibleProviderIds) return true;
  if (visibleProviderIds.has(provider.id)) return true;
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? workbuddySourceForProvider(provider);
  if (canonical && visibleProviderIds.has(canonical)) return true;
  if (canonical === WORKBUDDY_SOURCE_CN) {
    return (
      visibleProviderIds.has('workbuddy') ||
      visibleProviderIds.has('workbuddy_cli') ||
      visibleProviderIds.has('workbuddy:active')
    );
  }
  return false;
}

// ───────────────────────────── Expiring credits ─────────────────────────────

type ExpiringCreditLike = {
  amount?: number;
  remaining?: number;
  total?: number;
  exhausted?: boolean;
  daysLeft?: number;
  hoursLeft?: number;
  expiresAt?: string;
};

type ExpiringSourceLike = {
  expiringSoon?: ExpiringCreditLike[];
  packages?: ExpiringCreditLike[];
};

/** True when any non-zero credit package expires within 48 hours. */
export function hasExpiringCreditsSoon(
  expiring: ReadonlyArray<ExpiringCreditLike> | undefined,
  now: number = Date.now(),
): boolean {
  if (!Array.isArray(expiring)) return false;
  return expiring.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.exhausted === true) return false;
    const rawAmount = entry.amount ?? entry.remaining ?? entry.total;
    const amount = typeof rawAmount === 'number' && Number.isFinite(rawAmount) ? rawAmount : 0;
    if (amount <= 0) return false;
    if (typeof entry.hoursLeft === 'number' && Number.isFinite(entry.hoursLeft)) {
      return entry.hoursLeft >= 0 && entry.hoursLeft <= 48;
    }
    if (typeof entry.daysLeft === 'number' && Number.isFinite(entry.daysLeft)) {
      return entry.daysLeft >= 0 && entry.daysLeft <= 2;
    }
    if (typeof entry.expiresAt === 'string') {
      const ms = Date.parse(entry.expiresAt);
      return Number.isFinite(ms) && ms >= now && ms - now <= 48 * 3600_000;
    }
    return false;
  });
}

function sourceLikeHasExpiringCredits(
  source: ExpiringSourceLike | undefined,
  now: number,
): boolean {
  if (!source) return false;
  return (
    hasExpiringCreditsSoon(source.expiringSoon, now) ||
    hasExpiringCreditsSoon(source.packages, now)
  );
}

/** True when a WorkBuddy source has credit packages expiring within 48h. */
export function workbuddySourceHasExpiringCredits(
  state: HubState,
  sourceId: WorkbuddySourceId | string | null | undefined,
  now: number = Date.now(),
): boolean {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  const sourceState = resolveWorkbuddySourceState(state, canonical);
  if (sourceLikeHasExpiringCredits(sourceState as ExpiringSourceLike | undefined, now)) {
    return true;
  }
  if (
    canonical === WORKBUDDY_SOURCE_CN &&
    state.workbuddy &&
    state.workbuddy !== sourceState &&
    sourceLikeHasExpiringCredits(state.workbuddy as ExpiringSourceLike, now)
  ) {
    return true;
  }
  const quotaKeys =
    canonical === WORKBUDDY_SOURCE_CN
      ? [WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli', 'workbuddy:active']
      : [WORKBUDDY_SOURCE_INTL, 'wb-intl', 'intl'];
  for (const key of quotaKeys) {
    if (sourceLikeHasExpiringCredits(state.quotas?.[key] as ExpiringSourceLike | undefined, now)) {
      return true;
    }
  }
  for (const quota of Object.values(state.quotas ?? {})) {
    if (!quota) continue;
    if (
      normalizeWorkbuddySourceId(quota.providerId) === canonical &&
      sourceLikeHasExpiringCredits(quota as ExpiringSourceLike, now)
    ) {
      return true;
    }
  }
  return false;
}

/** Order source ids, optionally putting sources with credits expiring <=48h first. */
export function orderedWorkbuddySourceIds(
  state: HubState,
  sourceIds: readonly WorkbuddySourceId[],
  options: { preferExpiring?: boolean; now?: number } = {},
): WorkbuddySourceId[] {
  if (!options.preferExpiring) return [...sourceIds];
  const now = options.now ?? Date.now();
  return sourceIds
    .map((sourceId, index) => ({
      sourceId,
      index,
      expiring: workbuddySourceHasExpiringCredits(state, sourceId, now),
    }))
    .sort((a, b) => {
      if (a.expiring !== b.expiring) return a.expiring ? -1 : 1;
      return a.index - b.index;
    })
    .map((item) => item.sourceId);
}

// ───────────────────────────── Sentinel parsing ─────────────────────────────

export type WorkbuddySentinelTier = 'free' | 'lowcost';

export interface ParsedWorkbuddySentinel {
  /** Expanded source order (legacy `workbuddy:*` expands CN then INTL). */
  sourceIds: WorkbuddySourceId[];
  tier: WorkbuddySentinelTier;
  legacy: boolean;
}

function parseWorkbuddyTierToken(token: string): WorkbuddySentinelTier | null {
  switch (token) {
    case 'free':
    case 'free_now':
      return 'free';
    case 'lowcost':
    case 'cheap':
    case 'lowcost_models':
      return 'lowcost';
    default:
      return null;
  }
}

function prefixToSourceIds(prefix: string): { sourceIds: WorkbuddySourceId[]; legacy: boolean } | null {
  if (prefix === 'workbuddy') {
    return { sourceIds: [...WORKBUDDY_SOURCE_IDS], legacy: true };
  }
  if (prefix === WORKBUDDY_SOURCE_CN || prefix === 'workbuddy_cli' || prefix === 'wb-cn' || prefix === 'cn') {
    return { sourceIds: [WORKBUDDY_SOURCE_CN], legacy: false };
  }
  if (prefix === WORKBUDDY_SOURCE_INTL || prefix === 'wb-intl' || prefix === 'intl') {
    return { sourceIds: [WORKBUDDY_SOURCE_INTL], legacy: false };
  }
  return null;
}

/** Parse `workbuddy:<tier>`, `workbuddy-cn:<tier>`, `workbuddy-intl:<tier>` sentinels. */
export function parseWorkbuddySentinelEntry(entry: string): ParsedWorkbuddySentinel | null {
  const normalized = (entry || '').trim().toLowerCase();
  const colon = normalized.indexOf(':');
  if (colon <= 0) return null;
  const prefix = normalized.slice(0, colon);
  const tier = parseWorkbuddyTierToken(normalized.slice(colon + 1));
  if (!tier) return null;
  const sources = prefixToSourceIds(prefix);
  if (!sources) return null;
  return { sourceIds: sources.sourceIds, tier, legacy: sources.legacy };
}

/** True when a tier chain entry is a dynamic WorkBuddy model selector. */
export function isWorkbuddySentinelEntry(entry: string): boolean {
  return parseWorkbuddySentinelEntry(entry) !== null;
}

export interface ParsedWorkbuddyActive {
  sourceIds: WorkbuddySourceId[];
  legacy: boolean;
}

/** Parse `workbuddy:active`, `workbuddy-cn:active`, `workbuddy-intl:active`. */
export function parseWorkbuddyActiveEntry(entry: string): ParsedWorkbuddyActive | null {
  const normalized = (entry || '').trim().toLowerCase();
  const colon = normalized.indexOf(':');
  if (colon <= 0) return null;
  if (normalized.slice(colon + 1) !== 'active') return null;
  return prefixToSourceIds(normalized.slice(0, colon));
}

export function isWorkbuddyActiveEntry(entry: string): boolean {
  return parseWorkbuddyActiveEntry(entry) !== null;
}

/** True when a routing lock/target names a WorkBuddy CLI source (bare/alias/active). */
export function isWorkbuddyCliLockTarget(target: string): boolean {
  const raw = (target || '').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (lower === 'workbuddy_cli') return true;
  if (lower === 'workbuddy:active' || lower === 'workbuddy-cn:active' || lower === 'workbuddy-intl:active') {
    return true;
  }
  if (!lower.includes(':') && isWorkbuddyProviderId(lower)) return true;
  return false;
}

// ───────────────────────────── WorkBuddy model resolution ─────────────────────────────

/** Default WorkBuddy routing metadata derived from the v2 model catalog. */
export function defaultWorkbuddyRoutingModels(): WorkbuddyRoutingModel[] {
  return DEFAULT_WORKBUDDY_MODELS.map((model) => ({
    id: model.id,
    multiplier: model.multiplier,
    badge: model.badge ?? null,
    enabled: true,
  }));
}

function lookupWorkbuddyModelsInMap(
  input: WorkbuddyRoutingModelsBySource,
  sourceId: WorkbuddySourceId,
): WorkbuddyRoutingModel[] | undefined {
  const keys =
    sourceId === WORKBUDDY_SOURCE_CN
      ? [WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli', 'workbuddy:active', 'wb-cn', 'cn']
      : [WORKBUDDY_SOURCE_INTL, 'wb-intl', 'intl'];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(input, key) && Array.isArray(input[key])) {
      return input[key];
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if (Array.isArray(value) && normalizeWorkbuddySourceId(key) === sourceId) {
      return value;
    }
  }
  return undefined;
}

/** Resolve routing metadata for one WorkBuddy source (per-source map -> default catalog). */
export function resolveWorkbuddyModelsForSource(
  provided: WorkbuddyRoutingModelsInput | undefined,
  sourceId: WorkbuddySourceId | string | null | undefined,
): WorkbuddyRoutingModel[] {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (Array.isArray(provided)) {
    return provided.length > 0 ? provided : defaultWorkbuddyRoutingModels();
  }
  if (isWorkbuddyRoutingModelsMap(provided)) {
    const direct = lookupWorkbuddyModelsInMap(provided, canonical);
    if (direct) return direct;
  }
  return defaultWorkbuddyRoutingModels();
}

export function resolveWorkbuddyRoutingModels(
  provided?: WorkbuddyRoutingModelsInput,
  sourceId?: WorkbuddySourceId | string | null,
): WorkbuddyRoutingModel[] {
  return resolveWorkbuddyModelsForSource(provided, sourceId ?? WORKBUDDY_SOURCE_CN);
}

export function isWorkbuddyModelEligible(model: WorkbuddyRoutingModel): boolean {
  return Boolean(
    model &&
      typeof model.id === 'string' &&
      model.id &&
      model.enabled !== false &&
      model.driftDetected !== true &&
      model.badge !== 'pro_only' &&
      typeof model.multiplier === 'number' &&
      Number.isFinite(model.multiplier) &&
      model.multiplier >= 0,
  );
}

/** True when a WorkBuddy model is free (`0.00x` or `free_now`) and not drifted. */
export function isWorkbuddyModelFree(model: WorkbuddyRoutingModel): boolean {
  if (!model || model.badge === 'pro_only' || model.driftDetected === true) return false;
  return model.badge === 'free_now' || model.multiplier === 0;
}

/**
 * True when a WorkBuddy free model is exhausted today and before its `resetAt`.
 * `free_first` skips these models; explicit HUD locks keep working with a warning.
 */
export function isWorkbuddyFreeQuotaExhausted(
  model: WorkbuddyRoutingModel | undefined,
  now: number = Date.now(),
): boolean {
  if (!model || model.exhaustedToday !== true) return false;
  if (!model.resetAt) return true;
  const resetMs = Date.parse(model.resetAt);
  if (!Number.isFinite(resetMs)) return true;
  return now < resetMs;
}

/** Warning flag for an explicit lock that overrides today's free-quota stoploss. */
export function workbuddyFreeQuotaOverrideWarning(
  model: WorkbuddyRoutingModel | undefined,
  now: number = Date.now(),
): string | undefined {
  if (!model || model.driftDetected === true) return undefined;
  if (!(model.multiplier === 0 || model.badge === 'free_now')) return undefined;
  return isWorkbuddyFreeQuotaExhausted(model, now) ? 'free_quota_exhausted_override' : undefined;
}

/**
 * Resolve one source's sentinel models (most-preferred first), honoring
 * eligibility, free/low-cost bounds, and today's free-quota stoploss.
 */
export function resolveWorkbuddySentinelModelsForSource(
  sentinel: string,
  sourceId: WorkbuddySourceId | string | null | undefined,
  workbuddyModels?: WorkbuddyRoutingModelsInput,
  now: number = Date.now(),
): WorkbuddyRoutingModel[] {
  const parsed = parseWorkbuddySentinelEntry(sentinel);
  if (!parsed) return [];
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  const eligible = resolveWorkbuddyModelsForSource(workbuddyModels, canonical).filter(
    isWorkbuddyModelEligible,
  );
  const matched =
    parsed.tier === 'free'
      ? eligible.filter(
          (model) => isWorkbuddyModelFree(model) && !isWorkbuddyFreeQuotaExhausted(model, now),
        )
      : eligible.filter(
          (model) =>
            !isWorkbuddyModelFree(model) &&
            model.multiplier > 0 &&
            model.multiplier <= WORKBUDDY_LOW_COST_MAX_MULTIPLIER,
        );
  return matched.sort((a, b) => a.multiplier - b.multiplier || a.id.localeCompare(b.id));
}

/**
 * Resolve a `workbuddy:free` / `workbuddy:lowcost` sentinel into ordered
 * WorkBuddy model metadata entries (most-preferred first).
 *
 * Per-source sentinels target one source. Legacy `workbuddy:*` expands CN then
 * INTL when a per-source models map is supplied; for a legacy single snapshot
 * array (or omitted snapshot) CN is used to preserve legacy behavior.
 */
export function resolveWorkbuddySentinelModels(
  sentinel: string,
  workbuddyModels?: WorkbuddyRoutingModelsInput,
  now: number = Date.now(),
): WorkbuddyRoutingModel[] {
  const parsed = parseWorkbuddySentinelEntry(sentinel);
  if (!parsed) return [];
  if (isWorkbuddyRoutingModelsMap(workbuddyModels) && parsed.sourceIds.length > 1) {
    const result: WorkbuddyRoutingModel[] = [];
    for (const sourceId of parsed.sourceIds) {
      for (const model of resolveWorkbuddySentinelModelsForSource(
        sentinel,
        sourceId,
        workbuddyModels,
        now,
      )) {
        result.push(model);
      }
    }
    return result;
  }
  const sourceId =
    parsed.sourceIds.length > 1 ? WORKBUDDY_SOURCE_CN : parsed.sourceIds[0];
  return resolveWorkbuddySentinelModelsForSource(sentinel, sourceId, workbuddyModels, now);
}

export function findWorkbuddyRoutingModel(
  modelId: string,
  workbuddyModels?: WorkbuddyRoutingModelsInput,
  sourceId?: WorkbuddySourceId | string | null,
): WorkbuddyRoutingModel | undefined {
  if (!modelId) return undefined;
  if (sourceId !== undefined && sourceId !== null) {
    return resolveWorkbuddyModelsForSource(workbuddyModels, sourceId).find(
      (model) => model.id === modelId,
    );
  }
  if (Array.isArray(workbuddyModels)) {
    return resolveWorkbuddyModelsForSource(workbuddyModels, WORKBUDDY_SOURCE_CN).find(
      (model) => model.id === modelId,
    );
  }
  if (isWorkbuddyRoutingModelsMap(workbuddyModels)) {
    for (const source of WORKBUDDY_SOURCE_IDS) {
      const direct = lookupWorkbuddyModelsInMap(workbuddyModels, source);
      const match = direct?.find((model) => model.id === modelId);
      if (match) return match;
    }
    for (const source of WORKBUDDY_SOURCE_IDS) {
      const match = resolveWorkbuddyModelsForSource(workbuddyModels, source).find(
        (model) => model.id === modelId,
      );
      if (match) return match;
    }
    return undefined;
  }
  return defaultWorkbuddyRoutingModels().find((model) => model.id === modelId);
}

/**
 * Map a bare WorkBuddy model name back to the source that owns it. Checks an
 * explicit per-source snapshot first, then per-source state selection/whitelists,
 * then legacy snapshot (CN), then configured providers.
 */
export function findWorkbuddyModelOwnerSource(
  modelId: string,
  workbuddyModels?: WorkbuddyRoutingModelsInput,
  state?: HubState,
  providers?: readonly ProviderConfig[],
): WorkbuddySourceId | undefined {
  if (!modelId) return undefined;
  if (isWorkbuddyRoutingModelsMap(workbuddyModels)) {
    for (const source of WORKBUDDY_SOURCE_IDS) {
      const direct = lookupWorkbuddyModelsInMap(workbuddyModels, source);
      if (direct?.some((model) => model.id === modelId)) return source;
    }
  }
  if (state) {
    for (const source of WORKBUDDY_SOURCE_IDS) {
      const sourceState = resolveWorkbuddySourceState(state, source);
      if (!sourceState) continue;
      if (
        sourceState.selectedModel === modelId ||
        (Array.isArray(sourceState.allowedAutoModels) &&
          sourceState.allowedAutoModels.includes(modelId))
      ) {
        return source;
      }
    }
  }
  if (Array.isArray(workbuddyModels) && workbuddyModels.some((model) => model.id === modelId)) {
    return WORKBUDDY_SOURCE_CN;
  }
  if (Array.isArray(providers) && providers.length > 0) {
    for (const source of WORKBUDDY_SOURCE_IDS) {
      const provider = resolveWorkbuddyProviderForSource(providers, source);
      if (!provider) continue;
      if (provider.models?.some((model) => model.id === modelId)) return source;
      if (findWorkbuddyRoutingModel(modelId, workbuddyModels, source)) return source;
    }
    const cnProvider = resolveWorkbuddyProviderForSource(providers, WORKBUDDY_SOURCE_CN);
    const intlProvider = resolveWorkbuddyProviderForSource(providers, WORKBUDDY_SOURCE_INTL);
    if (cnProvider && !intlProvider) return WORKBUDDY_SOURCE_CN;
    if (intlProvider && !cnProvider) return WORKBUDDY_SOURCE_INTL;
  }
  return undefined;
}

/** Alias kept for callers describing model-name → owning source routing. */
export function findWorkbuddyRoutingModelSource(
  modelId: string,
  workbuddyModels?: WorkbuddyRoutingModelsInput,
  state?: HubState,
  providers?: readonly ProviderConfig[],
): WorkbuddySourceId | undefined {
  return findWorkbuddyModelOwnerSource(modelId, workbuddyModels, state, providers);
}

/** Resolve a WorkBuddy model spec from provider config, synthesizing v2 catalog specs. */
export function workbuddyModelSpec(
  provider: ProviderConfig,
  modelId: string,
): ProviderModelSpec | undefined {
  const configured = provider.models?.find((model) => model.id === modelId);
  if (configured) return configured;
  if (!modelId) return undefined;
  return { id: modelId, context_window: 128000 };
}

/** True when a node (or provider-wide wildcard cooldown) is still cooling down. */
export function isNodeCoolingDown(
  state: HubState,
  providerId: string,
  key: string,
  now: number,
): boolean {
  const active = (entryKey: string): boolean => {
    const entry = state.cooldowns?.[entryKey];
    if (!entry) return false;
    const until = Date.parse(entry.until);
    return Number.isFinite(until) && until > now;
  };
  return active(key) || active(`${providerId}:*`);
}

/** Source-aware cooling check: matches provider id, canonical source id, and CN aliases. */
export function isWorkbuddyNodeCoolingDown(
  state: HubState,
  providerId: string,
  sourceId: WorkbuddySourceId | string | null | undefined,
  key: string,
  now: number,
): boolean {
  if (isNodeCoolingDown(state, providerId, key, now)) return true;
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (canonical !== providerId && isNodeCoolingDown(state, canonical, key, now)) return true;
  const colon = key.indexOf(':');
  const modelId = colon >= 0 ? key.slice(colon + 1) : key;
  const aliases =
    canonical === WORKBUDDY_SOURCE_CN
      ? [WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli', 'workbuddy:active']
      : [WORKBUDDY_SOURCE_INTL];
  for (const alias of aliases) {
    if (alias === providerId || alias === canonical) continue;
    if (isNodeCoolingDown(state, alias, nodeKey(alias, modelId), now)) return true;
  }
  return false;
}

type PricedModelSpec = ProviderModelSpec & {
  input_cost_per_1m?: number;
  output_cost_per_1m?: number;
};

function modelPricing(model: ProviderModelSpec): { input?: number; output?: number } {
  const priced = model as PricedModelSpec;
  return {
    input: priced.price_per_1m_in ?? priced.input_cost_per_1m,
    output: priced.price_per_1m_out ?? priced.output_cost_per_1m,
  };
}

/** True when a model is free (explicit flag, local provider, or zero price). */
export function isModelFree(provider: ProviderConfig, model: ProviderModelSpec): boolean {
  if (model.is_free === true) return true;
  if ((provider as ProviderConfig & { category?: string }).category === 'local') return true;
  const { input, output } = modelPricing(model);
  if (input === 0 && output === 0) return true;
  return false;
}

/** Blended per-1M-token cost heuristic (input + 3x output). 0 for free models. */
export function blendedModelCost(provider: ProviderConfig, model: ProviderModelSpec): number {
  if (isModelFree(provider, model)) return 0;
  const { input = 1, output = 3 } = modelPricing(model);
  return input + 3 * output;
}

export interface RankedCandidate {
  nodeKey: string;
  provider: ProviderConfig;
  model: ProviderModelSpec;
  costTier: 'free' | 'cheap';
  blendedCost: number;
  /** Canonical WorkBuddy source for WorkBuddy CLI candidates. */
  workbuddySource?: WorkbuddySourceId;
  /** True when the source has credit packages expiring within 48h (paid class). */
  expiringSoon?: boolean;
  /** Optional routing warning preserved from the unified plan (e.g. quota override). */
  warning?: string;
}

export interface RankCandidatesOptions {
  state: HubState;
  configs: { providers: ProvidersConfigFile; tiers: TiersConfigFile };
  visibleProviderIds: Set<string>;
  estimatedTokens: number;
  now?: number;
  /** Optional live WorkBuddy model metadata: per-source map or legacy single snapshot. */
  workbuddyModels?: WorkbuddyRoutingModelsInput;
}

/**
 * Rank all configured, visible provider/model pairs:
 *   - all Free models first:
 *       WorkBuddy CN free -> WorkBuddy INTL free -> other free providers
 *       (tiers.free_first.chain order, then others)
 *   - then all Cheap/paid models:
 *       WorkBuddy paid/low-cost (sources with credits expiring <=48h first,
 *       then CN -> INTL, multiplier ascending) -> other paid providers by
 *       blended cost ascending (tie-break by tiers.cheap_workhorse.chain)
 * Skips disabled providers, logged-out/unavailable WorkBuddy sources, cooled-down
 * nodes, drifted WorkBuddy models, exhausted-today free models, and models that
 * cannot fit the estimated token count.
 *
 * Delegates eligibility + ordering to the unified routing plan (free_then_cheap)
 * while preserving the legacy candidate shape.
 */
export function rankFreeThenCheapCandidates(options: RankCandidatesOptions): RankedCandidate[] {
  const { state, configs, visibleProviderIds, estimatedTokens } = options;
  const now = options.now ?? Date.now();

  // Force the unified plan into free_then_cheap scope without touching caller state.
  const routingState = {
    ...state,
    routing: {
      ...state.routing,
      allowAgentPickEngine: true,
      lockedTarget: 'auto',
    },
    subagentOverrides: {},
    subagentDefaults: {},
  } as unknown as HubState;

  const built = buildPlanCandidates(
    {
      channel: 'hub_mcp',
      tool: 'offload_fast_task',
      tier: 'free_then_cheap',
      estimatedTokens,
      visibleProviderIds,
      ...(options.workbuddyModels ? { workbuddyModels: options.workbuddyModels } : {}),
      now,
    },
    routingState,
    configs,
  );

  if (built.candidates.length === 0) return [];
  const ranked = rankFreeThenCheapNodes(built.candidates, state);
  return ranked.map((candidate) => ({
    nodeKey: candidate.nodeKey,
    provider: candidate.provider,
    model: candidate.model,
    costTier: candidate.costTier,
    blendedCost: candidate.blendedCost,
    ...(candidate.workbuddySource ? { workbuddySource: candidate.workbuddySource } : {}),
    expiringSoon: candidate.expiringSoon === true,
    ...(candidate.warning ? { warning: candidate.warning } : {}),
  }));
}

function extractCandidateProviderId(
  candidate: { provider?: string | { id?: string }; providerId?: string },
): string {
  if (typeof candidate.providerId === 'string' && candidate.providerId) return candidate.providerId;
  if (typeof candidate.provider === 'string' && candidate.provider) return candidate.provider;
  if (candidate.provider && typeof candidate.provider === 'object' && typeof candidate.provider.id === 'string') {
    return candidate.provider.id;
  }
  return '';
}

/** Canonicalize WorkBuddy provider aliases for provider-priority matching. */
function normalizePriorityProviderKey(id: string): string {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === WORKBUDDY_SOURCE_CN || lower === WORKBUDDY_SOURCE_INTL) return lower;
  if (
    lower === 'workbuddy' ||
    lower === 'workbuddy_cli' ||
    lower === 'workbuddy:active' ||
    lower === 'wb-cn' ||
    lower === 'cn'
  ) {
    return WORKBUDDY_SOURCE_CN;
  }
  if (lower === 'wb-intl' || lower === 'intl') return WORKBUDDY_SOURCE_INTL;
  return trimmed;
}

function priorityRankMap(priority?: ProviderPriorityConfig): Map<string, number> | null {
  if (!priority?.enabled || !Array.isArray(priority.order) || priority.order.length === 0) {
    return null;
  }
  const rankMap = new Map<string, number>();
  priority.order.forEach((id, idx) => {
    const key = normalizePriorityProviderKey(id);
    if (key && !rankMap.has(key)) {
      rankMap.set(key, idx);
    }
  });
  return rankMap.size > 0 ? rankMap : null;
}

/**
 * Stably reorder candidate items by user-defined provider priority.
 * Returns `candidates` unchanged when priority ordering is disabled or empty.
 */
export function applyProviderPriorityOrder<
  T extends { provider?: string | { id?: string }; providerId?: string },
>(candidates: T[], priority?: ProviderPriorityConfig): T[] {
  const rankMap = priorityRankMap(priority);
  if (!rankMap) return candidates;
  return candidates
    .map((item, index) => {
      const pid = extractCandidateProviderId(item);
      const key = pid ? normalizePriorityProviderKey(pid) : '';
      const rank = key && rankMap.has(key) ? rankMap.get(key)! : Number.MAX_SAFE_INTEGER;
      return { item, index, rank };
    })
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
    .map((entry) => entry.item);
}

function priorityProviderOfChainEntry(entry: string): string {
  const trimmed = (entry || '').trim();
  if (!trimmed) return '';
  if (trimmed === 'workbuddy_cli') return WORKBUDDY_SOURCE_CN;
  if (!trimmed.includes(':') && isWorkbuddyProviderId(trimmed)) {
    return normalizeWorkbuddySourceId(trimmed) ?? WORKBUDDY_SOURCE_CN;
  }
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon);
    if (isWorkbuddyProviderId(prefix)) {
      return normalizeWorkbuddySourceId(prefix) ?? WORKBUDDY_SOURCE_CN;
    }
    return prefix;
  }
  return trimmed;
}

/**
 * Stably reorder a fallback chain (provider IDs or `provider:model` keys) by
 * user-defined provider priority when enabled.
 */
export function applyProviderPriorityToChain(
  chain: string[],
  priority?: ProviderPriorityConfig,
): string[] {
  const rankMap = priorityRankMap(priority);
  if (!rankMap) return chain;
  return chain
    .map((entry, index) => {
      const pid = priorityProviderOfChainEntry(entry);
      const key = normalizePriorityProviderKey(pid);
      const rank = key && rankMap.has(key) ? rankMap.get(key)! : Number.MAX_SAFE_INTEGER;
      return { entry, index, rank };
    })
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
    .map((item) => item.entry);
}

function chainEntryProviderId(entry: string): string {
  const trimmed = (entry || '').trim();
  if (
    trimmed === 'workbuddy_cli' ||
    trimmed === 'workbuddy:active' ||
    trimmed === 'workbuddy-cn:active' ||
    trimmed === 'workbuddy-intl:active' ||
    isWorkbuddySentinelEntry(trimmed)
  ) {
    return 'workbuddy';
  }
  const colon = trimmed.indexOf(':');
  return colon > 0 ? trimmed.slice(0, colon) : trimmed;
}

interface ChainEntryClassification {
  isFree: boolean;
  isWorkbuddy: boolean;
  isWorkbuddyPaid: boolean;
  sourceId?: WorkbuddySourceId;
}

function freeByProviderSpec(provider: ProviderConfig | undefined, modelId: string): boolean {
  if (!provider) return false;
  if ((provider as ProviderConfig & { category?: string }).category === 'local') return true;
  const models = Array.isArray(provider.models) ? provider.models : [];
  let spec = modelId ? models.find((model) => model.id === modelId) : undefined;
  if (!spec && modelId) spec = workbuddyModelSpec(provider, modelId);
  if (!spec) spec = models[0];
  return Boolean(spec && isModelFree(provider, spec));
}

/** Classify a tier-chain entry as free / paid (source-aware for WorkBuddy). */
export function classifyChainEntry(
  entry: string,
  state: HubState,
  providers: ProviderConfig[],
  workbuddyModels?: WorkbuddyRoutingModelsInput,
): ChainEntryClassification {
  const trimmed = (entry || '').trim();
  if (!trimmed) return { isFree: false, isWorkbuddy: false, isWorkbuddyPaid: false };

  if (isWorkbuddySentinelEntry(trimmed)) {
    const parsed = parseWorkbuddySentinelEntry(trimmed)!;
    return {
      isFree: parsed.tier === 'free',
      isWorkbuddy: true,
      isWorkbuddyPaid: parsed.tier === 'lowcost',
      sourceId: parsed.sourceIds[0],
    };
  }

  const active = parseWorkbuddyActiveEntry(trimmed);
  if (active) {
    const sourceId = active.sourceIds[0];
    const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
    const sourceState = resolveWorkbuddySourceState(state, sourceId);
    const modelId =
      sourceState?.selectedModel || provider?.models?.[0]?.id || '';
    const meta = modelId
      ? findWorkbuddyRoutingModel(modelId, workbuddyModels, sourceId)
      : undefined;
    const free = meta ? isWorkbuddyModelFree(meta) : freeByProviderSpec(provider, modelId);
    return {
      isFree: free,
      isWorkbuddy: true,
      isWorkbuddyPaid: !free,
      sourceId,
    };
  }

  const colon = trimmed.indexOf(':');
  const prefix = colon > 0 ? trimmed.slice(0, colon) : trimmed;
  const explicitModelId = colon > 0 ? trimmed.slice(colon + 1) : '';

  const wbSource = normalizeWorkbuddySourceId(prefix);
  if (wbSource && (isWorkbuddyProviderId(prefix) || colon > 0)) {
    let provider = resolveWorkbuddyProviderForSource(providers, wbSource);
    if (!provider) provider = providers.find((candidate) => candidate.id === prefix);
    const sourceState = resolveWorkbuddySourceState(state, wbSource);
    const modelId =
      explicitModelId && explicitModelId.toLowerCase() !== 'active'
        ? explicitModelId
        : sourceState?.selectedModel || provider?.models?.[0]?.id || '';
    const meta = modelId
      ? findWorkbuddyRoutingModel(modelId, workbuddyModels, wbSource)
      : undefined;
    const free = meta
      ? isWorkbuddyModelFree(meta)
      : freeByProviderSpec(provider, modelId);
    return {
      isFree: free,
      isWorkbuddy: true,
      isWorkbuddyPaid: !free,
      sourceId: wbSource,
    };
  }

  const providerId = chainEntryProviderId(trimmed);
  const provider = providers.find((candidate) => candidate.id === providerId);
  if (!provider) return { isFree: false, isWorkbuddy: false, isWorkbuddyPaid: false };
  if ((provider as ProviderConfig & { category?: string }).category === 'local') {
    return { isFree: true, isWorkbuddy: false, isWorkbuddyPaid: false };
  }

  let spec: ProviderModelSpec | undefined;
  if (explicitModelId) {
    spec = provider.models.find((model) => model.id === explicitModelId);
  }
  if (!spec) {
    const selected = state.providerSettings?.[provider.id]?.selectedModel;
    if (selected) spec = provider.models.find((model) => model.id === selected);
  }
  if (!spec) spec = provider.models[0];
  return {
    isFree: Boolean(spec && isModelFree(provider, spec)),
    isWorkbuddy: false,
    isWorkbuddyPaid: false,
  };
}

/**
 * Partition a `free_first` tier chain into free vs non-free entries, then apply
 * provider priority only within each group. Under `free_first`:
 *   WorkBuddy CN free -> WorkBuddy INTL free -> other free
 *   -> WorkBuddy paid/low-cost (expiring credits first, then CN/INTL) -> other paid
 * Unknown entries stay in the non-free group in their original relative order.
 */
export function applyFreeFirstProviderPriority(
  chain: string[],
  state: HubState,
  configs: { providers: ProvidersConfigFile },
  priority?: ProviderPriorityConfig,
  workbuddyModels?: WorkbuddyRoutingModelsInput,
  now: number = Date.now(),
): string[] {
  const providers = configs.providers?.providers ?? [];
  const classified = chain.map((entry) => ({
    entry,
    info: classifyChainEntry(entry, state, providers, workbuddyModels),
  }));

  const wbFree = classified.filter((item) => item.info.isFree && item.info.isWorkbuddy);
  const otherFree = classified.filter((item) => item.info.isFree && !item.info.isWorkbuddy);
  const wbPaid = classified.filter((item) => !item.info.isFree && item.info.isWorkbuddy);
  const otherNonFree = classified.filter((item) => !item.info.isFree && !item.info.isWorkbuddy);

  const sourceOrder = (sourceId: string | null | undefined): number => {
    const normalized = normalizeWorkbuddySourceId(sourceId);
    if (normalized === WORKBUDDY_SOURCE_CN) return 0;
    if (normalized === WORKBUDDY_SOURCE_INTL) return 1;
    return 2;
  };

  const sortWbBySource = (items: typeof classified): string[] =>
    [...items]
      .map((item, index) => ({ item, index, sourceOrder: sourceOrder(item.info.sourceId) }))
      .sort((a, b) => {
        if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
        return a.index - b.index;
      })
      .map(({ item }) => item.entry);

  const freeBase = [
    ...sortWbBySource(wbFree),
    ...otherFree.map((item) => item.entry),
  ];

  const expiringWb = wbPaid.filter(
    (item) => item.info.sourceId && workbuddySourceHasExpiringCredits(state, item.info.sourceId, now),
  );
  const nonExpiringWb = wbPaid.filter(
    (item) =>
      !(item.info.sourceId && workbuddySourceHasExpiringCredits(state, item.info.sourceId, now)),
  );
  const expiringGroup = sortWbBySource(expiringWb);
  const restNonFree = [
    ...sortWbBySource(nonExpiringWb),
    ...otherNonFree.map((item) => item.entry),
  ];

  return [
    ...applyProviderPriorityToChain(freeBase, priority),
    ...applyProviderPriorityToChain(expiringGroup, priority),
    ...applyProviderPriorityToChain(restNonFree, priority),
  ];
}

/**
 * Within a chain, stably move WorkBuddy paid/low-cost entries whose source has
 * credits expiring <=48h ahead of non-expiring WorkBuddy paid entries (keeping
 * their original chain slots relative to other providers).
 */
export function orderExpiringWorkbuddyPaidEntries(
  chain: string[],
  state: HubState,
  configs: { providers: ProvidersConfigFile },
  workbuddyModels?: WorkbuddyRoutingModelsInput,
  now: number = Date.now(),
): string[] {
  if (!Array.isArray(chain) || chain.length < 2) return chain;
  const providers = configs.providers?.providers ?? [];
  const infos = chain.map((entry) => classifyChainEntry(entry, state, providers, workbuddyModels));
  const slots: number[] = [];
  infos.forEach((info, index) => {
    if (info.isWorkbuddy && !info.isFree && info.sourceId) slots.push(index);
  });
  if (slots.length < 2) return chain;
  const sortable = slots.map((slot, order) => ({
    slot,
    order,
    expiring: workbuddySourceHasExpiringCredits(state, infos[slot].sourceId!, now),
  }));
  const sorted = [...sortable].sort((a, b) => {
    const ea = a.expiring ? 0 : 1;
    const eb = b.expiring ? 0 : 1;
    if (ea !== eb) return ea - eb;
    return a.order - b.order;
  });
  if (sorted.every((item, pos) => item.slot === slots[pos])) return chain;
  const result = [...chain];
  slots.forEach((slot, pos) => {
    result[slot] = chain[sorted[pos].slot];
  });
  return result;
}

/** Look up the override policy for a subagent key, if any. */
export function resolveSubagentOverride(
  state: HubState,
  subagentKey: string | undefined,
): SubagentOverridePolicy | undefined {
  if (!subagentKey) return undefined;
  const overrides = state.subagentOverrides;
  if (!overrides || typeof overrides !== 'object') return undefined;
  const policy = overrides[subagentKey];
  if (!policy || typeof policy !== 'object') return undefined;
  return policy;
}
