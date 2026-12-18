"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RECENT_TASK_LIMIT = void 0;
exports.formatCompactedSavedTokens = formatCompactedSavedTokens;
exports.renderCompactionBadge = renderCompactionBadge;
exports.providerCompactionSummary = providerCompactionSummary;
exports.activeTasks = activeTasks;
exports.recentTasks = recentTasks;
exports.renderTaskDrawer = renderTaskDrawer;
const types_1 = require("./types");
/** Contract v1 §F — legacy `workbuddy` aliases to `workbuddy-cn`; INTL stays isolated. */
function providerIdsAliasMatch(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b)
        return false;
    if (a === b)
        return true;
    const sourceA = (0, types_1.normalizeHudWorkbuddySourceId)(a);
    const sourceB = (0, types_1.normalizeHudWorkbuddySourceId)(b);
    return sourceA !== null && sourceB !== null && sourceA === sourceB;
}
function providerMatchesFilter(value, filter) {
    if (!filter)
        return true;
    if (value === filter)
        return true;
    return providerIdsAliasMatch(value, filter);
}
exports.RECENT_TASK_LIMIT = 5;
/** Contract UI v3.6 §2 — format saved tokens for the subtle compaction history pill. */
function formatCompactedSavedTokens(savedTokensEst) {
    const n = typeof savedTokensEst === 'number' && Number.isFinite(savedTokensEst) && savedTokensEst > 0
        ? savedTokensEst
        : 0;
    const k = n / 1000;
    const text = k >= 10 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
    return `~${text}k`;
}
/** Contract UI v3.6 §2 — subtle gray pill `Compressed ×N · 省 ~Xk` for compacted runs. */
function renderCompactionBadge(run) {
    if (!run)
        return '';
    const raw = Number(run.compactionCount ?? 0);
    if (!Number.isFinite(raw) || raw <= 0)
        return '';
    const count = Math.floor(raw);
    const saved = formatCompactedSavedTokens(run.savedTokensEst);
    return (`<span class="agy-hub-compaction-badge" data-agy-compaction-count="${(0, types_1.esc)(String(count))}" ` +
        `title="Context compacted \u00d7${count} \u00b7 saved ${(0, types_1.esc)(saved)} tokens">` +
        `Compressed \u00d7${(0, types_1.esc)(String(count))} \u00b7 \u7701 ${(0, types_1.esc)(saved)}</span>`);
}
/** Aggregate compaction metrics for a provider's task history rows. */
function providerCompactionSummary(snapshot, providerId) {
    const tasks = snapshot?.state?.tasks ?? [];
    let count = 0;
    let saved = 0;
    for (const task of tasks) {
        if (!task || (task.provider !== providerId && !providerIdsAliasMatch(task.provider, providerId)))
            continue;
        const c = Number(task.compactionCount ?? 0);
        if (!Number.isFinite(c) || c <= 0)
            continue;
        count += Math.floor(c);
        const s = Number(task.savedTokensEst ?? 0);
        if (Number.isFinite(s) && s > 0)
            saved += Math.floor(s);
    }
    return count > 0 ? { compactionCount: count, savedTokensEst: saved } : null;
}
function activeTasks(snapshot, providerId) {
    const filter = providerId && providerId !== 'overview' ? providerId : undefined;
    return (snapshot?.state.tasks ?? []).filter((t) => (t.status === 'running' || t.status === 'queued') && providerMatchesFilter(t.provider, filter));
}
function recentTasks(snapshot, providerId) {
    const filter = providerId && providerId !== 'overview' ? providerId : undefined;
    const tasks = snapshot?.state.tasks ?? [];
    return tasks
        .filter((t) => t.status !== 'running' && t.status !== 'queued' && providerMatchesFilter(t.provider, filter))
        .slice(-exports.RECENT_TASK_LIMIT)
        .reverse();
}
function statusIcon(status) {
    switch (status) {
        case 'running':
            return '\u{1F535}';
        case 'queued':
            return '\u23F3';
        case 'completed':
            return '\u2705';
        case 'failed':
            return '\u274C';
        case 'aborted':
            return '\u26D4';
        case 'interrupted':
            return '\u26A0';
        default:
            return '\u2022';
    }
}
function activityStatusIcon(status) {
    switch (status) {
        case 'running':
            return '\u{1F535}';
        case 'waiting':
            return '\u23F3';
        case 'completed':
            return '\u2705';
        case 'failed':
            return '\u274C';
        case 'aborted':
            return '\u26D4';
        case 'recovered':
            return '\u267B';
        default:
            return '\u2022';
    }
}
function taskHtml(task, now) {
    const tokens = task.tokens
        ? `in ${(0, types_1.formatTokens)(task.tokens.input)} · out ${(0, types_1.formatTokens)(task.tokens.output)}`
        : '';
    const spent = task.spent ?? (task.spentCredits !== undefined ? `${task.spentCredits} cr` : '');
    const logs = (task.logs ?? []).slice(-20).join('\n');
    const abortable = task.status === 'running' || task.status === 'queued';
    const recoverable = task.status === 'failed' || task.status === 'aborted' || task.status === 'interrupted';
    const age = Math.max(0, Math.round((now - Date.parse(task.startedAt || '')) / 1000));
    const meta = [task.tier, task.provider, (0, types_1.shortName)(task.model, 18), spent, tokens, age ? `${age}s` : '']
        .filter(Boolean)
        .join(' · ');
    const compactionBadge = renderCompactionBadge(task);
    return (`<div class="agy-hub-task" data-agy-hub-task="${(0, types_1.esc)(task.taskId)}" data-agy-hub-status="${(0, types_1.esc)(task.status)}">` +
        `<div class="agy-hub-task-head">` +
        `<span>${statusIcon(task.status)}</span>` +
        `<span class="agy-hub-task-id">${(0, types_1.esc)(task.taskId)}</span>` +
        (abortable
            ? `<button class="agy-hub-abort" data-agy-hub-control="abort" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}">Abort</button>`
            : `<span class="agy-hub-provider-meta">${(0, types_1.esc)(task.status)}</span>`) +
        (recoverable
            ? `<button class="agy-hub-recover" data-agy-hub-control="recover-activity" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}">Recover</button>`
            : '') +
        `</div>` +
        `<div class="agy-hub-provider-meta">${(0, types_1.esc)(meta)}${compactionBadge ? ` ${compactionBadge}` : ''}</div>` +
        (task.error ? `<div class="agy-hub-provider-meta">\u26A0 ${(0, types_1.esc)(task.error)}</div>` : '') +
        (logs ? `<div class="agy-hub-task-logs">${(0, types_1.esc)(logs)}</div>` : '') +
        `</div>`);
}
function activityHtml(activity, now) {
    const active = activity.status === 'running' || activity.status === 'waiting';
    const recoverable = !!activity.anomaly || activity.status === 'failed' || activity.status === 'aborted';
    const speed = activity.tokensPerSec !== undefined && Number.isFinite(activity.tokensPerSec)
        ? `${activity.tokensPerSec.toFixed(1)} tok/s`
        : '';
    const context = activity.contextUsagePct !== undefined && Number.isFinite(activity.contextUsagePct)
        ? `ctx ${Math.round(activity.contextUsagePct)}%`
        : '';
    const tokens = `in ${(0, types_1.formatTokens)(activity.inputTokens)} · out ${(0, types_1.formatTokens)(activity.outputTokens)}`;
    const age = Math.max(0, Math.round((now - activity.startedAt) / 1000));
    const meta = [
        activity.source,
        (0, types_1.shortName)(activity.providerId, 12),
        (0, types_1.shortName)(activity.modelId, 18),
        speed,
        context,
        tokens,
        age ? `${age}s` : '',
    ]
        .filter(Boolean)
        .join(' · ');
    const anomaly = activity.anomaly
        ? `<div class="agy-hub-provider-meta">\u26A0 ${(0, types_1.esc)(activity.anomaly.kind)}: ${(0, types_1.esc)(activity.anomaly.message)}</div>`
        : '';
    return (`<div class="agy-hub-task" data-agy-hub-activity="${(0, types_1.esc)(activity.id)}" data-agy-hub-status="${(0, types_1.esc)(activity.status)}">` +
        `<div class="agy-hub-task-head">` +
        `<span>${activityStatusIcon(activity.status)}</span>` +
        `<span class="agy-hub-task-id">${(0, types_1.esc)(activity.id)}</span>` +
        (active
            ? `<button class="agy-hub-abort" data-agy-hub-control="abort-activity" data-agy-hub-value="${(0, types_1.esc)(activity.id)}">Abort</button>`
            : `<span class="agy-hub-provider-meta">${(0, types_1.esc)(activity.status)}</span>`) +
        (recoverable
            ? `<button class="agy-hub-recover" data-agy-hub-control="recover-activity" data-agy-hub-value="${(0, types_1.esc)(activity.id)}">Recover</button>`
            : '') +
        `</div>` +
        `<div class="agy-hub-provider-meta">${(0, types_1.esc)(meta)}</div>` +
        anomaly +
        `</div>`);
}
/** Bottom task drawer: active subagents + running/queued tasks first, then the most recent finished. */
function renderTaskDrawer(snapshot, now, providerId) {
    const filter = providerId && providerId !== 'overview' ? providerId : undefined;
    const activities = (snapshot?.activeSubagents ?? []).filter((a) => providerMatchesFilter(a.providerId, filter));
    const activityIds = new Set(activities.map((a) => a.id));
    const running = activeTasks(snapshot, filter).filter((t) => !activityIds.has(t.taskId));
    const recent = recentTasks(snapshot, filter).filter((t) => !activityIds.has(t.taskId));
    const activeCount = activities.filter((a) => a.status === 'running' || a.status === 'waiting').length;
    const body = activities.length || running.length || recent.length
        ? [
            ...activities.map((activity) => activityHtml(activity, now)),
            ...running.map((task) => taskHtml(task, now)),
            ...recent.map((task) => taskHtml(task, now)),
        ].join('')
        : `<div class="agy-hub-empty">No subagent tasks yet.</div>`;
    return (`<div class="agy-hub-drawer">` +
        `<div class="agy-ds-section">Tasks (${activeCount + running.length} active)</div>` +
        body +
        `</div>`);
}
//# sourceMappingURL=taskDrawer.js.map