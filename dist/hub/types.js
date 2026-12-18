"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.THINKING_LEVELS = exports.HUB_LIVE_DELTA_CHANNEL = exports.WORKBUDDY_LOW_COST_MAX_MULTIPLIER = exports.WORKBUDDY_PERMISSION_MODES = exports.WORKBUDDY_SOURCE_IDS = exports.WORKBUDDY_SOURCE_INTL = exports.WORKBUDDY_SOURCE_CN = exports.WORKBUDDY_EDITIONS = void 0;
exports.normalizeWorkbuddyEdition = normalizeWorkbuddyEdition;
exports.normalizeLockedTarget = normalizeLockedTarget;
exports.nodeKey = nodeKey;
exports.splitNodeKey = splitNodeKey;
exports.isThinkingLevel = isThinkingLevel;
exports.isProviderDisabled = isProviderDisabled;
exports.WORKBUDDY_EDITIONS = ['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA'];
/** Contract v1 §A — dual WorkBuddy virtual source ids. */
exports.WORKBUDDY_SOURCE_CN = 'workbuddy-cn';
exports.WORKBUDDY_SOURCE_INTL = 'workbuddy-intl';
exports.WORKBUDDY_SOURCE_IDS = [exports.WORKBUDDY_SOURCE_CN, exports.WORKBUDDY_SOURCE_INTL];
exports.WORKBUDDY_PERMISSION_MODES = [
    'acceptEdits',
    'bypassPermissions',
    'default',
    'plan',
    'dontAsk',
    'auto',
];
function normalizeWorkbuddyEdition(value) {
    if (typeof value !== 'string')
        return 'cn';
    const trimmed = value.trim();
    if (trimmed === 'intl' || trimmed === 'external')
        return 'intl';
    if (trimmed === 'cloudhosted')
        return 'cloudhosted';
    if (trimmed === 'selfhosted')
        return 'selfhosted';
    if (trimmed === 'iOA' || trimmed.toLowerCase() === 'ioa')
        return 'iOA';
    return 'cn';
}
/** Maximum WorkBuddy multiplier routed through the low-cost Workhorse tier. */
exports.WORKBUDDY_LOW_COST_MAX_MULTIPLIER = 0.35;
/**
 * Backward compatibility (Contract UI v3.3 §1.1): the standalone WorkBuddy CLI
 * tier/lock was merged into `cheap_workhorse`.
 */
function normalizeLockedTarget(target) {
    return typeof target === 'string' && target.trim() === 'workbuddy_cli'
        ? 'cheap_workhorse'
        : target;
}
/** IPC channel for the lightweight live-delta channel (additive; `hub:state` stays authoritative). */
exports.HUB_LIVE_DELTA_CHANNEL = 'hub:live-delta';
/** Node key used for cooldowns / candidate identity: `<providerId>:<modelId>`. */
function nodeKey(providerId, modelId) {
    return `${providerId}:${modelId}`;
}
/** Split a node key back into provider/model. Model ids may contain `:`. */
function splitNodeKey(key) {
    const index = key.indexOf(':');
    if (index < 0)
        return { providerId: key, modelId: '' };
    return { providerId: key.slice(0, index), modelId: key.slice(index + 1) };
}
exports.THINKING_LEVELS = ['off', 'low', 'medium', 'high'];
function isThinkingLevel(value) {
    return typeof value === 'string' && exports.THINKING_LEVELS.includes(value);
}
function canonicalWorkbuddyDisabledId(providerId) {
    if (!providerId)
        return null;
    const id = providerId.trim().toLowerCase();
    if (id === exports.WORKBUDDY_SOURCE_CN ||
        id === 'workbuddy' ||
        id === 'workbuddy_cli' ||
        id === 'workbuddy:active') {
        return exports.WORKBUDDY_SOURCE_CN;
    }
    if (id === exports.WORKBUDDY_SOURCE_INTL)
        return exports.WORKBUDDY_SOURCE_INTL;
    return null;
}
/** True when the user has explicitly disabled `providerId` in HubState. */
function isProviderDisabled(state, providerId) {
    if (!providerId || !Array.isArray(state.disabledProviders))
        return false;
    const disabled = state.disabledProviders;
    if (disabled.includes(providerId))
        return true;
    // Legacy `workbuddy`/`workbuddy_cli`/`workbuddy:active` alias -> `workbuddy-cn`.
    const canonical = canonicalWorkbuddyDisabledId(providerId);
    if (canonical && disabled.includes(canonical))
        return true;
    if (canonical === exports.WORKBUDDY_SOURCE_CN) {
        return (disabled.includes('workbuddy') ||
            disabled.includes('workbuddy_cli') ||
            disabled.includes('workbuddy:active'));
    }
    return false;
}
//# sourceMappingURL=types.js.map