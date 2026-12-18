"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.emptyWorkbuddyJsonlSessionSummary = emptyWorkbuddyJsonlSessionSummary;
exports.locateWorkbuddySessionJsonl = locateWorkbuddySessionJsonl;
exports.parseWorkbuddySessionJsonlContent = parseWorkbuddySessionJsonlContent;
exports.parseWorkbuddySessionJsonlFile = parseWorkbuddySessionJsonlFile;
exports.readWorkbuddySessionJsonl = readWorkbuddySessionJsonl;
/**
 * WorkBuddy P1 (Contract v1 §1) — read-only session JSONL usage ledger.
 * Parses real CLI session JSONL rows into deduped credits usage and free quotas.
 * This module has no dependency on the credits driver to avoid cycles.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
function asObj(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
function finiteNum(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value);
    }
    return undefined;
}
function nonNegative(value) {
    return Math.min(100, Math.max(0, value));
}
function toCents(value) {
    return Math.round(value * 100);
}
function twoDecimals(cents) {
    return Math.round(cents) / 100;
}
function primitiveString(value) {
    if (typeof value === 'string')
        return value;
    if (typeof value === 'number' && Number.isFinite(value))
        return String(value);
    return undefined;
}
function emptyWorkbuddyJsonlSessionSummary(sessionId = '') {
    return {
        found: false,
        sessionId,
        records: [],
        totals: {
            actualCredits: 0,
            originalCredits: 0,
            actualCents: 0,
            originalCents: 0,
            freeSavedCredits: 0,
        },
        freeQuotas: {},
        parseErrors: 0,
        truncatedLines: 0,
    };
}
/** Locate `<sessionId>.jsonl` under `.codebuddy/projects` (depth <= 2), newest mtime wins. */
function locateWorkbuddySessionJsonl(profileDir, sessionId) {
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId))
        return null;
    const projectsRoot = path.join(profileDir, '.codebuddy', 'projects');
    const fileName = `${sessionId}.jsonl`;
    const matches = [];
    const seenDirs = new Set();
    const visit = (dir, depth) => {
        if (depth > 2)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isFile() && entry.name === fileName) {
                try {
                    matches.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
                }
                catch {
                    /* ignore unreadable file */
                }
            }
            else if (entry.isDirectory()) {
                const canonical = path.resolve(full);
                if (seenDirs.has(canonical))
                    continue;
                seenDirs.add(canonical);
                visit(full, depth + 1);
            }
        }
    };
    visit(projectsRoot, 0);
    if (matches.length === 0)
        return null;
    matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return matches[0].file;
}
function parseQuota(rawQuota) {
    const quota = asObj(rawQuota);
    if (!quota)
        return undefined;
    const model = primitiveString(quota.model) || 'default';
    const percentUsed = nonNegative(finiteNum(quota.percent) ?? 0);
    const remainingPercent = nonNegative(100 - percentUsed);
    const resetSeconds = finiteNum(quota.reset_at ?? quota.resetAt);
    let resetAt = '';
    if (resetSeconds !== undefined) {
        try {
            const iso = new Date(resetSeconds * 1000).toISOString();
            if (Number.isFinite(Date.parse(iso)))
                resetAt = iso;
        }
        catch {
            resetAt = '';
        }
    }
    const sharedModels = Array.isArray(quota.shared_models)
        ? quota.shared_models
            .map((item) => primitiveString(item))
            .filter((item) => typeof item === 'string' && item.length > 0)
        : [];
    return { model, percentUsed, remainingPercent, resetAt, sharedModels };
}
function dedupeKeyFor(entry, pd, sessionId, lineIndex) {
    const reqIdRaw = pd.conversationRequestId ??
        entry.conversationRequestId ??
        pd.requestId ??
        entry.requestId ??
        entry.id ??
        `line:${lineIndex}`;
    const requestId = primitiveString(reqIdRaw) ?? `line:${lineIndex}`;
    const messageId = primitiveString(pd.messageId ?? entry.messageId);
    const stepSeq = pd.stepSeq ?? entry.stepSeq;
    const stageId = primitiveString(entry.stageId ?? pd.stageId);
    const uuid = primitiveString(entry.uuid ?? pd.uuid);
    const lineFallback = primitiveString(uuid ?? entry.id);
    let subKey;
    if (messageId) {
        subKey = `message:${messageId}`;
    }
    else if (stepSeq !== undefined && stepSeq !== null) {
        subKey = `stage:${stepSeq}`;
    }
    else if (stageId) {
        subKey = `stage:${stageId}`;
    }
    else if (lineFallback) {
        subKey = `line:${lineFallback}`;
    }
    else {
        subKey = `line:${lineIndex}`;
    }
    return { dedupeKey: `${sessionId}:${requestId}:${subKey}`, requestId };
}
/** Parse JSONL text into deduped usage records + free quota snapshots. */
function parseWorkbuddySessionJsonlContent(content, sessionId) {
    const summary = emptyWorkbuddyJsonlSessionSummary(sessionId);
    const lines = content.split(/\r?\n/);
    let lastNonEmptyIndex = -1;
    for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].trim() !== '')
            lastNonEmptyIndex = i;
    }
    const seen = new Map();
    // Parallel to `seen` so the exported record shape stays unchanged: whether the
    // winning row explicitly reported usage/credit (vs an implicit zero-cost row).
    const creditBearing = new Map();
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line)
            continue;
        let entry;
        try {
            entry = asObj(JSON.parse(line));
        }
        catch {
            entry = undefined;
        }
        if (!entry) {
            summary.parseErrors += 1;
            if (i === lastNonEmptyIndex)
                summary.truncatedLines += 1;
            continue;
        }
        const payload = asObj(entry.payload);
        const payloadPd = asObj(payload?.providerData);
        const pd = asObj(entry.providerData) ?? payloadPd ?? {};
        const rawUsage = asObj(pd.rawUsage) ?? asObj(payloadPd?.rawUsage) ?? asObj(entry.rawUsage) ?? {};
        const dataObj = asObj(entry.data);
        let creditRaw = rawUsage.credit;
        let originalRaw = rawUsage.original_credit ?? rawUsage.originalCredit;
        if (entry.type === 'credit-usage') {
            creditRaw = rawUsage.credit ?? entry.credit ?? dataObj?.credit;
            originalRaw =
                rawUsage.original_credit ??
                    rawUsage.originalCredit ??
                    entry.original_credit ??
                    entry.originalCredit ??
                    dataObj?.original_credit ??
                    dataObj?.originalCredit;
        }
        const explicitCredit = finiteNum(creditRaw);
        const explicitOriginal = finiteNum(originalRaw);
        // A row such as type:"reasoning" with no rawUsage has only an implicit credit=0.
        // It must not shadow a later row that explicitly reports usage/credit (even an
        // explicit credit:0 free row), while quota-only rows still parse below.
        const hasExplicitUsage = explicitCredit !== undefined || explicitOriginal !== undefined;
        const credit = explicitCredit ?? 0;
        const originalCredit = explicitOriginal ?? credit;
        const creditCents = toCents(credit);
        const originalCreditCents = toCents(originalCredit);
        const { dedupeKey, requestId } = dedupeKeyFor(entry, pd, sessionId, i);
        const existing = seen.get(dedupeKey);
        // Deterministic precedence: explicit credit replaces an implicit/non-credit row;
        // among explicit rows the first one wins. Never sum duplicate rows for one key.
        if (!existing || (hasExplicitUsage && creditBearing.get(dedupeKey) !== true)) {
            const model = primitiveString(pd.model ?? pd.requestModelId ?? payloadPd?.model ?? entry.model) ??
                existing?.model;
            seen.set(dedupeKey, {
                dedupeKey,
                requestId,
                sessionId,
                credit,
                originalCredit,
                creditCents,
                originalCreditCents,
                lineIndex: i,
                ...(model ? { model } : {}),
            });
            creditBearing.set(dedupeKey, hasExplicitUsage);
        }
        const quota = parseQuota(rawUsage.quota);
        if (quota)
            summary.freeQuotas[quota.model] = quota;
    }
    summary.records = Array.from(seen.values());
    let actualCents = 0;
    let originalCents = 0;
    let freeSavedCents = 0;
    for (const record of summary.records) {
        actualCents += record.creditCents;
        originalCents += record.originalCreditCents;
        freeSavedCents += Math.max(0, record.originalCreditCents - record.creditCents);
    }
    summary.totals = {
        actualCredits: twoDecimals(actualCents),
        originalCredits: twoDecimals(originalCents),
        actualCents,
        originalCents,
        freeSavedCredits: twoDecimals(freeSavedCents),
    };
    return summary;
}
/** Parse a session JSONL file. `sessionId` defaults to the file basename. */
function parseWorkbuddySessionJsonlFile(filePath, sessionId) {
    const resolvedSessionId = sessionId ?? path.basename(filePath, path.extname(filePath));
    let content;
    try {
        content = fs.readFileSync(filePath, 'utf8');
    }
    catch {
        return emptyWorkbuddyJsonlSessionSummary(resolvedSessionId);
    }
    const summary = parseWorkbuddySessionJsonlContent(content, resolvedSessionId);
    summary.found = true;
    summary.filePath = filePath;
    return summary;
}
/** Locate and read a profile's session JSONL; not found -> empty summary. */
function readWorkbuddySessionJsonl(profileDir, sessionId) {
    const filePath = locateWorkbuddySessionJsonl(profileDir, sessionId);
    if (!filePath)
        return emptyWorkbuddyJsonlSessionSummary(sessionId);
    return parseWorkbuddySessionJsonlFile(filePath, sessionId);
}
//# sourceMappingURL=workbuddyJsonlLedger.js.map