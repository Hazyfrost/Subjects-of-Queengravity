/**
 * Routing policy guard (Contract v1 §3, Decision 2A; Step 3c converged on routingPlan).
 * Pure functions over HubState + configs; no I/O.
 */
import type { HubState, PolicyDecision, ProvidersConfigFile, TiersConfigFile } from './types';
import type { WorkbuddyRoutingModelsInput } from './costRouter';
export interface PolicyRequest {
    tool: 'offload_fast_task' | 'delegate_heavy_subagent';
    engine?: string;
    tier?: string;
    workbuddyModel?: string;
    subagentKey?: string;
    /** Optional live WorkBuddy model metadata (per-source map or legacy snapshot). */
    workbuddyModels?: WorkbuddyRoutingModelsInput;
    /** Optional deterministic clock for cooldown checks. */
    now?: number;
}
interface Configs {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
}
/**
 * Two-layer policy: (1) global routing lock, (2) WorkBuddy model lock + whitelist.
 */
export declare function evaluatePolicy(state: HubState, configs: Configs, request: PolicyRequest): PolicyDecision;
/** Kept for export compatibility; the native guard no longer emits this warning. */
export declare const WORKBUDDY_NATIVE_FALLBACK_WARNING = "WorkBuddy CLI locked -> falling back to Workhorse for native subagent";
/**
 * Native `invoke_subagent` guard, converged on the unified routing plan.
 * CLI-source locks are rejected; broad tiers and unlocked defaults stay allowed.
 */
export declare function evaluateNativeSubagentPolicy(state: HubState, selector: string, configs?: Configs): {
    allowed: boolean;
    reason?: string;
    resolvedTarget?: string;
    warning?: string;
};
export {};
//# sourceMappingURL=policyGuard.d.ts.map