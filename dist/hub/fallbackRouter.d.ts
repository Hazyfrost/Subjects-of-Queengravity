/**
 * Fallback routing: token estimation, candidate selection, and sequential
 * execution with cooldown classification (Contract v1 §3; UI v3.3 §1.1).
 */
import type { HubState, ProviderConfig, ProviderModelSpec, ProvidersConfigFile, TiersConfigFile, WorkbuddySourceId } from './types';
import type { WorkbuddyRoutingModelsInput } from './costRouter';
export interface Candidate {
    nodeKey: string;
    provider: ProviderConfig;
    model: ProviderModelSpec;
    /** Explicit HUD lock warning flag (e.g. free_quota_exhausted_override). */
    warning?: string;
    /** Canonical WorkBuddy virtual source for WorkBuddy CLI candidates. */
    workbuddySource?: WorkbuddySourceId;
}
export interface SelectOptions {
    target: string;
    tier?: string;
    state: HubState;
    configs: {
        providers: ProvidersConfigFile;
        tiers: TiersConfigFile;
    };
    visibleProviderIds: Set<string>;
    estimatedTokens: number;
    now?: number;
    /** Live WorkBuddy routing metadata: per-source map or legacy single snapshot. */
    workbuddyModels?: WorkbuddyRoutingModelsInput;
}
/** Rough token estimate: ~3.5 chars/token plus prior history tokens. */
export declare function estimateRequestTokens(prompt: string, context?: string, historyTokens?: number): number;
/**
 * Build the ordered candidate list for a request via the unified routing plan
 * (Contract v1 §7.2). Disabled/cooldown/context/visibility filtering and
 * strategy ranking all live in `resolveRoutingPlan`.
 */
export declare function selectCandidates(options: SelectOptions): Candidate[];
export interface ExecuteOptions<T> {
    candidates: Candidate[];
    fallbackOn: string[];
    execute: (candidate: Candidate, index: number) => Promise<T>;
    onCooldown: (nodeKey: string, reason: string, retryAfterSec?: number) => void;
    onSwitch?: (fromNode: string, toCandidate: Candidate, reason: string) => void;
}
export interface ExecuteResult<T> {
    result: T;
    candidate: Candidate;
    attempts: Array<{
        nodeKey: string;
        error?: string;
    }>;
}
/**
 * Run candidates in order until one succeeds. On a fallback-eligible error the
 * node is cooled down and the next candidate is tried; otherwise the error is
 * rethrown immediately. Cooldown/switch callbacks receive the canonical
 * Contract v1 reason token.
 */
export declare function executeWithFallback<T>(options: ExecuteOptions<T>): Promise<ExecuteResult<T>>;
//# sourceMappingURL=fallbackRouter.d.ts.map