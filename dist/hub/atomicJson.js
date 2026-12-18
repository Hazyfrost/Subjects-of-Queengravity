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
exports.getShanghaiDate = getShanghaiDate;
exports.atomicWriteJsonWithBackup = atomicWriteJsonWithBackup;
exports.readJsonWithBackupFallback = readJsonWithBackupFallback;
/**
 * Atomic JSON persistence with .bak backup fallback and timezone-aware
 * day-boundary utilities (Contract WorkBuddy v2 §1.1, Multi-Profile v1 §A).
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const timezone_1 = require("./timezone");
/**
 * Return `YYYY-MM-DD` in `Asia/Shanghai` without depending on host timezone.
 */
function getShanghaiDate(nowMs = Date.now()) {
    return (0, timezone_1.getDateKeyInTimezone)(new Date(nowMs), 'Asia/Shanghai');
}
/**
 * Atomically write JSON to `filePath` with a `.bak` backup of the previous file:
 *   1. Write serialized JSON to `${filePath}.tmp`
 *   2. Copy existing `filePath` to `${filePath}.bak` if present
 *   3. Atomically rename `${filePath}.tmp` -> `filePath`
 */
function atomicWriteJsonWithBackup(filePath, data) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp`;
    const bakPath = `${filePath}.bak`;
    const payload = JSON.stringify(data, null, 2) + '\n';
    try {
        fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
        if (fs.existsSync(filePath)) {
            try {
                fs.copyFileSync(filePath, bakPath);
            }
            catch {
                /* best-effort backup */
            }
        }
        fs.renameSync(tmpPath, filePath);
    }
    catch (err) {
        try {
            if (fs.existsSync(tmpPath))
                fs.unlinkSync(tmpPath);
        }
        catch {
            /* ignore cleanup error */
        }
        throw err;
    }
}
function tryReadValidJson(filePath, validate) {
    try {
        if (!fs.existsSync(filePath))
            return undefined;
        const raw = fs.readFileSync(filePath, 'utf8');
        if (!raw || raw.trim().length === 0)
            return undefined;
        const parsed = JSON.parse(raw);
        if (validate(parsed))
            return parsed;
    }
    catch {
        /* fall through to backup or default */
    }
    return undefined;
}
/**
 * Read and validate JSON from `filePath`; if missing, 0-byte, invalid JSON, or
 * fails `validate`, try `${filePath}.bak`; if still invalid, return
 * `createDefault()` and invoke `onWarning` once (never throws).
 */
function readJsonWithBackupFallback(filePath, validate, createDefault, onWarning) {
    const primary = tryReadValidJson(filePath, validate);
    if (primary !== undefined)
        return primary;
    const bakPath = `${filePath}.bak`;
    const backup = tryReadValidJson(bakPath, validate);
    if (backup !== undefined)
        return backup;
    if (onWarning) {
        try {
            onWarning(`Failed to read valid JSON from ${path.basename(filePath)} or its .bak backup; using defaults.`);
        }
        catch {
            /* never throw from warning handler */
        }
    }
    return createDefault();
}
//# sourceMappingURL=atomicJson.js.map