"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.WORKBUDDY_ROUTING_SOURCE_ORDER = exports.WORKBUDDY_LOWCOST_SENTINEL = exports.WORKBUDDY_FREE_SENTINEL = void 0;
exports.isWorkbuddyRoutingModelsMap = isWorkbuddyRoutingModelsMap;
exports.workbuddySourceForProvider = workbuddySourceForProvider;
exports.resolveWorkbuddyProviderForSource = resolveWorkbuddyProviderForSource;
exports.resolveWorkbuddySourceState = resolveWorkbuddySourceState;
exports.isWorkbuddySourceUnavailable = isWorkbuddySourceUnavailable;
exports.isWorkbuddySourceDisabled = isWorkbuddySourceDisabled;
exports.isWorkbuddySourceEligible = isWorkbuddySourceEligible;
exports.isWorkbuddyProviderVisible = isWorkbuddyProviderVisible;
exports.hasExpiringCreditsSoon = hasExpiringCreditsSoon;
exports.workbuddySourceHasExpiringCredits = workbuddySourceHasExpiringCredits;
exports.orderedWorkbuddySourceIds = orderedWorkbuddySourceIds;
exports.parseWorkbuddySentinelEntry = parseWorkbuddySentinelEntry;
exports.isWorkbuddySentinelEntry = isWorkbuddySentinelEntry;
exports.parseWorkbuddyActiveEntry = parseWorkbuddyActiveEntry;
exports.isWorkbuddyActiveEntry = isWorkbuddyActiveEntry;
exports.isWorkbuddyCliLockTarget = isWorkbuddyCliLockTarget;
exports.defaultWorkbuddyRoutingModels = defaultWorkbuddyRoutingModels;
exports.resolveWorkbuddyModelsForSource = resolveWorkbuddyModelsForSource;
exports.resolveWorkbuddyRoutingModels = resolveWorkbuddyRoutingModels;
exports.isWorkbuddyModelEligible = isWorkbuddyModelEligible;
exports.isWorkbuddyModelFree = isWorkbuddyModelFree;
exports.isWorkbuddyFreeQuotaExhausted = isWorkbuddyFreeQuotaExhausted;
exports.workbuddyFreeQuotaOverrideWarning = workbuddyFreeQuotaOverrideWarning;
exports.resolveWorkbuddySentinelModelsForSource = resolveWorkbuddySentinelModelsForSource;
exports.resolveWorkbuddySentinelModels = resolveWorkbuddySentinelModels;
exports.findWorkbuddyRoutingModel = findWorkbuddyRoutingModel;
exports.findWorkbuddyModelOwnerSource = findWorkbuddyModelOwnerSource;
exports.findWorkbuddyRoutingModelSource = findWorkbuddyRoutingModelSource;
exports.workbuddyModelSpec = workbuddyModelSpec;
exports.isNodeCoolingDown = isNodeCoolingDown;
exports.isWorkbuddyNodeCoolingDown = isWorkbuddyNodeCoolingDown;
exports.isModelFree = isModelFree;
exports.blendedModelCost = blendedModelCost;
exports.rankFreeThenCheapCandidates = rankFreeThenCheapCandidates;
exports.applyProviderPriorityOrder = applyProviderPriorityOrder;
exports.applyProviderPriorityToChain = applyProviderPriorityToChain;
exports.classifyChainEntry = classifyChainEntry;
exports.applyFreeFirstProviderPriority = applyFreeFirstProviderPriority;
exports.orderExpiringWorkbuddyPaidEntries = orderExpiringWorkbuddyPaidEntries;
exports.resolveSubagentOverride = resolveSubagentOverride;
const types_1 = require("./types");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const workbuddyModels_1 = require("./workbuddyModels");
const routingPlan_1 = require("./routingPlan");
exports.WORKBUDDY_FREE_SENTINEL = 'workbuddy:free';
exports.WORKBUDDY_LOWCOST_SENTINEL = 'workbuddy:lowcost';
function isWorkbuddyRoutingModelsMap(input) {
    return Boolean(input) && typeof input === 'object' && !Array.isArray(input);
}
// ───────────────────────────── Source indirection helpers ─────────────────────────────
/** Canonical ordered source ids for a source-agnostic legacy selector (`CN` then `INTL`). */
exports.WORKBUDDY_ROUTING_SOURCE_ORDER = types_1.WORKBUDDY_SOURCE_IDS;
/** Resolve the WorkBuddy virtual source owned by a provider config (if any). */
function workbuddySourceForProvider(provider) {
    if (!provider)
        return undefined;
    const byField = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.workbuddySource);
    if (byField)
        return byField;
    if ((0, workbuddyProfiles_1.isWorkbuddyProviderId)(provider.id)) {
        return (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.id) ?? undefined;
    }
    return undefined;
}
/** Find the provider config backing a WorkBuddy virtual source (canonical first, then legacy). */
function resolveWorkbuddyProviderForSource(providers, sourceId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    if (!Array.isArray(providers))
        return undefined;
    const exact = providers.find((p) => p && p.id === canonical);
    if (exact)
        return exact;
    if (canonical === types_1.WORKBUDDY_SOURCE_CN) {
        for (const alias of ['workbuddy', 'workbuddy_cli']) {
            const match = providers.find((p) => p && p.id === alias && workbuddySourceForProvider(p) === canonical);
            if (match)
                return match;
        }
    }
    return providers.find((p) => p && workbuddySourceForProvider(p) === canonical);
}
/** Read the per-source WorkBuddy state (legacy `state.workbuddy` mirrors CN). */
function resolveWorkbuddySourceState(state, sourceId) {
    if (!state)
        return undefined;
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    const map = state.workbuddySources;
    if (map && typeof map === 'object') {
        const direct = map[canonical];
        if (direct)
            return direct;
        for (const [key, value] of Object.entries(map)) {
            if (value && (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(key) === canonical)
                return value;
        }
    }
    if (canonical === types_1.WORKBUDDY_SOURCE_CN)
        return state.workbuddy;
    return undefined;
}
/** True when a WorkBuddy source is unavailable (logged out/auth-invalid or unhealthy CLI/credential). */
function workbuddyStateUnavailable(sourceState) {
    if (!sourceState)
        return false;
    if (sourceState.loggedIn === false)
        return true;
    const authState = sourceState.auth?.state;
    if (authState === 'disconnected' || authState === 'auth_expired' || authState === 'account_restricted') {
        return true;
    }
    const health = sourceState.credentialHealth;
    if (health) {
        if (health.cliInstalled === false)
            return true;
        if (health.status === 'paused' || health.status === 'cli_missing')
            return true;
    }
    return false;
}
function isWorkbuddySourceUnavailable(state, sourceId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    const sourceState = resolveWorkbuddySourceState(state, canonical);
    if (workbuddyStateUnavailable(sourceState))
        return true;
    // Legacy `state.workbuddy` mirrors CN; honor explicit login/health flags set
    // there even when a per-source map entry exists with undefined fields.
    if (canonical === types_1.WORKBUDDY_SOURCE_CN &&
        state.workbuddy &&
        state.workbuddy !== sourceState &&
        (!sourceState || (sourceState.loggedIn === undefined && sourceState.credentialHealth === undefined))) {
        if (workbuddyStateUnavailable(state.workbuddy))
            return true;
    }
    return false;
}
/** True when a WorkBuddy source is disabled via any canonical/legacy alias. */
function isWorkbuddySourceDisabled(state, sourceId, providerId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    if (providerId && (0, types_1.isProviderDisabled)(state, providerId))
        return true;
    if ((0, types_1.isProviderDisabled)(state, canonical))
        return true;
    const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
    return disabled.some((id) => typeof id === 'string' && (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(id) === canonical);
}
/** True when a WorkBuddy source is enabled (not disabled/substituted), logged in, and healthy. */
function isWorkbuddySourceEligible(state, sourceId, provider) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    if (provider && (0, types_1.isProviderDisabled)(state, provider.id))
        return false;
    if (isWorkbuddySourceDisabled(state, canonical, provider?.id))
        return false;
    return !isWorkbuddySourceUnavailable(state, canonical);
}
/** True when a provider config is visible for a given WorkBuddy source (aliases accepted). */
function isWorkbuddyProviderVisible(visibleProviderIds, provider, sourceId) {
    if (!visibleProviderIds)
        return true;
    if (visibleProviderIds.has(provider.id))
        return true;
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? workbuddySourceForProvider(provider);
    if (canonical && visibleProviderIds.has(canonical))
        return true;
    if (canonical === types_1.WORKBUDDY_SOURCE_CN) {
        return (visibleProviderIds.has('workbuddy') ||
            visibleProviderIds.has('workbuddy_cli') ||
            visibleProviderIds.has('workbuddy:active'));
    }
    return false;
}
/** True when any non-zero credit package expires within 48 hours. */
function hasExpiringCreditsSoon(expiring, now = Date.now()) {
    if (!Array.isArray(expiring))
        return false;
    return expiring.some((entry) => {
        if (!entry || typeof entry !== 'object')
            return false;
        if (entry.exhausted === true)
            return false;
        const rawAmount = entry.amount ?? entry.remaining ?? entry.total;
        const amount = typeof rawAmount === 'number' && Number.isFinite(rawAmount) ? rawAmount : 0;
        if (amount <= 0)
            return false;
        if (typeof entry.hoursLeft === 'number' && Number.isFinite(entry.hoursLeft)) {
            return entry.hoursLeft >= 0 && entry.hoursLeft <= 48;
        }
        if (typeof entry.daysLeft === 'number' && Number.isFinite(entry.daysLeft)) {
            return entry.daysLeft >= 0 && entry.daysLeft <= 2;
        }
        if (typeof entry.expiresAt === 'string') {
            const ms = Date.parse(entry.expiresAt);
            return Number.isFinite(ms) && ms >= now && ms - now <= 48 * 3600000;
        }
        return false;
    });
}
function sourceLikeHasExpiringCredits(source, now) {
    if (!source)
        return false;
    return (hasExpiringCreditsSoon(source.expiringSoon, now) ||
        hasExpiringCreditsSoon(source.packages, now));
}
/** True when a WorkBuddy source has credit packages expiring within 48h. */
function workbuddySourceHasExpiringCredits(state, sourceId, now = Date.now()) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    const sourceState = resolveWorkbuddySourceState(state, canonical);
    if (sourceLikeHasExpiringCredits(sourceState, now)) {
        return true;
    }
    if (canonical === types_1.WORKBUDDY_SOURCE_CN &&
        state.workbuddy &&
        state.workbuddy !== sourceState &&
        sourceLikeHasExpiringCredits(state.workbuddy, now)) {
        return true;
    }
    const quotaKeys = canonical === types_1.WORKBUDDY_SOURCE_CN
        ? [types_1.WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli', 'workbuddy:active']
        : [types_1.WORKBUDDY_SOURCE_INTL, 'wb-intl', 'intl'];
    for (const key of quotaKeys) {
        if (sourceLikeHasExpiringCredits(state.quotas?.[key], now)) {
            return true;
        }
    }
    for (const quota of Object.values(state.quotas ?? {})) {
        if (!quota)
            continue;
        if ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(quota.providerId) === canonical &&
            sourceLikeHasExpiringCredits(quota, now)) {
            return true;
        }
    }
    return false;
}
/** Order source ids, optionally putting sources with credits expiring <=48h first. */
function orderedWorkbuddySourceIds(state, sourceIds, options = {}) {
    if (!options.preferExpiring)
        return [...sourceIds];
    const now = options.now ?? Date.now();
    return sourceIds
        .map((sourceId, index) => ({
        sourceId,
        index,
        expiring: workbuddySourceHasExpiringCredits(state, sourceId, now),
    }))
        .sort((a, b) => {
        if (a.expiring !== b.expiring)
            return a.expiring ? -1 : 1;
        return a.index - b.index;
    })
        .map((item) => item.sourceId);
}
function parseWorkbuddyTierToken(token) {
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
function prefixToSourceIds(prefix) {
    if (prefix === 'workbuddy') {
        return { sourceIds: [...types_1.WORKBUDDY_SOURCE_IDS], legacy: true };
    }
    if (prefix === types_1.WORKBUDDY_SOURCE_CN || prefix === 'workbuddy_cli' || prefix === 'wb-cn' || prefix === 'cn') {
        return { sourceIds: [types_1.WORKBUDDY_SOURCE_CN], legacy: false };
    }
    if (prefix === types_1.WORKBUDDY_SOURCE_INTL || prefix === 'wb-intl' || prefix === 'intl') {
        return { sourceIds: [types_1.WORKBUDDY_SOURCE_INTL], legacy: false };
    }
    return null;
}
/** Parse `workbuddy:<tier>`, `workbuddy-cn:<tier>`, `workbuddy-intl:<tier>` sentinels. */
function parseWorkbuddySentinelEntry(entry) {
    const normalized = (entry || '').trim().toLowerCase();
    const colon = normalized.indexOf(':');
    if (colon <= 0)
        return null;
    const prefix = normalized.slice(0, colon);
    const tier = parseWorkbuddyTierToken(normalized.slice(colon + 1));
    if (!tier)
        return null;
    const sources = prefixToSourceIds(prefix);
    if (!sources)
        return null;
    return { sourceIds: sources.sourceIds, tier, legacy: sources.legacy };
}
/** True when a tier chain entry is a dynamic WorkBuddy model selector. */
function isWorkbuddySentinelEntry(entry) {
    return parseWorkbuddySentinelEntry(entry) !== null;
}
/** Parse `workbuddy:active`, `workbuddy-cn:active`, `workbuddy-intl:active`. */
function parseWorkbuddyActiveEntry(entry) {
    const normalized = (entry || '').trim().toLowerCase();
    const colon = normalized.indexOf(':');
    if (colon <= 0)
        return null;
    if (normalized.slice(colon + 1) !== 'active')
        return null;
    return prefixToSourceIds(normalized.slice(0, colon));
}
function isWorkbuddyActiveEntry(entry) {
    return parseWorkbuddyActiveEntry(entry) !== null;
}
/** True when a routing lock/target names a WorkBuddy CLI source (bare/alias/active). */
function isWorkbuddyCliLockTarget(target) {
    const raw = (target || '').trim();
    if (!raw)
        return false;
    const lower = raw.toLowerCase();
    if (lower === 'workbuddy_cli')
        return true;
    if (lower === 'workbuddy:active' || lower === 'workbuddy-cn:active' || lower === 'workbuddy-intl:active') {
        return true;
    }
    if (!lower.includes(':') && (0, workbuddyProfiles_1.isWorkbuddyProviderId)(lower))
        return true;
    return false;
}
// ───────────────────────────── WorkBuddy model resolution ─────────────────────────────
/** Default WorkBuddy routing metadata derived from the v2 model catalog. */
function defaultWorkbuddyRoutingModels() {
    return workbuddyModels_1.DEFAULT_WORKBUDDY_MODELS.map((model) => ({
        id: model.id,
        multiplier: model.multiplier,
        badge: model.badge ?? null,
        enabled: true,
    }));
}
function lookupWorkbuddyModelsInMap(input, sourceId) {
    const keys = sourceId === types_1.WORKBUDDY_SOURCE_CN
        ? [types_1.WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli', 'workbuddy:active', 'wb-cn', 'cn']
        : [types_1.WORKBUDDY_SOURCE_INTL, 'wb-intl', 'intl'];
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(input, key) && Array.isArray(input[key])) {
            return input[key];
        }
    }
    for (const [key, value] of Object.entries(input)) {
        if (Array.isArray(value) && (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(key) === sourceId) {
            return value;
        }
    }
    return undefined;
}
/** Resolve routing metadata for one WorkBuddy source (per-source map -> default catalog). */
function resolveWorkbuddyModelsForSource(provided, sourceId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    if (Array.isArray(provided)) {
        return provided.length > 0 ? provided : defaultWorkbuddyRoutingModels();
    }
    if (isWorkbuddyRoutingModelsMap(provided)) {
        const direct = lookupWorkbuddyModelsInMap(provided, canonical);
        if (direct)
            return direct;
    }
    return defaultWorkbuddyRoutingModels();
}
function resolveWorkbuddyRoutingModels(provided, sourceId) {
    return resolveWorkbuddyModelsForSource(provided, sourceId ?? types_1.WORKBUDDY_SOURCE_CN);
}
function isWorkbuddyModelEligible(model) {
    return Boolean(model &&
        typeof model.id === 'string' &&
        model.id &&
        model.enabled !== false &&
        model.driftDetected !== true &&
        model.badge !== 'pro_only' &&
        typeof model.multiplier === 'number' &&
        Number.isFinite(model.multiplier) &&
        model.multiplier >= 0);
}
/** True when a WorkBuddy model is free (`0.00x` or `free_now`) and not drifted. */
function isWorkbuddyModelFree(model) {
    if (!model || model.badge === 'pro_only' || model.driftDetected === true)
        return false;
    return model.badge === 'free_now' || model.multiplier === 0;
}
/**
 * True when a WorkBuddy free model is exhausted today and before its `resetAt`.
 * `free_first` skips these models; explicit HUD locks keep working with a warning.
 */
function isWorkbuddyFreeQuotaExhausted(model, now = Date.now()) {
    if (!model || model.exhaustedToday !== true)
        return false;
    if (!model.resetAt)
        return true;
    const resetMs = Date.parse(model.resetAt);
    if (!Number.isFinite(resetMs))
        return true;
    return now < resetMs;
}
/** Warning flag for an explicit lock that overrides today's free-quota stoploss. */
function workbuddyFreeQuotaOverrideWarning(model, now = Date.now()) {
    if (!model || model.driftDetected === true)
        return undefined;
    if (!(model.multiplier === 0 || model.badge === 'free_now'))
        return undefined;
    return isWorkbuddyFreeQuotaExhausted(model, now) ? 'free_quota_exhausted_override' : undefined;
}
/**
 * Resolve one source's sentinel models (most-preferred first), honoring
 * eligibility, free/low-cost bounds, and today's free-quota stoploss.
 */
function resolveWorkbuddySentinelModelsForSource(sentinel, sourceId, workbuddyModels, now = Date.now()) {
    const parsed = parseWorkbuddySentinelEntry(sentinel);
    if (!parsed)
        return [];
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    const eligible = resolveWorkbuddyModelsForSource(workbuddyModels, canonical).filter(isWorkbuddyModelEligible);
    const matched = parsed.tier === 'free'
        ? eligible.filter((model) => isWorkbuddyModelFree(model) && !isWorkbuddyFreeQuotaExhausted(model, now))
        : eligible.filter((model) => !isWorkbuddyModelFree(model) &&
            model.multiplier > 0 &&
            model.multiplier <= types_1.WORKBUDDY_LOW_COST_MAX_MULTIPLIER);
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
function resolveWorkbuddySentinelModels(sentinel, workbuddyModels, now = Date.now()) {
    const parsed = parseWorkbuddySentinelEntry(sentinel);
    if (!parsed)
        return [];
    if (isWorkbuddyRoutingModelsMap(workbuddyModels) && parsed.sourceIds.length > 1) {
        const result = [];
        for (const sourceId of parsed.sourceIds) {
            for (const model of resolveWorkbuddySentinelModelsForSource(sentinel, sourceId, workbuddyModels, now)) {
                result.push(model);
            }
        }
        return result;
    }
    const sourceId = parsed.sourceIds.length > 1 ? types_1.WORKBUDDY_SOURCE_CN : parsed.sourceIds[0];
    return resolveWorkbuddySentinelModelsForSource(sentinel, sourceId, workbuddyModels, now);
}
function findWorkbuddyRoutingModel(modelId, workbuddyModels, sourceId) {
    if (!modelId)
        return undefined;
    if (sourceId !== undefined && sourceId !== null) {
        return resolveWorkbuddyModelsForSource(workbuddyModels, sourceId).find((model) => model.id === modelId);
    }
    if (Array.isArray(workbuddyModels)) {
        return resolveWorkbuddyModelsForSource(workbuddyModels, types_1.WORKBUDDY_SOURCE_CN).find((model) => model.id === modelId);
    }
    if (isWorkbuddyRoutingModelsMap(workbuddyModels)) {
        for (const source of types_1.WORKBUDDY_SOURCE_IDS) {
            const direct = lookupWorkbuddyModelsInMap(workbuddyModels, source);
            const match = direct?.find((model) => model.id === modelId);
            if (match)
                return match;
        }
        for (const source of types_1.WORKBUDDY_SOURCE_IDS) {
            const match = resolveWorkbuddyModelsForSource(workbuddyModels, source).find((model) => model.id === modelId);
            if (match)
                return match;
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
function findWorkbuddyModelOwnerSource(modelId, workbuddyModels, state, providers) {
    if (!modelId)
        return undefined;
    if (isWorkbuddyRoutingModelsMap(workbuddyModels)) {
        for (const source of types_1.WORKBUDDY_SOURCE_IDS) {
            const direct = lookupWorkbuddyModelsInMap(workbuddyModels, source);
            if (direct?.some((model) => model.id === modelId))
                return source;
        }
    }
    if (state) {
        for (const source of types_1.WORKBUDDY_SOURCE_IDS) {
            const sourceState = resolveWorkbuddySourceState(state, source);
            if (!sourceState)
                continue;
            if (sourceState.selectedModel === modelId ||
                (Array.isArray(sourceState.allowedAutoModels) &&
                    sourceState.allowedAutoModels.includes(modelId))) {
                return source;
            }
        }
    }
    if (Array.isArray(workbuddyModels) && workbuddyModels.some((model) => model.id === modelId)) {
        return types_1.WORKBUDDY_SOURCE_CN;
    }
    if (Array.isArray(providers) && providers.length > 0) {
        for (const source of types_1.WORKBUDDY_SOURCE_IDS) {
            const provider = resolveWorkbuddyProviderForSource(providers, source);
            if (!provider)
                continue;
            if (provider.models?.some((model) => model.id === modelId))
                return source;
            if (findWorkbuddyRoutingModel(modelId, workbuddyModels, source))
                return source;
        }
        const cnProvider = resolveWorkbuddyProviderForSource(providers, types_1.WORKBUDDY_SOURCE_CN);
        const intlProvider = resolveWorkbuddyProviderForSource(providers, types_1.WORKBUDDY_SOURCE_INTL);
        if (cnProvider && !intlProvider)
            return types_1.WORKBUDDY_SOURCE_CN;
        if (intlProvider && !cnProvider)
            return types_1.WORKBUDDY_SOURCE_INTL;
    }
    return undefined;
}
/** Alias kept for callers describing model-name → owning source routing. */
function findWorkbuddyRoutingModelSource(modelId, workbuddyModels, state, providers) {
    return findWorkbuddyModelOwnerSource(modelId, workbuddyModels, state, providers);
}
/** Resolve a WorkBuddy model spec from provider config, synthesizing v2 catalog specs. */
function workbuddyModelSpec(provider, modelId) {
    const configured = provider.models?.find((model) => model.id === modelId);
    if (configured)
        return configured;
    if (!modelId)
        return undefined;
    return { id: modelId, context_window: 128000 };
}
/** True when a node (or provider-wide wildcard cooldown) is still cooling down. */
function isNodeCoolingDown(state, providerId, key, now) {
    const active = (entryKey) => {
        const entry = state.cooldowns?.[entryKey];
        if (!entry)
            return false;
        const until = Date.parse(entry.until);
        return Number.isFinite(until) && until > now;
    };
    return active(key) || active(`${providerId}:*`);
}
/** Source-aware cooling check: matches provider id, canonical source id, and CN aliases. */
function isWorkbuddyNodeCoolingDown(state, providerId, sourceId, key, now) {
    if (isNodeCoolingDown(state, providerId, key, now))
        return true;
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    if (canonical !== providerId && isNodeCoolingDown(state, canonical, key, now))
        return true;
    const colon = key.indexOf(':');
    const modelId = colon >= 0 ? key.slice(colon + 1) : key;
    const aliases = canonical === types_1.WORKBUDDY_SOURCE_CN
        ? [types_1.WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli', 'workbuddy:active']
        : [types_1.WORKBUDDY_SOURCE_INTL];
    for (const alias of aliases) {
        if (alias === providerId || alias === canonical)
            continue;
        if (isNodeCoolingDown(state, alias, (0, types_1.nodeKey)(alias, modelId), now))
            return true;
    }
    return false;
}
function modelPricing(model) {
    const priced = model;
    return {
        input: priced.price_per_1m_in ?? priced.input_cost_per_1m,
        output: priced.price_per_1m_out ?? priced.output_cost_per_1m,
    };
}
/** True when a model is free (explicit flag, local provider, or zero price). */
function isModelFree(provider, model) {
    if (model.is_free === true)
        return true;
    if (provider.category === 'local')
        return true;
    const { input, output } = modelPricing(model);
    if (input === 0 && output === 0)
        return true;
    return false;
}
/** Blended per-1M-token cost heuristic (input + 3x output). 0 for free models. */
function blendedModelCost(provider, model) {
    if (isModelFree(provider, model))
        return 0;
    const { input = 1, output = 3 } = modelPricing(model);
    return input + 3 * output;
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
function rankFreeThenCheapCandidates(options) {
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
    };
    const built = (0, routingPlan_1.buildPlanCandidates)({
        channel: 'hub_mcp',
        tool: 'offload_fast_task',
        tier: 'free_then_cheap',
        estimatedTokens,
        visibleProviderIds,
        ...(options.workbuddyModels ? { workbuddyModels: options.workbuddyModels } : {}),
        now,
    }, routingState, configs);
    if (built.candidates.length === 0)
        return [];
    const ranked = (0, routingPlan_1.rankFreeThenCheapNodes)(built.candidates, state);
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
function extractCandidateProviderId(candidate) {
    if (typeof candidate.providerId === 'string' && candidate.providerId)
        return candidate.providerId;
    if (typeof candidate.provider === 'string' && candidate.provider)
        return candidate.provider;
    if (candidate.provider && typeof candidate.provider === 'object' && typeof candidate.provider.id === 'string') {
        return candidate.provider.id;
    }
    return '';
}
/** Canonicalize WorkBuddy provider aliases for provider-priority matching. */
function normalizePriorityProviderKey(id) {
    const trimmed = typeof id === 'string' ? id.trim() : '';
    if (!trimmed)
        return '';
    const lower = trimmed.toLowerCase();
    if (lower === types_1.WORKBUDDY_SOURCE_CN || lower === types_1.WORKBUDDY_SOURCE_INTL)
        return lower;
    if (lower === 'workbuddy' ||
        lower === 'workbuddy_cli' ||
        lower === 'workbuddy:active' ||
        lower === 'wb-cn' ||
        lower === 'cn') {
        return types_1.WORKBUDDY_SOURCE_CN;
    }
    if (lower === 'wb-intl' || lower === 'intl')
        return types_1.WORKBUDDY_SOURCE_INTL;
    return trimmed;
}
function priorityRankMap(priority) {
    if (!priority?.enabled || !Array.isArray(priority.order) || priority.order.length === 0) {
        return null;
    }
    const rankMap = new Map();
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
function applyProviderPriorityOrder(candidates, priority) {
    const rankMap = priorityRankMap(priority);
    if (!rankMap)
        return candidates;
    return candidates
        .map((item, index) => {
        const pid = extractCandidateProviderId(item);
        const key = pid ? normalizePriorityProviderKey(pid) : '';
        const rank = key && rankMap.has(key) ? rankMap.get(key) : Number.MAX_SAFE_INTEGER;
        return { item, index, rank };
    })
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
        .map((entry) => entry.item);
}
function priorityProviderOfChainEntry(entry) {
    const trimmed = (entry || '').trim();
    if (!trimmed)
        return '';
    if (trimmed === 'workbuddy_cli')
        return types_1.WORKBUDDY_SOURCE_CN;
    if (!trimmed.includes(':') && (0, workbuddyProfiles_1.isWorkbuddyProviderId)(trimmed)) {
        return (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(trimmed) ?? types_1.WORKBUDDY_SOURCE_CN;
    }
    const colon = trimmed.indexOf(':');
    if (colon > 0) {
        const prefix = trimmed.slice(0, colon);
        if ((0, workbuddyProfiles_1.isWorkbuddyProviderId)(prefix)) {
            return (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(prefix) ?? types_1.WORKBUDDY_SOURCE_CN;
        }
        return prefix;
    }
    return trimmed;
}
/**
 * Stably reorder a fallback chain (provider IDs or `provider:model` keys) by
 * user-defined provider priority when enabled.
 */
function applyProviderPriorityToChain(chain, priority) {
    const rankMap = priorityRankMap(priority);
    if (!rankMap)
        return chain;
    return chain
        .map((entry, index) => {
        const pid = priorityProviderOfChainEntry(entry);
        const key = normalizePriorityProviderKey(pid);
        const rank = key && rankMap.has(key) ? rankMap.get(key) : Number.MAX_SAFE_INTEGER;
        return { entry, index, rank };
    })
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
        .map((item) => item.entry);
}
function chainEntryProviderId(entry) {
    const trimmed = (entry || '').trim();
    if (trimmed === 'workbuddy_cli' ||
        trimmed === 'workbuddy:active' ||
        trimmed === 'workbuddy-cn:active' ||
        trimmed === 'workbuddy-intl:active' ||
        isWorkbuddySentinelEntry(trimmed)) {
        return 'workbuddy';
    }
    const colon = trimmed.indexOf(':');
    return colon > 0 ? trimmed.slice(0, colon) : trimmed;
}
function freeByProviderSpec(provider, modelId) {
    if (!provider)
        return false;
    if (provider.category === 'local')
        return true;
    const models = Array.isArray(provider.models) ? provider.models : [];
    let spec = modelId ? models.find((model) => model.id === modelId) : undefined;
    if (!spec && modelId)
        spec = workbuddyModelSpec(provider, modelId);
    if (!spec)
        spec = models[0];
    return Boolean(spec && isModelFree(provider, spec));
}
/** Classify a tier-chain entry as free / paid (source-aware for WorkBuddy). */
function classifyChainEntry(entry, state, providers, workbuddyModels) {
    const trimmed = (entry || '').trim();
    if (!trimmed)
        return { isFree: false, isWorkbuddy: false, isWorkbuddyPaid: false };
    if (isWorkbuddySentinelEntry(trimmed)) {
        const parsed = parseWorkbuddySentinelEntry(trimmed);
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
        const modelId = sourceState?.selectedModel || provider?.models?.[0]?.id || '';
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
    const wbSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(prefix);
    if (wbSource && ((0, workbuddyProfiles_1.isWorkbuddyProviderId)(prefix) || colon > 0)) {
        let provider = resolveWorkbuddyProviderForSource(providers, wbSource);
        if (!provider)
            provider = providers.find((candidate) => candidate.id === prefix);
        const sourceState = resolveWorkbuddySourceState(state, wbSource);
        const modelId = explicitModelId && explicitModelId.toLowerCase() !== 'active'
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
    if (!provider)
        return { isFree: false, isWorkbuddy: false, isWorkbuddyPaid: false };
    if (provider.category === 'local') {
        return { isFree: true, isWorkbuddy: false, isWorkbuddyPaid: false };
    }
    let spec;
    if (explicitModelId) {
        spec = provider.models.find((model) => model.id === explicitModelId);
    }
    if (!spec) {
        const selected = state.providerSettings?.[provider.id]?.selectedModel;
        if (selected)
            spec = provider.models.find((model) => model.id === selected);
    }
    if (!spec)
        spec = provider.models[0];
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
function applyFreeFirstProviderPriority(chain, state, configs, priority, workbuddyModels, now = Date.now()) {
    const providers = configs.providers?.providers ?? [];
    const classified = chain.map((entry) => ({
        entry,
        info: classifyChainEntry(entry, state, providers, workbuddyModels),
    }));
    const wbFree = classified.filter((item) => item.info.isFree && item.info.isWorkbuddy);
    const otherFree = classified.filter((item) => item.info.isFree && !item.info.isWorkbuddy);
    const wbPaid = classified.filter((item) => !item.info.isFree && item.info.isWorkbuddy);
    const otherNonFree = classified.filter((item) => !item.info.isFree && !item.info.isWorkbuddy);
    const sourceOrder = (sourceId) => {
        const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId);
        if (normalized === types_1.WORKBUDDY_SOURCE_CN)
            return 0;
        if (normalized === types_1.WORKBUDDY_SOURCE_INTL)
            return 1;
        return 2;
    };
    const sortWbBySource = (items) => [...items]
        .map((item, index) => ({ item, index, sourceOrder: sourceOrder(item.info.sourceId) }))
        .sort((a, b) => {
        if (a.sourceOrder !== b.sourceOrder)
            return a.sourceOrder - b.sourceOrder;
        return a.index - b.index;
    })
        .map(({ item }) => item.entry);
    const freeBase = [
        ...sortWbBySource(wbFree),
        ...otherFree.map((item) => item.entry),
    ];
    const expiringWb = wbPaid.filter((item) => item.info.sourceId && workbuddySourceHasExpiringCredits(state, item.info.sourceId, now));
    const nonExpiringWb = wbPaid.filter((item) => !(item.info.sourceId && workbuddySourceHasExpiringCredits(state, item.info.sourceId, now)));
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
function orderExpiringWorkbuddyPaidEntries(chain, state, configs, workbuddyModels, now = Date.now()) {
    if (!Array.isArray(chain) || chain.length < 2)
        return chain;
    const providers = configs.providers?.providers ?? [];
    const infos = chain.map((entry) => classifyChainEntry(entry, state, providers, workbuddyModels));
    const slots = [];
    infos.forEach((info, index) => {
        if (info.isWorkbuddy && !info.isFree && info.sourceId)
            slots.push(index);
    });
    if (slots.length < 2)
        return chain;
    const sortable = slots.map((slot, order) => ({
        slot,
        order,
        expiring: workbuddySourceHasExpiringCredits(state, infos[slot].sourceId, now),
    }));
    const sorted = [...sortable].sort((a, b) => {
        const ea = a.expiring ? 0 : 1;
        const eb = b.expiring ? 0 : 1;
        if (ea !== eb)
            return ea - eb;
        return a.order - b.order;
    });
    if (sorted.every((item, pos) => item.slot === slots[pos]))
        return chain;
    const result = [...chain];
    slots.forEach((slot, pos) => {
        result[slot] = chain[sorted[pos].slot];
    });
    return result;
}
/** Look up the override policy for a subagent key, if any. */
function resolveSubagentOverride(state, subagentKey) {
    if (!subagentKey)
        return undefined;
    const overrides = state.subagentOverrides;
    if (!overrides || typeof overrides !== 'object')
        return undefined;
    const policy = overrides[subagentKey];
    if (!policy || typeof policy !== 'object')
        return undefined;
    return policy;
}
//# sourceMappingURL=costRouter.js.map