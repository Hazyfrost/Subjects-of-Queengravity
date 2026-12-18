/**
 * Cost-aware candidate ranking for per-subagent model switching (Contract UI v3.3 §1.1).
 * Pure TS, Node stdlib only; no Electron imports.
 *
 * Strategy: prefer Free models first, then Cheap models (ascending blended cost).
 * WorkBuddy CN/INTL virtual sources participate in both tiers:
 *  - `free_first`: WorkBuddy `0.00x` / `free_now` models (non-drifted, non-cooled-down)
 *  - `cheap_workhorse`: WorkBuddy low-multiplier models (`<= 0.35x`)
 */
import type { HubState, ProviderConfig, ProviderModelSpec, ProviderPriorityConfig, ProvidersConfigFile, SubagentOverridePolicy, TiersConfigFile, WorkbuddyRoutingModel, WorkbuddySourceId, WorkbuddySourceState } from './types';
export declare const WORKBUDDY_FREE_SENTINEL = "workbuddy:free";
export declare const WORKBUDDY_LOWCOST_SENTINEL = "workbuddy:lowcost";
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
export type WorkbuddyRoutingModelsInput = WorkbuddyRoutingModel[] | WorkbuddyRoutingModelsBySource;
export declare function isWorkbuddyRoutingModelsMap(input: unknown): input is WorkbuddyRoutingModelsBySource;
/** Canonical ordered source ids for a source-agnostic legacy selector (`CN` then `INTL`). */
export declare const WORKBUDDY_ROUTING_SOURCE_ORDER: readonly WorkbuddySourceId[];
/** Resolve the WorkBuddy virtual source owned by a provider config (if any). */
export declare function workbuddySourceForProvider(provider: ProviderConfig | undefined): WorkbuddySourceId | undefined;
/** Find the provider config backing a WorkBuddy virtual source (canonical first, then legacy). */
export declare function resolveWorkbuddyProviderForSource(providers: readonly ProviderConfig[] | undefined, sourceId: WorkbuddySourceId | string | null | undefined): ProviderConfig | undefined;
/** Read the per-source WorkBuddy state (legacy `state.workbuddy` mirrors CN). */
export declare function resolveWorkbuddySourceState(state: HubState | undefined, sourceId: WorkbuddySourceId | string | null | undefined): WorkbuddySourceState | undefined;
export declare function isWorkbuddySourceUnavailable(state: HubState, sourceId: WorkbuddySourceId | string | null | undefined): boolean;
/** True when a WorkBuddy source is disabled via any canonical/legacy alias. */
export declare function isWorkbuddySourceDisabled(state: HubState, sourceId: WorkbuddySourceId | string | null | undefined, providerId?: string): boolean;
/** True when a WorkBuddy source is enabled (not disabled/substituted), logged in, and healthy. */
export declare function isWorkbuddySourceEligible(state: HubState, sourceId: WorkbuddySourceId | string | null | undefined, provider?: ProviderConfig): boolean;
/** True when a provider config is visible for a given WorkBuddy source (aliases accepted). */
export declare function isWorkbuddyProviderVisible(visibleProviderIds: Set<string> | undefined, provider: ProviderConfig, sourceId?: WorkbuddySourceId | string | null): boolean;
type ExpiringCreditLike = {
    amount?: number;
    remaining?: number;
    total?: number;
    exhausted?: boolean;
    daysLeft?: number;
    hoursLeft?: number;
    expiresAt?: string;
};
/** True when any non-zero credit package expires within 48 hours. */
export declare function hasExpiringCreditsSoon(expiring: ReadonlyArray<ExpiringCreditLike> | undefined, now?: number): boolean;
/** True when a WorkBuddy source has credit packages expiring within 48h. */
export declare function workbuddySourceHasExpiringCredits(state: HubState, sourceId: WorkbuddySourceId | string | null | undefined, now?: number): boolean;
/** Order source ids, optionally putting sources with credits expiring <=48h first. */
export declare function orderedWorkbuddySourceIds(state: HubState, sourceIds: readonly WorkbuddySourceId[], options?: {
    preferExpiring?: boolean;
    now?: number;
}): WorkbuddySourceId[];
export type WorkbuddySentinelTier = 'free' | 'lowcost';
export interface ParsedWorkbuddySentinel {
    /** Expanded source order (legacy `workbuddy:*` expands CN then INTL). */
    sourceIds: WorkbuddySourceId[];
    tier: WorkbuddySentinelTier;
    legacy: boolean;
}
/** Parse `workbuddy:<tier>`, `workbuddy-cn:<tier>`, `workbuddy-intl:<tier>` sentinels. */
export declare function parseWorkbuddySentinelEntry(entry: string): ParsedWorkbuddySentinel | null;
/** True when a tier chain entry is a dynamic WorkBuddy model selector. */
export declare function isWorkbuddySentinelEntry(entry: string): boolean;
export interface ParsedWorkbuddyActive {
    sourceIds: WorkbuddySourceId[];
    legacy: boolean;
}
/** Parse `workbuddy:active`, `workbuddy-cn:active`, `workbuddy-intl:active`. */
export declare function parseWorkbuddyActiveEntry(entry: string): ParsedWorkbuddyActive | null;
export declare function isWorkbuddyActiveEntry(entry: string): boolean;
/** True when a routing lock/target names a WorkBuddy CLI source (bare/alias/active). */
export declare function isWorkbuddyCliLockTarget(target: string): boolean;
/** Default WorkBuddy routing metadata derived from the v2 model catalog. */
export declare function defaultWorkbuddyRoutingModels(): WorkbuddyRoutingModel[];
/** Resolve routing metadata for one WorkBuddy source (per-source map -> default catalog). */
export declare function resolveWorkbuddyModelsForSource(provided: WorkbuddyRoutingModelsInput | undefined, sourceId: WorkbuddySourceId | string | null | undefined): WorkbuddyRoutingModel[];
export declare function resolveWorkbuddyRoutingModels(provided?: WorkbuddyRoutingModelsInput, sourceId?: WorkbuddySourceId | string | null): WorkbuddyRoutingModel[];
export declare function isWorkbuddyModelEligible(model: WorkbuddyRoutingModel): boolean;
/** True when a WorkBuddy model is free (`0.00x` or `free_now`) and not drifted. */
export declare function isWorkbuddyModelFree(model: WorkbuddyRoutingModel): boolean;
/**
 * True when a WorkBuddy free model is exhausted today and before its `resetAt`.
 * `free_first` skips these models; explicit HUD locks keep working with a warning.
 */
