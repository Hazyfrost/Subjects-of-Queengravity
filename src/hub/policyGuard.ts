/**
 * Routing policy guard (Contract v1 §3, Decision 2A; Step 3c converged on routingPlan).
 * Pure functions over HubState + configs; no I/O.
 */
import type {
  HubState,
  PolicyDecision,
  ProvidersConfigFile,
  TiersConfigFile,
} from './types';
import type { WorkbuddyRoutingModelsInput } from './costRouter';
import { resolveRoutingPlan } from './routingPlan';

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
export function evaluatePolicy(state: HubState, configs: Configs, request: PolicyRequest): PolicyDecision {
  const plan = resolveRoutingPlan(
    {
      channel: 'hub_mcp',
      tool: request.tool,
      subagentKey: request.subagentKey,
      engine: request.engine,
      tier: request.tier,
      workbuddyModel: request.workbuddyModel,
      estimatedTokens: 0,
      visibleProviderIds: new Set(configs.providers.providers.map((p) => p.id)),
      cliReady: true,
      workbuddyModels: request.workbuddyModels,
      now: request.now,
    },
    state,
    configs,
  );
  const {
    scopeSource: _scopeSource,
    rejectedCode: _rejectedCode,
    skipped: _skipped,
    ...decision
  } = plan.decisionMeta;
  return decision;
}

/** Kept for export compatibility; the native guard no longer emits this warning. */
export const WORKBUDDY_NATIVE_FALLBACK_WARNING =
  'WorkBuddy CLI locked -> falling back to Workhorse for native subagent';

const NATIVE_CLI_LOCK_REASON = (target: string) =>
  `Routing locked to CLI source (${target}); use delegate_heavy_subagent instead.`;

/**
 * Native `invoke_subagent` guard, converged on the unified routing plan.
 * CLI-source locks are rejected; broad tiers and unlocked defaults stay allowed.
 */
export function evaluateNativeSubagentPolicy(
  state: HubState,
  selector: string,
  configs?: Configs,
): { allowed: boolean; reason?: string; resolvedTarget?: string; warning?: string } {
  const plan = resolveRoutingPlan(
    {
      channel: 'native_subagent',
      selector,
      estimatedTokens: 0,
      cliReady: true,
    },
    state,
    configs,
  );
  const { scope, decisionMeta } = plan;

  if (decisionMeta.rejectedCode === 'POLICY_DISABLED') {
    return {
      allowed: false,
      reason: decisionMeta.reason,
      resolvedTarget: scope.target,
    };
  }
  const directPlan = resolveRoutingPlan(
    {
      channel: 'native_subagent',
      selector,
      engine: selector,
      estimatedTokens: 0,
      cliReady: true,
    },
    state,
    configs,
  );
  if (directPlan.decisionMeta.rejectedCode === 'POLICY_DISABLED') {
    return {
      allowed: false,
      reason: directPlan.decisionMeta.reason,
      resolvedTarget: directPlan.scope.target,
    };
  }
  if (directPlan.scope.isCliSingleLock) {
    return {
      allowed: false,
      reason:
        directPlan.decisionMeta.reason || NATIVE_CLI_LOCK_REASON(directPlan.scope.target),
      resolvedTarget: directPlan.scope.target,
    };
  }
  if (scope.isCliSingleLock) {
    return {
      allowed: false,
      reason: decisionMeta.reason || NATIVE_CLI_LOCK_REASON(scope.target),
      resolvedTarget: scope.target,
    };
  }
  if (scope.source === 'global_lock' || scope.source === 'subagent_lock') {
    return { allowed: true, resolvedTarget: scope.target };
  }
  if (scope.strategy === 'free_then_cheap') {
    return { allowed: true, resolvedTarget: 'tier:free_then_cheap' };
  }
  return { allowed: true, resolvedTarget: selector };
}
