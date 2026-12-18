/**
 * Step 3 unified routing plan (Contract v1 §1–§4).
 * Pure TypeScript; zero I/O, zero Electron imports.
 *
 * Stages:
 *  1. Scope resolution (global lock → subagent lock → agent explicit → defaults)
 *  2. Hard eligibility gate + pool expansion + context budget
 *  3. Unified tuple comparator + provider priority diagnostics
 */
import type { HubState, HubToolName, PolicyDecision, ProviderConfig, ProviderModelSpec, ProvidersConfigFile, ThinkingLevel, TiersConfigFile, WorkbuddySourceId } from './types';
import { type WorkbuddyRoutingModelsInput } from './costRouter';
export interface RoutingConfigs {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
}
export type RoutingPlanChannel = 'hub_mcp' | 'native_subagent';
export type RoutingScopeSource = 'global_lock' | 'subagent_lock' | 'agent_explicit' | 'subagent_default' | 'global_default';
export type RoutingStrategy = 'single_target' | 'free_first' | 'free_then_cheap' | 'cheap_workhorse' | 'workbuddy_or_workhorse' | 'custom_tier';
export type RoutingRejectedCode = 'POLICY_DISABLED' | 'NO_CANDIDATES' | 'CLI_NOT_CONFIGURED' | 'CONTEXT_TOO_LARGE';
export interface RoutingPlanRequest {
    channel: RoutingPlanChannel;
    tool?: HubToolName | 'research' | (string & {});
    subagentKey?: string;
    selector?: string;
    engine?: string;
    tier?: string;
    workbuddyModel?: string;
    estimatedTokens: number;
    visibleProviderIds?: Set<string>;
    cliReady?: boolean;
    workbuddyModels?: WorkbuddyRoutingModelsInput;
    now?: number;
    nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
}
export interface ScopeDecision {
    source: RoutingScopeSource;
    strategy: RoutingStrategy;
    target: string;
    tierId?: string;
    isExplicitLock: boolean;
    isExplicitSingleTarget: boolean;
    isCliSingleLock: boolean;
    requestedWorkbuddyModel?: string;
    thinkingLevel?: ThinkingLevel;
    ignoredArgs?: string[];
}
export interface Candidate {
    nodeKey: string;
    provider: ProviderConfig;
    model: ProviderModelSpec;
    warning?: string;
    reason?: string;
    workbuddySource?: WorkbuddySourceId;
}
export interface EligibleNode extends Candidate {
    canonicalProviderId: string;
    bucket: 0 | 1 | 2;
    costFamily: 'workbuddy' | 'api';
    nativeCost: number;
    chainIndex: number;
    pinOrder?: number;
    autoSwitched?: boolean;
    overwriteDefault?: boolean;
}
export interface RankedCandidate extends EligibleNode {
    costTier: 'free' | 'cheap';
    blendedCost: number;
    expiringSoon?: boolean;
}
export interface RoutingDecisionMeta extends PolicyDecision {
    scopeSource: RoutingScopeSource;
    rejectedCode?: RoutingRejectedCode;
    skipped: Array<{
        nodeKey: string;
        reason: string;
    }>;
}
export interface RoutingPlanResult {
    allowed: boolean;
    scope: ScopeDecision;
    decisionMeta: RoutingDecisionMeta;
    candidates: RankedCandidate[];
}
export interface ProviderPriorityDiagnostics {
    staleOrderIds: string[];
    disabledOrderIds: string[];
    activeOrderIds: string[];
    matchingCount: number;
}
export interface ProviderPriorityEffectiveStatus {
    active: boolean;
    state: 'disabled' | 'active' | 'inactive_single_target_locked' | 'inactive_no_matching_providers';
    lockedTarget?: string;
    orderIds: string[];
    effectiveOrderIds: string[];
    staleOrderIds: string[];
    disabledOrderIds: string[];
    label: string;
}
export interface RankCandidatesOptions {
    preferExpiring?: boolean;
}
export interface BuildPlanCandidatesResult {
    scope: ScopeDecision;
    candidates: EligibleNode[];
    skipped: Array<{
        nodeKey: string;
        reason: string;
    }>;
    rejectedCode?: RoutingRejectedCode;
}
/** Normalize ONLY WorkBuddy aliases/suffixes; all other provider ids stay exact. */
export declare function canonicalProviderId(providerId: string): string;
/** WorkBuddy source order honoring providerPriority, else fixed CN → INTL. */
export declare function getWorkbuddySourceOrder(state: HubState): WorkbuddySourceId[];
/**
 * Context headroom budget: floor(window * maxPct) minus a reserved output
 * allowance (12k for CLI subagents, 4k for API, capped at 25% of window).
 */
export declare function computeContextBudget(model: ProviderModelSpec, driver: ProviderConfig['driver'], maxContextPct?: number): number;
/**
 * Rank eligible nodes using the unified tuple comparator.
 * Key 0 is always `pinOrder ?? 2`; strategy tuple follows.
 */
export declare function rankCandidates(nodes: EligibleNode[], strategy: RoutingStrategy, state: HubState, options?: RankCandidatesOptions): RankedCandidate[];
/** Legacy-compatible free_then_cheap node ranking entry point. */
export declare function rankFreeThenCheapNodes(nodes: EligibleNode[], state: HubState, options?: RankCandidatesOptions): RankedCandidate[];
export declare function diagnoseProviderPriority(priority: {
    enabled?: boolean;
    order?: string[];
} | undefined, configuredIds: readonly string[], disabledIds?: readonly string[]): ProviderPriorityDiagnostics;
export declare function getProviderPriorityEffectiveStatus(state: HubState, configs?: RoutingConfigs): ProviderPriorityEffectiveStatus;
export declare function resolveRoutingPlan(request: RoutingPlanRequest, state: HubState, configs?: RoutingConfigs): RoutingPlanResult;
/**
 * Build the gated eligible node pool without ranking (helper for 3b/3c).
 */
export declare function buildPlanCandidates(request: RoutingPlanRequest, state: HubState, configs?: RoutingConfigs): BuildPlanCandidatesResult;
//# sourceMappingURL=routingPlan.d.ts.map