"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.estimateRequestTokens = estimateRequestTokens;
exports.selectCandidates = selectCandidates;
exports.executeWithFallback = executeWithFallback;
const routingPlan_1 = require("./routingPlan");
/** Rough token estimate: ~3.5 chars/token plus prior history tokens. */
function estimateRequestTokens(prompt, context, historyTokens) {
    return Math.ceil((prompt.length + (context?.length ?? 0)) / 3.5) + (historyTokens ?? 0);
}
/**
 * Build the ordered candidate list for a request via the unified routing plan
 * (Contract v1 §7.2). Disabled/cooldown/context/visibility filtering and
 * strategy ranking all live in `resolveRoutingPlan`.
 */
function selectCandidates(options) {
    const plan = (0, routingPlan_1.resolveRoutingPlan)({
        channel: 'hub_mcp',
        engine: options.target,
        tier: options.tier,
        estimatedTokens: options.estimatedTokens,
        visibleProviderIds: options.visibleProviderIds,
        cliReady: true,
        workbuddyModels: options.workbuddyModels,
        now: options.now ?? Date.now(),
    }, options.state, options.configs);
    return plan.candidates.map((c) => ({
        nodeKey: c.nodeKey,
        provider: c.provider,
        model: c.model,
        ...(c.warning ? { warning: c.warning } : {}),
        ...(c.workbuddySource ? { workbuddySource: c.workbuddySource } : {}),
    }));
}
/**
 * Classify an error into a canonical Contract v1 reason token. The returned
 * `kind` is always one of: '429' | '503' | 'timeout' | 'quota_exhausted' |
 * 'context' | 'error'.
 */
function classifyError(error) {
    const e = (error ?? {});
    const status = typeof e.status === 'number' ? e.status : undefined;
    const code = typeof e.code === 'string' ? e.code : '';
    const message = typeof e.message === 'string' ? e.message : '';
    const retryAfterSec = typeof e.retryAfterSec === 'number' ? e.retryAfterSec : undefined;
    if (code === 'quota_exhausted' || /quota[_ ]?exhausted|insufficient[_ ]?(balance|quota|credits)/i.test(message))
        return { kind: 'quota_exhausted', retryAfterSec };
    if (status === 429 || code === 'rate_limit' || /rate[_ ]?limit|too many requests/i.test(message))
        return { kind: '429', retryAfterSec };
    if (status === 503 || code === 'unavailable' || /service unavailable|overloaded/i.test(message))
        return { kind: '503', retryAfterSec };
    if (status === 408 || code === 'timeout' || e.name === 'AbortError' || /timed? ?out/i.test(message))
        return { kind: 'timeout', retryAfterSec };
    if (code === 'context' || /context (window|length)|too many tokens/i.test(message))
        return { kind: 'context', retryAfterSec };
    if (status !== undefined && status >= 500)
        return { kind: '503', retryAfterSec };
    return { kind: 'error', retryAfterSec };
}
/**
 * Canonical fallback tokens. Both contract tokens (`429`, `503`, `timeout`,
 * `quota_exhausted`) and human aliases (`rate_limit`, `quota`, `server_error`)
 * normalize to the same canonical key so matching is symmetric.
 */
function canonicalFallbackToken(token) {
    const t = token.trim().toLowerCase();
    switch (t) {
        case '429':
        case 'rate_limit':
        case 'rate-limit':
        case 'ratelimit':
            return '429';
        case 'quota_exhausted':
        case 'quota':
        case 'quota-exhausted':
            return 'quota_exhausted';
        case '503':
        case 'server_error':
        case 'server-error':
        case 'error':
            return '503';
        case 'timeout':
        case 'timed_out':
        case 'timed-out':
            return 'timeout';
        default:
            return t;
    }
}
function shouldFallback(kind, fallbackOn) {
    const canonicalKind = canonicalFallbackToken(kind);
    const normalized = fallbackOn.map(canonicalFallbackToken);
    if (normalized.includes(canonicalKind))
        return true;
    // `quota_exhausted` and `429` are commonly grouped.
    if (canonicalKind === 'quota_exhausted' && normalized.includes('429'))
        return true;
    return false;
}
/**
 * Run candidates in order until one succeeds. On a fallback-eligible error the
 * node is cooled down and the next candidate is tried; otherwise the error is
 * rethrown immediately. Cooldown/switch callbacks receive the canonical
 * Contract v1 reason token.
 */
async function executeWithFallback(options) {
    const { candidates, fallbackOn, execute, onCooldown, onSwitch } = options;
    const attempts = [];
    if (!candidates.length)
        throw new Error('No eligible candidates for request.');
    let lastError;
    for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        try {
            const result = await execute(candidate, index);
            attempts.push({ nodeKey: candidate.nodeKey });
            return { result, candidate, attempts };
        }
        catch (error) {
            const { kind, retryAfterSec } = classifyError(error);
            const message = error instanceof Error ? error.message : String(error);
            attempts.push({ nodeKey: candidate.nodeKey, error: message });
            lastError = error;
            if (!shouldFallback(kind, fallbackOn))
                throw error;
            onCooldown(candidate.nodeKey, kind, retryAfterSec);
            const next = candidates[index + 1];
            if (next && onSwitch)
                onSwitch(candidate.nodeKey, next, kind);
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
//# sourceMappingURL=fallbackRouter.js.map