export declare function isWorkbuddyFreeQuotaExhausted(model: WorkbuddyRoutingModel | undefined, now?: number): boolean;
/** Warning flag for an explicit lock that overrides today's free-quota stoploss. */
export declare function workbuddyFreeQuotaOverrideWarning(model: WorkbuddyRoutingModel | undefined, now?: number): string | undefined;
/**
 * Resolve one source's sentinel models (most-preferred first), honoring
 * eligibility, free/low-cost bounds, and today's free-quota stoploss.
 */
export declare function resolveWorkbuddySentinelModelsForSource(sentinel: string, sourceId: WorkbuddySourceId | string | null | undefined, workbuddyModels?: WorkbuddyRoutingModelsInput, now?: number): WorkbuddyRoutingModel[];
/**
 * Resolve a `workbuddy:free` / `workbuddy:lowcost` sentinel into ordered
 * WorkBuddy model metadata entries (most-preferred first).
 *
 * Per-source sentinels target one source. Legacy `workbuddy:*` expands CN then
 * INTL when a per-source models map is supplied; for a legacy single snapshot
 * array (or omitted snapshot) CN is used to preserve legacy behavior.
 */
export declare function resolveWorkbuddySentinelModels(sentinel: string, workbuddyModels?: WorkbuddyRoutingModelsInput, now?: number): WorkbuddyRoutingModel[];
export declare function findWorkbuddyRoutingModel(modelId: string, workbuddyModels?: WorkbuddyRoutingModelsInput, sourceId?: WorkbuddySourceId | string | null): WorkbuddyRoutingModel | undefined;
/**
 * Map a bare WorkBuddy model name back to the source that owns it. Checks an
 * explicit per-source snapshot first, then per-source state selection/whitelists,
 * then legacy snapshot (CN), then configured providers.
 */
