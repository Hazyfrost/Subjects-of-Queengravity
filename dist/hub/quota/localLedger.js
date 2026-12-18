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
exports.LocalLedger = void 0;
exports.estimateCostUsd = estimateCostUsd;
/**
 * Local-ledger quota driver (Contract v1 §2, §3).
 * Tracks daily/monthly USD spend in <hubDir>/ledger.json using provider
 * price_per_1m_in/out, and flags budgetWarnUsd warnings. Atomic writes.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
function utcDay(now) {
    return new Date(now).toISOString().slice(0, 10);
}
function utcMonth(now) {
    return new Date(now).toISOString().slice(0, 7);
}
function emptyEntry(now) {
    return { day: utcDay(now), month: utcMonth(now), spentTodayUsd: 0, spentMonthUsd: 0, requests: 0 };
}
function roll(entry, now) {
    const day = utcDay(now);
    const month = utcMonth(now);
    return {
        day,
        month,
        spentTodayUsd: entry.day === day ? entry.spentTodayUsd : 0,
        spentMonthUsd: entry.month === month ? entry.spentMonthUsd : 0,
        requests: entry.day === day ? entry.requests : 0,
    };
}
function writeAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
}
/** USD cost for a request given input/output token counts. */
function estimateCostUsd(model, inputTokens, outputTokens) {
    const inRate = model.price_per_1m_in ?? 0;
    const outRate = model.price_per_1m_out ?? 0;
    return (inputTokens / 1000000) * inRate + (outputTokens / 1000000) * outRate;
}
class LocalLedger {
    constructor(hubDir, now = Date.now) {
        this.now = now;
        this.file = path.join(hubDir, 'ledger.json');
        this.data = this.load();
    }
    load() {
        try {
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (raw && raw.version === 1 && raw.providers && typeof raw.providers === 'object') {
                return { version: 1, updatedAt: raw.updatedAt ?? new Date(this.now()).toISOString(), providers: raw.providers };
            }
        }
        catch {
            /* start clean */
        }
        return { version: 1, updatedAt: new Date(this.now()).toISOString(), providers: {} };
    }
    persist() {
        this.data.updatedAt = new Date(this.now()).toISOString();
        try {
            writeAtomic(this.file, this.data);
        }
        catch {
            /* ledger persistence must not fail a task */
        }
    }
    record(providerId, model, inputTokens, outputTokens) {
        const now = this.now();
        const current = roll(this.data.providers[providerId] ?? emptyEntry(now), now);
        const cost = estimateCostUsd(model, inputTokens, outputTokens);
        const next = {
            ...current,
            spentTodayUsd: current.spentTodayUsd + cost,
            spentMonthUsd: current.spentMonthUsd + cost,
            requests: current.requests + 1,
        };
        this.data.providers[providerId] = next;
        this.persist();
        return next;
    }
    entry(providerId) {
        const now = this.now();
        return roll(this.data.providers[providerId] ?? emptyEntry(now), now);
    }
    snapshot(provider, budgetWarnUsd) {
        const entry = this.entry(provider.id);
        const warn = budgetWarnUsd !== undefined && budgetWarnUsd > 0 && entry.spentMonthUsd >= budgetWarnUsd;
        return {
            providerId: provider.id,
            driver: 'local_ledger',
            status: warn ? 'warn' : 'ok',
            source: 'local_ledger',
            spentTodayUsd: Number(entry.spentTodayUsd.toFixed(6)),
            spentMonthUsd: Number(entry.spentMonthUsd.toFixed(6)),
            ...(budgetWarnUsd !== undefined ? { budgetWarnUsd } : {}),
            updatedAt: new Date(this.now()).toISOString(),
        };
    }
}
exports.LocalLedger = LocalLedger;
//# sourceMappingURL=localLedger.js.map