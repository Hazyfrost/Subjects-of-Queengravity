"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderWorkbuddyLocalUiHtml = renderWorkbuddyLocalUiHtml;
exports.handleHubRequest = handleHubRequest;
const node_crypto_1 = require("node:crypto");
const telemetry_1 = require("./telemetry");
const hudVisualState_1 = require("./hudVisualState");
const workbuddyFreeQuota_1 = require("./workbuddyFreeQuota");
const oauthCredits_1 = require("./quota/oauthCredits");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const timezone_1 = require("./timezone");
const contextCompactor_1 = require("./contextCompactor");
const MAX_BODY_BYTES = 512 * 1024;
const HEARTBEAT_MS = 25000;
const MAX_SSE_BUFFERED_BYTES = 262144;
const ANALYTICS_RANGES = ['hour', 'week', 'month', 'year'];
const TELEMETRY_PHASES = ['start', 'end', 'error'];
function safeEqual(a, b) {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length)
        return false;
    return (0, node_crypto_1.timingSafeEqual)(bufA, bufB);
}
function sendJson(res, status, body) {
    if (res.writableEnded || res.destroyed)
        return;
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(payload);
}
function sendHtml(res, status, html) {
    if (res.writableEnded || res.destroyed)
        return;
    res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    });
    res.end(html);
}
function isSameOriginLoopback(origin, host) {
    if (!origin || typeof host !== 'string')
        return false;
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host))
        return false;
    return origin === `http://${host}` || origin === `https://${host}`;
}
/**
 * Lightweight local WorkBuddy free-quota UI (Contract UI v3.4 §1.3).
 * Renders at `GET /_hub/ui#workbuddy` with manual cap override, a 14-day
 * sample table, and sanitized field-name diagnostics. All DOM writes use
 * `textContent`; no external resources are loaded.
 */