export declare function findWorkbuddyModelOwnerSource(modelId: string, workbuddyModels?: WorkbuddyRoutingModelsInput, state?: HubState, providers?: readonly ProviderConfig[]): WorkbuddySourceId | undefined;
/** Alias kept for callers describing model-name → owning source routing. */
export declare function findWorkbuddyRoutingModelSource(modelId: string, workbuddyModels?: WorkbuddyRoutingModelsInput, state?: HubState, providers?: readonly ProviderConfig[]): WorkbuddySourceId | undefined;
/** Resolve a WorkBuddy model spec from provider config, synthesizing v2 catalog specs. */
export declare function workbuddyModelSpec(provider: ProviderConfig, modelId: string): ProviderModelSpec | undefined;
/** True when a node (or provider-wide wildcard cooldown) is still cooling down. */
export declare function isNodeCoolingDown(state: HubState, providerId: string, key: string, now: number): boolean;
/** Source-aware cooling check: matches provider id, canonical source id, and CN aliases. */
export declare function isWorkbuddyNodeCoolingDown(state: HubState, providerId: string, sourceId: WorkbuddySourceId | string | null | undefined, key: string, now: number): boolean;
/** True when a model is free (explicit flag, local provider, or zero price). */
export declare function isModelFree(provider: ProviderConfig, model: ProviderModelSpec): boolean;
/** Blended per-1M-token cost heuristic (input + 3x output). 0 for free models. */
export declare function blendedModelCost(provider: ProviderConfig, model: ProviderModelSpec): number;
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
    configs: {
        providers: ProvidersConfigFile;
        tiers: TiersConfigFile;
    };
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
export declare function rankFreeThenCheapCandidates(options: RankCandidatesOptions): RankedCandidate[];
/**
 * Stably reorder candidate items by user-defined provider priority.
 * Returns `candidates` unchanged when priority ordering is disabled or empty.
 */
export declare function applyProviderPriorityOrder<T extends {
    provider?: string | {
        id?: string;
    };
    providerId?: string;
}>(candidates: T[], priority?: ProviderPriorityConfig): T[];
/**
 * Stably reorder a fallback chain (provider IDs or `provider:model` keys) by
 * user-defined provider priority when enabled.
 */
export declare function applyProviderPriorityToChain(chain: string[], priority?: ProviderPriorityConfig): string[];
interface ChainEntryClassification {
    isFree: boolean;
    isWorkbuddy: boolean;
    isWorkbuddyPaid: boolean;
    sourceId?: WorkbuddySourceId;
}
/** Classify a tier-chain entry as free / paid (source-aware for WorkBuddy). */
export declare function classifyChainEntry(entry: string, state: HubState, providers: ProviderConfig[], workbuddyModels?: WorkbuddyRoutingModelsInput): ChainEntryClassification;
/**
 * Partition a `free_first` tier chain into free vs non-free entries, then apply
 * provider priority only within each group. Under `free_first`:
 *   WorkBuddy CN free -> WorkBuddy INTL free -> other free
 *   -> WorkBuddy paid/low-cost (expiring credits first, then CN/INTL) -> other paid
 * Unknown entries stay in the non-free group in their original relative order.
 */
export declare function applyFreeFirstProviderPriority(chain: string[], state: HubState, configs: {
    providers: ProvidersConfigFile;
}, priority?: ProviderPriorityConfig, workbuddyModels?: WorkbuddyRoutingModelsInput, now?: number): string[];
/**
 * Within a chain, stably move WorkBuddy paid/low-cost entries whose source has
 * credits expiring <=48h ahead of non-expiring WorkBuddy paid entries (keeping
 * their original chain slots relative to other providers).
 */
export declare function orderExpiringWorkbuddyPaidEntries(chain: string[], state: HubState, configs: {
    providers: ProvidersConfigFile;
}, workbuddyModels?: WorkbuddyRoutingModelsInput, now?: number): string[];
/** Look up the override policy for a subagent key, if any. */
export declare function resolveSubagentOverride(state: HubState, subagentKey: string | undefined): SubagentOverridePolicy | undefined;
export {};
//# sourceMappingURL=costRouter.d.ts.map