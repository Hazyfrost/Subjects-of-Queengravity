"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.WORKBUDDY_NATIVE_FALLBACK_WARNING = void 0;
exports.evaluatePolicy = evaluatePolicy;
exports.evaluateNativeSubagentPolicy = evaluateNativeSubagentPolicy;
const routingPlan_1 = require("./routingPlan");
/**
 * Two-layer policy: (1) global routing lock, (2) WorkBuddy model lock + whitelist.
 */
function evaluatePolicy(state, configs, request) {
    const plan = (0, routingPlan_1.resolveRoutingPlan)({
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
    }, state, configs);
    const { scopeSource: _scopeSource, rejectedCode: _rejectedCode, skipped: _skipped, ...decision } = plan.decisionMeta;
    return decision;
}
/** Kept for export compatibility; the native guard no longer emits this warning. */
exports.WORKBUDDY_NATIVE_FALLBACK_WARNING = 'WorkBuddy CLI locked -> falling back to Workhorse for native subagent';
const NATIVE_CLI_LOCK_REASON = (target) => `Routing locked to CLI source (${target}); use delegate_heavy_subagent instead.`;
/**
 * Native `invoke_subagent` guard, converged on the unified routing plan.
 * CLI-source locks are rejected; broad tiers and unlocked defaults stay allowed.
 */
function evaluateNativeSubagentPolicy(state, selector, configs) {
    const plan = (0, routingPlan_1.resolveRoutingPlan)({
        channel: 'native_subagent',
        selector,
        estimatedTokens: 0,
        cliReady: true,
    }, state, configs);
    const { scope, decisionMeta } = plan;
    if (decisionMeta.rejectedCode === 'POLICY_DISABLED') {
        return {
            allowed: false,
            reason: decisionMeta.reason,
            resolvedTarget: scope.target,
        };
    }
    const directPlan = (0, routingPlan_1.resolveRoutingPlan)({
        channel: 'native_subagent',
        selector,
        engine: selector,
        estimatedTokens: 0,
        cliReady: true,
    }, state, configs);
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
            reason: directPlan.decisionMeta.reason || NATIVE_CLI_LOCK_REASON(directPlan.scope.target),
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
//# sourceMappingURL=policyGuard.js.map