function renderWorkbuddyLocalUiHtml(token) {
    const tokenLiteral = JSON.stringify(String(token ?? '')).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Subagent Hub — WorkBuddy Free Quota</title>
<style>
  body { font: 13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; margin: 0; padding: 18px; background: #0f1419; color: #e6edf3; }
  main { max-width: 1120px; margin: 0 auto; }
  h1 { font-size: 19px; margin: 0 0 6px; }
  h2 { font-size: 15px; margin: 22px 0 8px; color: #8fb7ff; }
  p { color: #9fb0c0; margin: 4px 0 10px; }
  section { background: #161d25; border: 1px solid #263241; border-radius: 10px; padding: 16px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #263241; vertical-align: top; }
  th { color: #9fb0c0; font-weight: 600; font-size: 12px; }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover { background: #1d2733; }
  tr.selected { background: #1f2d3d; }
  input, select, button { font: inherit; background: #0f1419; color: #e6edf3; border: 1px solid #33465a; border-radius: 6px; padding: 5px 8px; }
  button { cursor: pointer; background: #1c3350; border-color: #2a4d74; }
  button:hover { background: #244468; }
  button.secondary { background: #242e3a; border-color: #3a4b5e; }
  form { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #9fb0c0; }
  pre { background: #0b1015; border: 1px solid #263241; border-radius: 8px; padding: 10px; overflow: auto; max-height: 360px; font-size: 12px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; border: 1px solid #33465a; }
  .badge--warn { color: #f3c46b; border-color: #725b2a; }
  .badge--bad { color: #ff8e8e; border-color: #733636; }
  .badge--ok { color: #7bd88f; border-color: #2f6a42; }
  .muted { color: #8296a8; }
</style>
</head>
<body>
<main>
<section id="workbuddy" data-section="workbuddy">
  <h1>WorkBuddy Free Quota</h1>
  <p>Local diagnostics and manual cap override. Field-name diagnostics never contain values, tokens, or cookies.</p>
  <div id="wb-status" class="muted">Loading snapshot...</div>
  <table id="wb-models-table">
    <thead><tr><th>Model</th><th>Mode</th><th>Unit</th><th>Server / Cap</th><th>Used</th><th>Status</th><th>Samples</th></tr></thead>
    <tbody id="wb-models-body"></tbody>
  </table>

  <h2>Manual Cap Override</h2>
  <form id="wb-override-form">
    <label>Model ID<input id="wb-model-id" name="modelId" placeholder="Hy4 flash" autocomplete="off" /></label>
    <label>Unit
      <select id="wb-unit" name="unit">
        <option value="billable_tokens">billable_tokens</option>
        <option value="total_tokens">total_tokens</option>
        <option value="input_tokens">input_tokens</option>
        <option value="cache_read_tokens">cache_read_tokens</option>
        <option value="output_tokens">output_tokens</option>
        <option value="requests">requests</option>
        <option value="percent">percent</option>
      </select>
    </label>
    <label>Cap value<input id="wb-value" name="value" type="number" min="0.000001" step="any" placeholder="250000" /></label>
    <button type="submit">Save Override</button>
    <button type="button" id="wb-clear-override" class="secondary">Clear Override</button>
    <button type="button" id="wb-reset-day" class="secondary">Reset Today</button>
  </form>

  <h2>14-Day Cap Samples</h2>
  <table id="wb-samples">
    <thead><tr><th>Date</th><th>Unit</th><th>Value</th><th>Billable</th><th>Total</th><th>Input</th><th>Cache Read</th><th>Output</th><th>Requests</th><th>Reason</th></tr></thead>
    <tbody id="wb-samples-body"></tbody>
  </table>

  <h2>Sanitized Field-Name Diagnostics</h2>
  <p>Sanitized field-name tree only — no values, auth tokens, or cookies.</p>
  <pre id="wb-inspect-fields">Loading...</pre>
</section>
</main>
<script>
(function () {
  var HUB_TOKEN = ${tokenLiteral};
  var selectedModelId = '';

  function authHeaders(hasJson) {
    var headers = { Authorization: 'Bearer ' + HUB_TOKEN };
    if (hasJson) headers['Content-Type'] = 'application/json';
    return headers;
  }

  function api(path, method, body) {
    var opts = { method: method || 'GET', headers: authHeaders(body !== undefined) };
    if (body !== undefined) opts.body = JSON.stringify(body);
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function td(text, cls) {
    var cell = document.createElement('td');
    cell.textContent = text === undefined || text === null ? '' : String(text);
    if (cls) cell.className = cls;
    return cell;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtNum(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '-';
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\\.0$/, '') + 'k';
    return String(Math.round(n * 100) / 100);
  }

  function usedInUnit(q, unit) {
    if (!q) return 0;
    if (unit === 'total_tokens') return q.usedTotalTokens || 0;
    if (unit === 'input_tokens') return q.usedInputTokens || 0;
    if (unit === 'cache_read_tokens') return q.usedCacheReadTokens || 0;
    if (unit === 'output_tokens') return q.usedOutputTokens || 0;
    if (unit === 'requests') return q.usedRequests || 0;
    return q.usedBillableTokens || 0;
  }

  function renderModels(snapshot) {
    var body = document.getElementById('wb-models-body');
    clearChildren(body);
    var quotas = (snapshot && snapshot.freeQuotas) || {};
    var ids = Object.keys(quotas).sort();
    document.getElementById('wb-status').textContent = ids.length
      ? 'Loaded ' + ids.length + ' tracked free model(s).'
      : 'No free-quota samples recorded yet.';
    if (!selectedModelId && ids.length) selectedModelId = ids[0];
    ids.forEach(function (id) {
      var q = quotas[id];
      var cap = q.manualCapOverride || q.learnedCap;
      var unit = (cap && cap.unit) || q.serverUnit || q.unit || 'billable_tokens';
      var serverPart = (q.serverRemaining !== undefined || q.serverLimit !== undefined)
        ? (fmtNum(q.serverRemaining) + ' / ' + fmtNum(q.serverLimit))
        : (cap ? ('~' + fmtNum(cap.value) + (cap === q.manualCapOverride ? ' (manual)' : ' (learned)')) : '—');
      var usedPart = fmtNum(usedInUnit(q, unit)) + ' ' + unit;
      var statusText = q.exhaustedToday ? ('exhausted · ' + (q.exhaustedReason || '') + ' · resets ' + (q.resetAt || '')) : (q.nearLimitWarned ? 'near limit (>=85%)' : 'ok');
      var tr = document.createElement('tr');
      tr.className = 'clickable' + (id === selectedModelId ? ' selected' : '');
      tr.addEventListener('click', function () {
        selectedModelId = id;
        renderModels(snapshot);
        renderAll();
      });
      tr.appendChild(td(id));
      tr.appendChild(td(q.mode));
      tr.appendChild(td(unit));
      tr.appendChild(td(serverPart));
      tr.appendChild(td(usedPart));
      tr.appendChild(td(statusText, q.exhaustedToday ? 'badge badge--bad' : (q.nearLimitWarned ? 'badge badge--warn' : 'badge badge--ok')));
      tr.appendChild(td((q.recentSamples || []).length + ' / 14'));
      body.appendChild(tr);
    });
    var modelInput = document.getElementById('wb-model-id');
    if (modelInput && !modelInput.value && selectedModelId) modelInput.value = selectedModelId;
    if (selectedModelId && !quotas[selectedModelId] && ids.length) selectedModelId = ids[0];
  }

  function renderSamples(snapshot) {
    var body = document.getElementById('wb-samples-body');
    clearChildren(body);
    var quotas = (snapshot && snapshot.freeQuotas) || {};
    var q = quotas[selectedModelId];
    var samples = (q && q.recentSamples) || [];
    if (!samples.length) {
      var tr = document.createElement('tr');
      tr.appendChild(td('No exhaustion samples yet for ' + (selectedModelId || '—'), 'muted'));
      tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td(''));
      tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td(''));
      body.appendChild(tr);
      return;
    }
    samples.slice().reverse().forEach(function (s) {
      var tr = document.createElement('tr');
      tr.appendChild(td(s.date));
      tr.appendChild(td(s.unit));
      tr.appendChild(td(fmtNum(s.value)));
      tr.appendChild(td(fmtNum(s.billableTokens)));
      tr.appendChild(td(fmtNum(s.totalTokens)));
      tr.appendChild(td(fmtNum(s.inputTokens)));
      tr.appendChild(td(fmtNum(s.cacheReadTokens)));
      tr.appendChild(td(fmtNum(s.outputTokens)));
      tr.appendChild(td(s.requests));
      tr.appendChild(td(s.reason || ''));
      body.appendChild(tr);
    });
  }

  function renderInspect(inspection) {
    var pre = document.getElementById('wb-inspect-fields');
    pre.textContent = JSON.stringify({
      sanitized: inspection.sanitized === true,
      sources: inspection.sources || [],
      fieldPaths: inspection.fieldPaths || [],
      tree: inspection.tree || []
    }, null, 2);
  }

  function refreshInspect() {
    return api('/_hub/workbuddy/free-quota/inspect-fields', 'GET')
      .then(renderInspect)
      .catch(function (err) { document.getElementById('wb-inspect-fields').textContent = String(err.message || err); });
  }

  function renderAll() {
    return api('/_hub/workbuddy/snapshot', 'GET').then(function (snapshot) {
      renderModels(snapshot);
      renderSamples(snapshot);
      return snapshot;
    }).catch(function (err) {
      document.getElementById('wb-status').textContent = 'Error: ' + (err.message || err);
    });
  }

  document.getElementById('wb-override-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var modelId = document.getElementById('wb-model-id').value.trim();
    var unit = document.getElementById('wb-unit').value;
    var value = Number(document.getElementById('wb-value').value);
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/override', 'PUT', { modelId: modelId, unit: unit, value: value })
      .then(function () { selectedModelId = modelId; return renderAll(); })
      .catch(function (err) { alert('Override failed: ' + (err.message || err)); });
  });

  document.getElementById('wb-clear-override').addEventListener('click', function () {
    var modelId = document.getElementById('wb-model-id').value.trim() || selectedModelId;
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/override?modelId=' + encodeURIComponent(modelId), 'DELETE')
      .then(renderAll)
      .catch(function (err) { alert('Clear failed: ' + (err.message || err)); });
  });

  document.getElementById('wb-reset-day').addEventListener('click', function () {
    var modelId = document.getElementById('wb-model-id').value.trim() || selectedModelId;
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/reset-day', 'POST', { modelId: modelId })
      .then(function () { selectedModelId = modelId; return renderAll(); })
      .catch(function (err) { alert('Reset failed: ' + (err.message || err)); });
  });

  renderAll().then(refreshInspect);
})();
</script>
</body>
</html>
`;
}
function readBody(req, signal) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        const onAbort = () => reject(new Error('request aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                req.destroy();
                reject(new Error('payload too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            signal.removeEventListener('abort', onAbort);
            if (!chunks.length)
                return resolve({});
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                resolve(parsed && typeof parsed === 'object' ? parsed : {});
            }
            catch {
                reject(new Error('invalid json'));
            }
        });
        req.on('error', (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}
function str(value) {
    return typeof value === 'string' && value ? value : undefined;
}
function strArray(value) {
    return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : undefined;
}
function pickWorkbuddyDriver(options, sourceId) {
    const quota = options.quota;
    if (quota && typeof quota.getOAuthCredits === 'function') {
        return quota.getOAuthCredits(sourceId);
    }
    return quota?.oauthCredits;
}
function pickWorkbuddyModelsManager(options, sourceId) {
    const bySource = options.workbuddyModelsBySource;
    if (bySource)
        return bySource[sourceId];
    return sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ? options.workbuddyModels : undefined;
}
function getActiveWorkbuddySource(options) {
    try {
        const store = options.store;
        const direct = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(store.getWorkbuddyActiveSource?.());
        if (direct)
            return direct;
        const snapshot = options.store.getPublicSnapshot?.();
        return ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(snapshot?.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    }
    catch {
        return workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    }
}
function resolveWorkbuddyRequestSource(options, body, url) {
    const candidates = [
        body?.sourceId,
        body?.providerId,
        body?.source,
        url.searchParams.get('sourceId'),
        url.searchParams.get('providerId'),
        url.searchParams.get('source'),
    ];
    for (const candidate of candidates) {
        const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate);
        if (normalized)
            return { sourceId: normalized, explicit: true };
    }
    return { sourceId: getActiveWorkbuddySource(options), explicit: false };
}
function workbuddySourceMeta(sourceId) {
    return { sourceId, source: sourceId, edition: (0, workbuddyProfiles_1.editionForSourceId)(sourceId) };
}
function resolveCompactionConfig(options) {
    if (typeof options.getCompactionConfig === 'function')
        return options.getCompactionConfig();
    if (options.compaction)
        return options.compaction;
    const storeGetter = options.store
        .getCompactionConfig;
    if (typeof storeGetter === 'function')
        return storeGetter.call(options.store);
    return (0, contextCompactor_1.createDefaultCompactionConfig)();
}
/**
 * Merge telemetry + HUD visual telemetry into a public snapshot
 * (Contract v2 §1, §5; Contract UI v3.2 §3).
 */
function enrichSnapshot(snapshot, options, tracker) {
    const at = options.now ? options.now() : Date.now();
    let enriched = snapshot;
    const telemetrySnapshot = options.telemetry?.getSnapshot(at);
    const dailyStats = options.analytics?.getProviderDailyStats(at);
    const deepseekStats = options.getDeepseekStats?.() ?? enriched.deepseekStats;
    if (telemetrySnapshot || dailyStats) {
        const baseStats = (0, telemetry_1.buildProviderStats)(telemetrySnapshot?.providerStats, dailyStats, enriched.providers.map((provider) => provider.id));
        const providerStats = (0, telemetry_1.applyDeepseekStatsFallback)(baseStats, deepseekStats);
        enriched = {
            ...enriched,
            ...(telemetrySnapshot
                ? {
                    activeSubagents: telemetrySnapshot.activeSubagents,
                    errorAgentCount: telemetrySnapshot.errorAgentCount,
                    tokensPerSec: telemetrySnapshot.tokensPerSec,
                    ...(telemetrySnapshot.lastSessionTopBurn
                        ? { lastSessionTopBurn: telemetrySnapshot.lastSessionTopBurn }
                        : {}),
                }
                : {}),
            providerStats,
        };
    }
    if (options.analytics) {
        const currencyByProvider = {};
        const quotas = enriched.state?.quotas;
        if (quotas && typeof quotas === 'object') {
            for (const [providerId, quotaSnapshot] of Object.entries(quotas)) {
                if (quotaSnapshot && typeof quotaSnapshot.currency === 'string' && quotaSnapshot.currency) {
                    currencyByProvider[providerId] = quotaSnapshot.currency;
                }
            }
        }
        const windowStats = options.analytics.getWindowStats(at, {
            currencyByProvider,
            providerIds: (enriched.providers ?? []).map((provider) => provider.id),
            deepseekStats,
        });
        enriched = { ...enriched, windowStats };
    }
    const activeSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(enriched.workbuddyActiveSource) ?? getActiveWorkbuddySource(options);
    const quadsBySource = {};
    const modelsBySourceSnapshot = {};
    let enrichedSources = enriched.workbuddySources;
    const shouldEnrichSources = Boolean(enrichedSources) || Boolean(options.workbuddyModelsBySource) || Boolean(options.hubDir);
    if (shouldEnrichSources) {
        const nextSources = { ...(enrichedSources ?? {}) };
        let nextState = enriched.state;
        let stateChanged = false;
        for (const sourceId of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
            const existing = nextSources[sourceId] ?? {
                providerId: sourceId,
                label: (0, workbuddyProfiles_1.labelForWorkbuddySource)(sourceId),
                edition: (0, workbuddyProfiles_1.editionForSourceId)(sourceId),
                loggedIn: false,
                profileDir: options.hubDir ? (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(options.hubDir, sourceId) : '',
                profileIsolated: true,
                resetTimezone: sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
                    ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
                    : timezone_1.DEFAULT_RESET_TIMEZONE_CN,
                selectedModel: 'workbuddy-default',
            };
            const profileDir = existing.profileDir || (options.hubDir ? (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(options.hubDir, sourceId) : '');
            const sourceState = nextState?.workbuddySources?.[sourceId] ??
                (sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ? nextState?.workbuddy : undefined);
            const existingAuth = existing.auth;
            const auth = existingAuth
                ? (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(existingAuth)
                : (0, workbuddyProfiles_1.reconcileWorkbuddyAuthForProfile)(profileDir, sourceState?.auth, sourceState?.loggedIn ?? existing.loggedIn);
            const loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(auth.state);
            const persistedAuth = sourceState?.auth
                ? (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(sourceState.auth)
                : undefined;
            const authDiffers = !persistedAuth ||
                persistedAuth.state !== auth.state ||
                persistedAuth.verifiedAt !== auth.verifiedAt ||
                persistedAuth.lastAuthError !== auth.lastAuthError ||
                persistedAuth.lastErrorCode !== auth.lastErrorCode;
            if (authDiffers) {
                try {
                    options.store.setWorkbuddyConfig({ auth }, sourceId);
                }
                catch {
                    /* best-effort persistence */
                }
            }
            existing.auth = auth;
            existing.loggedIn = loggedIn;
            const resetTimezone = (0, timezone_1.normalizeResetTimezone)(existing.resetTimezone ?? sourceState?.resetTimezone, sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
                ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
                : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
            if (nextState && sourceState && (sourceState.loggedIn !== loggedIn || authDiffers)) {
                const updatedSource = { ...sourceState, loggedIn, auth };
                const prevSources = nextState.workbuddySources ?? {};
                nextState = {
                    ...nextState,
                    ...(sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ? { workbuddy: updatedSource } : {}),
                    workbuddySources: {
                        ...prevSources,
                        [sourceId]: updatedSource,
                    },
                };
                stateChanged = true;
            }
            const driver = pickWorkbuddyDriver(options, sourceId);
            const manager = pickWorkbuddyModelsManager(options, sourceId);
            let quad;
            try {
                const discoveredQuad = driver?.getQuadState?.(at, { includeLedgerSeen: false });
                quad = discoveredQuad !== undefined ? (0, oauthCredits_1.projectPublicWorkbuddyQuad)(discoveredQuad) : undefined;
                if (quad !== undefined)
                    quadsBySource[sourceId] = quad;
            }
            catch {
                /* WorkBuddy quad telemetry is best-effort */
            }
            let modelsSnapshot;
            try {
                modelsSnapshot = manager?.getSnapshot(at);
                if (modelsSnapshot !== undefined)
                    modelsBySourceSnapshot[sourceId] = modelsSnapshot;
            }
            catch {
                /* WorkBuddy models snapshot is best-effort */
            }
            let freeQuota;
            try {
                freeQuota = driver?.getFreeQuota?.();
            }
            catch {
                freeQuota = existing.freeQuota;
            }
            const quadObj = quad;
            const credentialHealth = quadObj?.credentialHealth ?? existing.credentialHealth ?? sourceState?.credentialHealth;
            nextSources[sourceId] = {
                ...existing,
                providerId: sourceId,
                label: existing.label ?? (0, workbuddyProfiles_1.labelForWorkbuddySource)(sourceId),
                edition: (0, workbuddyProfiles_1.editionForSourceId)(sourceId),
                auth,
                loggedIn,
                profileDir,
                profileIsolated: true,
                resetTimezone,
                selectedModel: sourceState?.selectedModel ?? existing.selectedModel,
                ...(quad !== undefined ? { quad } : {}),
                ...(modelsSnapshot !== undefined ? { models: modelsSnapshot } : {}),
                ...(freeQuota !== undefined
                    ? { freeQuota }
                    : existing.freeQuota !== undefined
                        ? { freeQuota: existing.freeQuota }
                        : {}),
                ...(credentialHealth !== undefined ? { credentialHealth } : {}),
            };
        }
        enrichedSources = nextSources;
        enriched = {
            ...enriched,
            ...(stateChanged ? { state: nextState } : {}),
            workbuddySources: enrichedSources,
            workbuddyActiveSource: activeSource,
        };
    }
    let workbuddyQuad = quadsBySource[activeSource] ??
        quadsBySource[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN];
    if (workbuddyQuad === undefined) {
        try {
            const fallbackQuad = pickWorkbuddyDriver(options, activeSource)?.getQuadState(at, {
                includeLedgerSeen: false,
            });
            workbuddyQuad = fallbackQuad !== undefined ? (0, oauthCredits_1.projectPublicWorkbuddyQuad)(fallbackQuad) : undefined;
        }
        catch {
            /* WorkBuddy quad telemetry is best-effort */
        }
    }
    let workbuddyModelsSnapshot = modelsBySourceSnapshot[activeSource] ??
        modelsBySourceSnapshot[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN];
    if (workbuddyModelsSnapshot === undefined) {
        try {
            workbuddyModelsSnapshot = pickWorkbuddyModelsManager(options, activeSource)?.getSnapshot(at);
        }
        catch {
            /* WorkBuddy models snapshot is best-effort */
        }
    }
    const hudSignals = options.getHudSignals ? options.getHudSignals(enriched, at) : undefined;
    const visualInput = {
        ...enriched,
        ...(hudSignals ? { hudSignals } : {}),
        ...(workbuddyQuad ? { workbuddyQuad } : {}),
        ...(workbuddyModelsSnapshot ? { workbuddyModels: workbuddyModelsSnapshot } : {}),
        ...(enrichedSources ? { workbuddySources: enrichedSources } : {}),
        workbuddyActiveSource: activeSource,
    };
    const activeTracker = tracker ?? options.visualTracker;
    const visualState = activeTracker
        ? activeTracker.update(visualInput, at)
        : (0, hudVisualState_1.deriveHudVisualTelemetry)(visualInput, at);
    const compaction = enriched.compaction ?? resolveCompactionConfig(options);
    return {
        ...enriched,
        compaction,
        ...(workbuddyQuad ? { workbuddyQuad } : {}),
        ...(workbuddyModelsSnapshot ? { workbuddyModels: workbuddyModelsSnapshot } : {}),
        visualState,
    };
}
/**
 * Handle a `/_hub/*` request. Returns `true` when the request was handled,
 * `false` when the path is not a hub route (caller should continue).
 */
function handleHubRequest(req, res, options) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith('/_hub/'))
        return false;
    const pathname = url.pathname;
    const method = req.method ?? 'GET';
    // Lightweight local HTML page: browser navigation GET without Bearer token.
    // The proxy's loopback guard enforces loopback-only Host/Origin before this point.
    if (method === 'GET' && pathname === '/_hub/ui') {
        if (req.headers.origin !== undefined &&
            !isSameOriginLoopback(req.headers.origin, req.headers.host)) {
            sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
            return true;
        }
        sendHtml(res, 200, renderWorkbuddyLocalUiHtml(options.token));
        return true;
    }
    if (req.headers.origin !== undefined) {
        const allowSameOriginUiFetch = (pathname === '/_hub/ui' || pathname.startsWith('/_hub/workbuddy/free-quota')) &&
            isSameOriginLoopback(req.headers.origin, req.headers.host);
        if (!allowSameOriginUiFetch) {
            sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
            return true;
        }
    }
    const auth = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (!match || !safeEqual(match[1], options.token)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/health') {
        sendJson(res, 200, { ok: true, instance: options.instance, version: 1 });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/state') {
        const snapshot = options.store.getPublicSnapshot(options.getDeepseekStats?.());
        sendJson(res, 200, (0, contextCompactor_1.sanitizeZeroBodyPayload)(enrichSnapshot(snapshot, options)));
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/compaction') {
        const compaction = resolveCompactionConfig(options);
        const tasks = options.store.getState().tasks ?? [];
        let totalCompactions = 0;
        let savedTokensEst = 0;
        let tasksWithCompaction = 0;
        for (const task of tasks) {
            const c = Number(task.compactionCount ?? 0);
            const s = Number(task.savedTokensEst ?? 0);
            if (Number.isFinite(c) && c > 0) {
                totalCompactions += Math.floor(c);
                tasksWithCompaction += 1;
            }
            if (Number.isFinite(s) && s > 0)
                savedTokensEst += Math.floor(s);
        }
        sendJson(res, 200, {
            ok: true,
            compaction,
            stats: { totalCompactions, savedTokensEst, tasksWithCompaction },
        });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/analytics') {
        if (!options.analytics) {
            sendJson(res, 503, { ok: false, error: 'analytics_unavailable' });
            return true;
        }
        const provider = url.searchParams.get('provider') ?? 'all';
        const rangeParam = url.searchParams.get('range') ?? 'hour';
        if (!ANALYTICS_RANGES.includes(rangeParam)) {
            sendJson(res, 400, { ok: false, error: 'invalid_range' });
            return true;
        }
        const series = options.analytics.query(provider, rangeParam);
        sendJson(res, 200, { ok: true, series });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/workbuddy/snapshot') {
        const { sourceId } = resolveWorkbuddyRequestSource(options, undefined, url);
        const activeSource = getActiveWorkbuddySource(options);
        const cliReady = options.cliReady ?? options.store.getPublicSnapshot().cliReady;
        const buildSourceSnapshot = (sid) => {
            const driver = pickWorkbuddyDriver(options, sid);
            const manager = pickWorkbuddyModelsManager(options, sid);
            return {
                ...workbuddySourceMeta(sid),
                models: manager?.getSnapshot() ?? null,
                quad: driver?.getQuadState?.() ?? null,
                credits: driver?.getData?.() ?? null,
                freeQuota: driver?.getFreeQuota?.() ?? null,
                freeQuotas: driver?.getFreeQuotas?.() ?? [],
                freeQuotaAlerts: driver?.getFreeQuotaAlerts?.() ?? [],
                cliReady,
            };
        };
        const sources = {};
        for (const sid of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
            sources[sid] = buildSourceSnapshot(sid);
        }
        const selected = buildSourceSnapshot(sourceId);
        sendJson(res, 200, {
            ok: true,
            ...selected,
            activeSource,
            sources,
        });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/workbuddy/free-quota/inspect-fields') {
        const { sourceId } = resolveWorkbuddyRequestSource(options, undefined, url);
        const driver = pickWorkbuddyDriver(options, sourceId);
        const inspection = driver?.getFreeQuotaFieldInspection?.() ?? {};
        sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), ...inspection });
        return true;
    }
    if (method === 'GET' && pathname === '/_hub/events') {
        handleEvents(req, res, options);
        return true;
    }
    if ((method === 'PUT' || method === 'DELETE') && pathname === '/_hub/workbuddy/models/override') {
        const controller = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        void (async () => {
            try {
                if (!options.workbuddyModels && !options.workbuddyModelsBySource) {
                    return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
                }
                const body = await readBody(req, controller.signal);
                const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
                if (!modelsManager) {
                    return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
                }
                if (method === 'PUT') {
                    const modelId = str(body.modelId) ?? str(body.id);
                    if (!modelId)
                        return sendJson(res, 400, { ok: false, error: 'model_id_required' });
                    const rawPatch = body.override && typeof body.override === 'object' && !Array.isArray(body.override)
                        ? body.override
                        : body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
                            ? body.patch
                            : body;
                    const snapshot = modelsManager.setOverride(modelId, rawPatch);
                    sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
                    return;
                }
                const modelId = url.searchParams.get('modelId') ?? str(body.modelId) ?? str(body.id);
                const snapshot = modelsManager.resetOverride(modelId);
                sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
            }
            catch (error) {
                const message = error instanceof Error ? error.message : 'internal_error';
                sendJson(res, 500, { ok: false, error: message });
            }
        })();
        return true;
    }
    if ((method === 'PUT' || method === 'DELETE') &&
        pathname === '/_hub/workbuddy/free-quota/override') {
        const controller = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        void (async () => {
            try {
                const body = await readBody(req, controller.signal);
                const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                const driver = pickWorkbuddyDriver(options, sourceId);
                if (!driver) {
                    return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
                }
                const modelId = method === 'PUT'
                    ? str(body.modelId) ?? str(body.id) ?? ''
                    : url.searchParams.get('modelId') ?? str(body.modelId) ?? str(body.id) ?? '';
                if (!modelId)
                    return sendJson(res, 400, { ok: false, error: 'model_id_required' });
                if (method === 'PUT') {
                    const unitInput = body.unit === undefined ? 'billable_tokens' : body.unit;
                    const unit = (0, workbuddyFreeQuota_1.normalizeFreeQuotaUnit)(unitInput);
                    if (!unit)
                        return sendJson(res, 400, { ok: false, error: 'invalid_unit' });
                    const value = body.value;
                    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
                        return sendJson(res, 400, { ok: false, error: 'invalid_value' });
                    }
                    const freeQuota = driver.setFreeQuotaOverride(modelId, unit, value);
                    sendJson(res, 200, {
                        ok: true,
                        ...workbuddySourceMeta(sourceId),
                        modelId,
                        freeQuota,
                        freeQuotas: driver.getFreeQuotas(),
                        quad: driver.getQuadState(),
                    });
                    return;
                }
                const freeQuota = driver.clearFreeQuotaOverride(modelId);
                sendJson(res, 200, {
                    ok: true,
                    ...workbuddySourceMeta(sourceId),
                    modelId,
                    freeQuota: freeQuota ?? null,
                    freeQuotas: driver.getFreeQuotas(),
                    quad: driver.getQuadState(),
                });
            }
            catch (error) {
                const message = error instanceof Error ? error.message : 'internal_error';
                sendJson(res, 400, { ok: false, error: message });
            }
        })();
        return true;
    }
    if (method === 'POST') {
        const controller = new AbortController();
        // Node 22 fires `req.on('close')` as soon as the request body is fully read,
        // which would abort every POST prematurely. Abort only when the *response*
        // closes before it finished writing (i.e. the client actually disconnected).
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        void (async () => {
            try {
                const body = await readBody(req, controller.signal);
                const wbAuthMatch = /^\/_hub\/workbuddy(?:\/([^/]+))?\/(login|logout|verify)$/.exec(pathname);
                if (wbAuthMatch) {
                    const action = wbAuthMatch[2];
                    let sourceId;
                    if (wbAuthMatch[1] !== undefined) {
                        const normalizedPath = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(wbAuthMatch[1]);
                        if (!normalizedPath)
                            return sendJson(res, 400, { ok: false, error: 'invalid_source' });
                        sourceId = normalizedPath;
                    }
                    else {
                        const rawCandidates = [
                            body.sourceId,
                            body.providerId,
                            body.source,
                            url.searchParams.get('sourceId'),
                            url.searchParams.get('providerId'),
                            url.searchParams.get('source'),
                        ];
                        for (const candidate of rawCandidates) {
                            if (candidate === undefined || candidate === null)
                                continue;
                            if (typeof candidate === 'string' && !candidate.trim())
                                continue;
                            const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(candidate);
                            if (!normalized)
                                return sendJson(res, 400, { ok: false, error: 'invalid_source' });
                            sourceId = normalized;
                            break;
                        }
                        if (!sourceId)
                            sourceId = getActiveWorkbuddySource(options);
                    }
                    const authService = options.workbuddyAuth;
                    if (!authService) {
                        return sendJson(res, 503, { ok: false, error: 'workbuddy_auth_unavailable' });
                    }
                    const meta = workbuddySourceMeta(sourceId);
                    const readAuth = () => {
                        try {
                            const fromService = authService.getAuth?.(sourceId);
                            if (fromService)
                                return fromService;
                        }
                        catch {
                            /* fall through */
                        }
                        try {
                            const state = options.store.getState();
                            return (state.workbuddySources?.[sourceId]?.auth ??
                                (sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ? state.workbuddy?.auth : undefined));
                        }
                        catch {
                            return undefined;
                        }
                    };
                    const readQuad = () => {
                        try {
                            return pickWorkbuddyDriver(options, sourceId)?.getQuadState?.();
                        }
                        catch {
                            return undefined;
                        }
                    };
                    if (action === 'login') {
                        const result = await authService.login(sourceId, {
                            forceReauth: body.forceReauth === true,
                            ...(options.openExternal
                                ? {
                                    openExternal: options.openExternal,
                                }
                                : {}),
                        });
                        return sendJson(res, 200, {
                            ...result,
                            ok: result.ok,
                            ...meta,
                            auth: readAuth(),
                            quad: readQuad(),
                        });
                    }
                    if (action === 'logout') {
                        const result = await authService.logout(sourceId);
                        return sendJson(res, 200, {
                            ...result,
                            ok: result.ok,
                            ...meta,
                            auth: readAuth(),
                            quad: readQuad(),
                        });
                    }
                    const result = await authService.probe(sourceId);
                    return sendJson(res, 200, {
                        ok: result.ok,
                        ...meta,
                        result,
                        auth: readAuth(),
                        quad: readQuad(),
                    });
                }
                if (pathname === '/_hub/telemetry/report') {
                    const phase = str(body.phase);
                    const id = str(body.id);
                    if (!phase || !TELEMETRY_PHASES.includes(phase)) {
                        return sendJson(res, 400, { ok: false, error: 'invalid_phase' });
                    }
                    if (!id)
                        return sendJson(res, 400, { ok: false, error: 'id_required' });
                    options.onTelemetryReport?.(body);
                    sendJson(res, 200, { ok: true });
                    return;
                }
                if (pathname === '/_hub/offload') {
                    const prompt = str(body.prompt);
                    if (!prompt)
                        return sendJson(res, 400, { ok: false, error: 'prompt_required' });
                    const result = await options.tasks.runOffload({
                        prompt,
                        ...(str(body.context) ? { context: str(body.context) } : {}),
                        ...(strArray(body.files) ? { files: strArray(body.files) } : {}),
                        ...(str(body.tier) ? { tier: str(body.tier) } : {}),
                        ...(str(body.engine) ? { engine: str(body.engine) } : {}),
                        ...(str(body.workbuddy_model) ? { workbuddy_model: str(body.workbuddy_model) } : {}),
                        ...(str(body.session_id) ? { session_id: str(body.session_id) } : {}),
                        ...(str(body.thinking_level) ? { thinking_level: body.thinking_level } : {}),
                        ...(typeof body.permission_mode === 'string' ? { permission_mode: body.permission_mode } : {}),
                        ...(str(body.cwd) ? { cwd: str(body.cwd) } : {}),
                        ...(Array.isArray(body.messages) ? { messages: body.messages } : {}),
                    });
                    sendJson(res, 200, { ok: true, ...result });
                    return;
                }
                if (pathname === '/_hub/delegate') {
                    const prompt = str(body.prompt);
                    if (!prompt)
                        return sendJson(res, 400, { ok: false, error: 'prompt_required' });
                    const result = await options.tasks.runDelegate({
                        prompt,
                        ...(str(body.context) ? { context: str(body.context) } : {}),
                        ...(strArray(body.files) ? { files: strArray(body.files) } : {}),
                        ...(str(body.engine) ? { engine: str(body.engine) } : {}),
                        ...(str(body.tier) ? { tier: str(body.tier) } : {}),
                        ...(str(body.workbuddy_model) ? { workbuddy_model: str(body.workbuddy_model) } : {}),
                        ...(str(body.session_id) ? { session_id: str(body.session_id) } : {}),
                        ...(str(body.thinking_level) ? { thinking_level: body.thinking_level } : {}),
                        ...(typeof body.permission_mode === 'string' ? { permission_mode: body.permission_mode } : {}),
                        ...(str(body.cwd) ? { cwd: str(body.cwd) } : {}),
                        ...(Array.isArray(body.messages) ? { messages: body.messages } : {}),
                    });
                    sendJson(res, 200, { ok: true, ...result });
                    return;
                }
                if (pathname === '/_hub/abort') {
                    const taskId = str(body.task_id);
                    if (!taskId)
                        return sendJson(res, 400, { ok: false, error: 'task_id_required' });
                    const result = options.tasks.abortTask(taskId);
                    sendJson(res, 200, result);
                    return;
                }
                if (pathname === '/_hub/config/reload') {
                    options.store.reloadConfigs();
                    sendJson(res, 200, { ok: true });
                    return;
                }
                if (pathname === '/_hub/provider/config') {
                    const rawProviderId = str(body.providerId) ?? str(body.id) ?? str(body.sourceId) ?? str(body.source);
                    const providerId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(rawProviderId) ?? rawProviderId;
                    if (!providerId)
                        return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
                    const patch = {};
                    if (body.apiKey !== undefined) {
                        if (typeof body.apiKey !== 'string') {
                            return sendJson(res, 400, { ok: false, error: 'invalid_api_key' });
                        }
                        patch.apiKey = body.apiKey;
                    }
                    if (body.baseUrl !== undefined) {
                        if (typeof body.baseUrl !== 'string') {
                            return sendJson(res, 400, { ok: false, error: 'invalid_base_url' });
                        }
                        patch.baseUrl = body.baseUrl;
                    }
                    if (patch.apiKey === undefined && patch.baseUrl === undefined) {
                        return sendJson(res, 400, { ok: false, error: 'patch_required' });
                    }
                    const snapshot = options.store.updateProviderConfig(providerId, patch);
                    sendJson(res, 200, { ok: true, snapshot: enrichSnapshot(snapshot, options) });
                    return;
                }
                if (pathname === '/_hub/provider/add') {
                    const input = {
                        label: typeof body.label === 'string' ? body.label : '',
                        kind: body.kind,
                        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
                        ...(body.id !== undefined ? { id: body.id } : {}),
                        ...(body.apiKey !== undefined ? { apiKey: body.apiKey } : {}),
                        ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel } : {}),
                    };
                    const snapshot = options.store.addProvider(input);
                    sendJson(res, 200, { ok: true, snapshot: enrichSnapshot(snapshot, options) });
                    return;
                }
                if (pathname === '/_hub/provider/disabled') {
                    const rawProviderId = str(body.providerId) ?? str(body.sourceId) ?? str(body.source);
                    const providerId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(rawProviderId) ?? rawProviderId;
                    if (!providerId)
                        return sendJson(res, 400, { ok: false, error: 'provider_id_required' });
                    if (typeof body.disabled !== 'boolean') {
                        return sendJson(res, 400, { ok: false, error: 'disabled_boolean_required' });
                    }
                    const state = options.store.setProviderDisabled(providerId, body.disabled);
                    const wbSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(providerId);
                    sendJson(res, 200, {
                        ok: true,
                        providerId,
                        ...(wbSource ? workbuddySourceMeta(wbSource) : {}),
                        state,
                    });
                    return;
                }
                if (pathname === '/_hub/quota/refresh') {
                    await options.quota.refreshAll();
                    sendJson(res, 200, { ok: true });
                    return;
                }
                if (pathname === '/_hub/workbuddy/models/refresh') {
                    const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                    const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
                    if (!modelsManager) {
                        return sendJson(res, 503, { ok: false, error: 'workbuddy_models_unavailable' });
                    }
                    const snapshot = await modelsManager.refresh();
                    sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
                    return;
                }
                if (pathname === '/_hub/workbuddy/models/select') {
                    const modelId = str(body.modelId);
                    if (!modelId)
                        return sendJson(res, 400, { ok: false, error: 'model_id_required' });
                    const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                    const modelsManager = pickWorkbuddyModelsManager(options, sourceId);
                    const snapshot = modelsManager ? modelsManager.selectModel(modelId) : null;
                    options.store.setWorkbuddyConfig({ selectedModel: modelId }, sourceId);
                    sendJson(res, 200, { ok: true, ...workbuddySourceMeta(sourceId), snapshot });
                    return;
                }
                if (pathname === '/_hub/workbuddy/free-quota/reset-day') {
                    const rawModelId = body.modelId ?? body.id;
                    if (rawModelId !== undefined && typeof rawModelId !== 'string') {
                        return sendJson(res, 400, { ok: false, error: 'invalid_model_id' });
                    }
                    const modelId = typeof rawModelId === 'string' && rawModelId.trim() ? rawModelId.trim() : undefined;
                    const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                    const driver = pickWorkbuddyDriver(options, sourceId);
                    if (!driver)
                        return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
                    const freeQuotas = driver.resetFreeQuotaDay(modelId);
                    sendJson(res, 200, {
                        ok: true,
                        ...workbuddySourceMeta(sourceId),
                        modelId: modelId ?? '*',
                        freeQuotas,
                        freeQuotaAlerts: driver.getFreeQuotaAlerts(),
                        quad: driver.getQuadState(),
                    });
                    return;
                }
                if (pathname === '/_hub/workbuddy/checkin/dismiss-today') {
                    const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                    const driver = pickWorkbuddyDriver(options, sourceId);
                    if (!driver)
                        return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
                    const checkin = driver.dismissCheckinToday();
                    sendJson(res, 200, {
                        ok: true,
                        ...workbuddySourceMeta(sourceId),
                        checkin,
                        quad: driver.getQuadState(),
                    });
                    return;
                }
                if (pathname === '/_hub/workbuddy/checkin/mark') {
                    // Legacy route kept for safety: also dismisses locally (ignores claimSource).
                    const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                    const driver = pickWorkbuddyDriver(options, sourceId);
                    if (!driver)
                        return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
                    const checkin = driver.dismissCheckinToday();
                    sendJson(res, 200, {
                        ok: true,
                        ...workbuddySourceMeta(sourceId),
                        checkin,
                        quad: driver.getQuadState(),
                    });
                    return;
                }
                if (pathname === '/_hub/workbuddy/checkin/claim') {
                    const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                    const driver = pickWorkbuddyDriver(options, sourceId);
                    if (!driver)
                        return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
                    const result = await driver.claimViaApi(undefined, {
                        ...(str(body.endpoint) ? { endpoint: str(body.endpoint) } : {}),
                        ...(str(body.token) ? { token: str(body.token) } : {}),
                    });
                    sendJson(res, 200, {
                        ok: result.ok,
                        ...workbuddySourceMeta(sourceId),
                        result,
                        quad: driver.getQuadState(),
                    });
                    return;
                }
                if (pathname === '/_hub/workbuddy/health/reset') {
                    const { sourceId } = resolveWorkbuddyRequestSource(options, body, url);
                    const driver = pickWorkbuddyDriver(options, sourceId);
                    if (!driver)
                        return sendJson(res, 503, { ok: false, error: 'workbuddy_quota_unavailable' });
                    const cliInstalled = typeof body.cliInstalled === 'boolean'
                        ? body.cliInstalled
                        : (options.cliReady ?? options.store.getPublicSnapshot().cliReady);
                    const cliVersion = str(body.cliVersion);
                    const credentialHealth = driver.resetCredentialHealth(cliInstalled, cliVersion);
                    sendJson(res, 200, {
                        ok: true,
                        ...workbuddySourceMeta(sourceId),
                        credentialHealth,
                        quad: driver.getQuadState(),
                    });
                    return;
                }
                if (pathname === '/_hub/workbuddy/reconcile') {
                    let remainingCredits;
                    if (body.remainingCredits !== undefined) {
                        if (typeof body.remainingCredits !== 'number' || !Number.isFinite(body.remainingCredits) || body.remainingCredits < 0) {
                            return sendJson(res, 400, { ok: false, error: 'invalid_remaining_credits' });
                        }
                        remainingCredits = body.remainingCredits;
                    }
                    let expiringSoon;
                    if (body.expiringSoon !== undefined) {
                        if (!Array.isArray(body.expiringSoon)) {
                            return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
                        }
                        const parsedList = [];
                        for (const entry of body.expiringSoon) {
                            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                                return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
                            }
                            const obj = entry;
                            if (typeof obj.amount !== 'number' ||
                                !Number.isFinite(obj.amount) ||
                                obj.amount < 0 ||
                                typeof obj.daysLeft !== 'number' ||
                                !Number.isFinite(obj.daysLeft) ||
                                obj.daysLeft < 0) {
                                return sendJson(res, 400, { ok: false, error: 'invalid_expiring_soon' });
                            }
                            parsedList.push({ amount: obj.amount, daysLeft: obj.daysLeft });
                        }
                        expiringSoon = parsedList;
                    }
                    const expiringAmount = typeof body.expiringAmount === 'number' && Number.isFinite(body.expiringAmount) && body.expiringAmount >= 0
                        ? body.expiringAmount
                        : undefined;
                    let freeQuotaPercent;
                    if (body.freeQuotaPercent !== undefined) {
                        if (body.freeQuotaPercent === null) {
                            freeQuotaPercent = null;
                        }
                        else if (typeof body.freeQuotaPercent !== 'number' ||
                            !Number.isFinite(body.freeQuotaPercent) ||
                            body.freeQuotaPercent < 0 ||
                            body.freeQuotaPercent > 100) {
                            return sendJson(res, 400, { ok: false, error: 'invalid_free_quota_percent' });
                        }
                        else {
                            freeQuotaPercent = body.freeQuotaPercent;
                        }
                    }
                    const expiresAt = str(body.expiresAt);
                    if (remainingCredits === undefined &&
                        expiringSoon === undefined &&
                        expiringAmount === undefined &&
                        freeQuotaPercent === undefined) {
                        return sendJson(res, 400, { ok: false, error: 'reconcile_fields_required' });
                    }
                    const note = typeof body.note === 'string' ? body.note : undefined;
                    const { sourceId, explicit: explicitSource } = resolveWorkbuddyRequestSource(options, body, url);
                    const driver = pickWorkbuddyDriver(options, sourceId);
                    const result = options.quota.reconcileWorkbuddyCredits({
                        ...(remainingCredits !== undefined ? { remainingCredits } : {}),
                        ...(expiringSoon !== undefined ? { expiringSoon } : {}),
                        ...(freeQuotaPercent !== undefined ? { freeQuotaPercent } : {}),
                        ...(note !== undefined ? { note } : {}),
                    }, explicitSource ? sourceId : undefined);
                    if (expiringAmount !== undefined && expiresAt) {
                        const packages = [
                            { id: 'expiring', label: 'Expiring', remaining: expiringAmount, expiresAt },
                            ...(remainingCredits !== undefined && remainingCredits > expiringAmount
                                ? [{ id: 'base', label: 'Base', remaining: Number((remainingCredits - expiringAmount).toFixed(6)) }]
                                : []),
                        ];
                        driver?.setPackages?.(packages);
                    }
                    else if (remainingCredits !== undefined) {
                        driver?.setPackages?.([{ id: 'base', label: 'Base', remaining: remainingCredits }]);
                    }
                    sendJson(res, 200, {
                        ok: true,
                        ...workbuddySourceMeta(sourceId),
                        data: result.data,
                        snapshot: result.snapshot,
                        quad: driver?.getQuadState?.(),
                        freeQuota: driver?.getFreeQuota?.(),
                    });
                    return;
                }
                if (pathname === '/_hub/routing') {
                    const patch = {};
                    if (body.allowAgentPickEngine !== undefined) {
                        if (typeof body.allowAgentPickEngine !== 'boolean') {
                            return sendJson(res, 400, { ok: false, error: 'invalid_allow_agent_pick_engine' });
                        }
                        patch.allowAgentPickEngine = body.allowAgentPickEngine;
                    }
                    if (body.lockedTarget !== undefined) {
                        if (typeof body.lockedTarget !== 'string' || !body.lockedTarget.trim()) {
                            return sendJson(res, 400, { ok: false, error: 'invalid_locked_target' });
                        }
                        patch.lockedTarget = body.lockedTarget.trim();
                    }
                    if (patch.allowAgentPickEngine === undefined && patch.lockedTarget === undefined) {
                        return sendJson(res, 400, { ok: false, error: 'routing_fields_required' });
                    }
                    const state = options.store.setRouting(patch);
                    sendJson(res, 200, { ok: true, routing: state.routing, state });
                    return;
                }
                if (pathname === '/_hub/provider-priority') {
                    const patch = {};
                    if (typeof body.enabled === 'boolean')
                        patch.enabled = body.enabled;
                    if (Array.isArray(body.order)) {
                        patch.order = body.order.filter((v) => typeof v === 'string');
                    }
                    const state = options.store.setProviderPriority(patch);
                    sendJson(res, 200, { ok: true, providerPriority: state.providerPriority, state });
                    return;
                }
                sendJson(res, 404, { ok: false, error: 'not_found' });
            }
            catch (error) {
                const message = error instanceof Error ? error.message : 'internal_error';
                const code = error.code;
                const status = error.status;
                const rawDetails = error.details;
                const details = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
                    ? rawDetails
                    : {};
                const statusByCode = {
                    CLI_NOT_CONFIGURED: 409,
                    NO_CANDIDATES: 422,
                    POLICY_DISABLED: 422,
                    CONTEXT_TOO_LARGE: 422,
                    MAX_TURNS_EXCEEDED: 422,
                    APPROVAL_REQUIRED: 422,
                };
                const mappedStatus = typeof code === 'string' ? statusByCode[code] : undefined;
                const httpStatus = mappedStatus ??
                    (typeof status === 'number' && status >= 400 && status < 500 ? status : 500);
                sendJson(res, httpStatus, {
                    ...details,
                    ok: false,
                    error: message,
                    ...(code ? { code } : {}),
                });
            }
        })();
        return true;
    }
    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
}
function handleEvents(req, res, options) {
    res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
    });
    let closed = false;
    let unsubState;
    let unsubSchema;
    let unsubFlash;
    let heartbeat;
    const cleanup = () => {
        if (closed)
            return;
        closed = true;
        if (heartbeat)
            clearInterval(heartbeat);
        unsubState?.();
        unsubSchema?.();
        unsubFlash?.();
    };
    // Backpressure guard: if the client is slow and the socket buffer exceeds the
    // cap, drop the connection rather than buffering unboundedly in memory.
    const overloaded = () => {
        if (res.writableEnded || res.destroyed)
            return true;
        if (res.writableLength > MAX_SSE_BUFFERED_BYTES) {
            cleanup();
            try {
                res.end();
            }
            catch {
                /* ignore */
            }
            try {
                res.destroy();
            }
            catch {
                /* ignore */
            }
            return true;
        }
        return false;
    };
    const write = (event, data) => {
        if (closed || overloaded())
            return;
        try {
            const ok = res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            if (!ok)
                overloaded();
        }
        catch {
            cleanup();
        }
    };
    write('ready', { ok: true });
    if (closed)
        return;
    const tracker = options.visualTracker ?? (0, hudVisualState_1.createHudVisualStateTracker)({ now: options.now });
    const initialSnapshot = options.store.getPublicSnapshot(options.getDeepseekStats?.());
    write('state', (0, contextCompactor_1.sanitizeZeroBodyPayload)(enrichSnapshot(initialSnapshot, options, tracker)));
    unsubState = options.store.onStateChange((snapshot) => write('state', (0, contextCompactor_1.sanitizeZeroBodyPayload)(enrichSnapshot(snapshot, options, tracker))));
    unsubSchema = options.store.onSchemaDirty((reason) => write('schema_dirty', (0, contextCompactor_1.sanitizeZeroBodyPayload)({ reason })));
    unsubFlash = options.store.onFlash((event) => write('flash', (0, contextCompactor_1.sanitizeZeroBodyPayload)(event)));
    heartbeat = setInterval(() => {
        if (closed || overloaded())
            return;
        try {
            const ok = res.write(': heartbeat\n\n');
            if (!ok)
                overloaded();
        }
        catch {
            cleanup();
        }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
}
//# sourceMappingURL=httpRoutes.js.map