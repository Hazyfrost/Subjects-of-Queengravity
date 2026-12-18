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
exports.WORKBUDDY_CLI_AUTH_RELATIVE_PATH = exports.WORKBUDDY_CLI_AUTH_FILENAME = exports.WORKBUDDY_SOURCE_IDS = exports.WORKBUDDY_SOURCE_INTL = exports.WORKBUDDY_SOURCE_CN = void 0;
exports.normalizeWorkbuddySourceId = normalizeWorkbuddySourceId;
exports.isWorkbuddySourceId = isWorkbuddySourceId;
exports.isWorkbuddyProviderId = isWorkbuddyProviderId;
exports.sourceIdForEdition = sourceIdForEdition;
exports.editionForSourceId = editionForSourceId;
exports.labelForWorkbuddySource = labelForWorkbuddySource;
exports.getWorkbuddyProfileDir = getWorkbuddyProfileDir;
exports.ensureWorkbuddyProfileDirs = ensureWorkbuddyProfileDirs;
exports.buildWorkbuddyProfileEnv = buildWorkbuddyProfileEnv;
exports.getWorkbuddyProfileAuthDir = getWorkbuddyProfileAuthDir;
exports.getWorkbuddyProfileAuthPath = getWorkbuddyProfileAuthPath;
exports.inspectWorkbuddyLocalAuth = inspectWorkbuddyLocalAuth;
exports.profileHasWorkbuddyAuth = profileHasWorkbuddyAuth;
exports.createDefaultWorkbuddyAuthInfo = createDefaultWorkbuddyAuthInfo;
exports.isWorkbuddyAuthLoggedIn = isWorkbuddyAuthLoggedIn;
exports.normalizeWorkbuddyAuthInfo = normalizeWorkbuddyAuthInfo;
exports.reconcileWorkbuddyAuthForProfile = reconcileWorkbuddyAuthForProfile;
exports.migrateLegacyWorkbuddyProfile = migrateLegacyWorkbuddyProfile;
exports.snapshotWorkbuddyProfileCache = snapshotWorkbuddyProfileCache;
exports.detectWorkbuddyCredentialManagerConflict = detectWorkbuddyCredentialManagerConflict;
exports.workbuddySourceJsonPath = workbuddySourceJsonPath;
exports.migrateLegacyWorkbuddyStateFiles = migrateLegacyWorkbuddyStateFiles;
/**
 * WorkBuddy CN/INTL multi-profile isolation utilities (Contract v1 §A/B).
 * Node stdlib only; no Electron imports.
 */
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const node_child_process_1 = require("node:child_process");
const types_1 = require("./types");
Object.defineProperty(exports, "WORKBUDDY_SOURCE_CN", { enumerable: true, get: function () { return types_1.WORKBUDDY_SOURCE_CN; } });
Object.defineProperty(exports, "WORKBUDDY_SOURCE_INTL", { enumerable: true, get: function () { return types_1.WORKBUDDY_SOURCE_INTL; } });
Object.defineProperty(exports, "WORKBUDDY_SOURCE_IDS", { enumerable: true, get: function () { return types_1.WORKBUDDY_SOURCE_IDS; } });
const LEGACY_WORKBUDDY_SOURCE_ALIASES = new Set([
    'workbuddy',
    'workbuddy_cli',
    'workbuddy:active',
]);
const PROFILE_SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024; // < 2 MB per file
const PROFILE_SNAPSHOT_MAX_FILES = 500;
const PROFILE_SNAPSHOT_MAX_DEPTH = 6;
const CREDENTIAL_CONFLICT_DEFAULT_CACHE_MS = 60000;
const CREDENTIAL_CONFLICT_CMD_TIMEOUT_MS = 3000;
/**
 * Normalize any WorkBuddy source selector/alias to a canonical virtual source id.
 * Accepts canonical source ids, `wb-cn`/`wb-intl`, `cn`/`intl`, and legacy
 * `workbuddy`/`workbuddy_cli`/`workbuddy:active` aliases (which map to CN).
 * Unknown inputs return `null`.
 */
function normalizeWorkbuddySourceId(input) {
    if (typeof input !== 'string')
        return null;
    const id = input.trim().toLowerCase();
    if (!id)
        return null;
    if (id === types_1.WORKBUDDY_SOURCE_CN || id === 'wb-cn' || id === 'cn' || LEGACY_WORKBUDDY_SOURCE_ALIASES.has(id)) {
        return types_1.WORKBUDDY_SOURCE_CN;
    }
    if (id === types_1.WORKBUDDY_SOURCE_INTL || id === 'wb-intl' || id === 'intl') {
        return types_1.WORKBUDDY_SOURCE_INTL;
    }
    return null;
}
/** True only for canonical virtual source ids (`workbuddy-cn` | `workbuddy-intl`). */
function isWorkbuddySourceId(input) {
    return typeof input === 'string' && (input === types_1.WORKBUDDY_SOURCE_CN || input === types_1.WORKBUDDY_SOURCE_INTL);
}
/** True for canonical virtual source ids plus legacy WorkBuddy provider aliases. */
function isWorkbuddyProviderId(input) {
    if (typeof input !== 'string')
        return false;
    const id = input.trim().toLowerCase();
    return (id === types_1.WORKBUDDY_SOURCE_CN ||
        id === types_1.WORKBUDDY_SOURCE_INTL ||
        LEGACY_WORKBUDDY_SOURCE_ALIASES.has(id));
}
/** Map a WorkBuddy edition selector to its virtual source id (`intl`→INTL, else CN). */
function sourceIdForEdition(edition) {
    if (typeof edition === 'string' && edition.trim()) {
        const normalizedSource = normalizeWorkbuddySourceId(edition);
        if (normalizedSource)
            return normalizedSource;
    }
    return (0, types_1.normalizeWorkbuddyEdition)(edition) === 'intl'
        ? types_1.WORKBUDDY_SOURCE_INTL
        : types_1.WORKBUDDY_SOURCE_CN;
}
/** Map a virtual source id (or legacy alias) to its isolated edition (`cn` | `intl`). */
function editionForSourceId(sourceId) {
    return normalizeWorkbuddySourceId(sourceId) === types_1.WORKBUDDY_SOURCE_INTL ? 'intl' : 'cn';
}
/** Display label for a WorkBuddy virtual source (legacy aliases resolve to CN). */
function labelForWorkbuddySource(id) {
    return normalizeWorkbuddySourceId(id) === types_1.WORKBUDDY_SOURCE_INTL ? 'WorkBuddy INTL' : 'WorkBuddy CN';
}
/** `<hubDir>/profiles/wb-cn` or `<hubDir>/profiles/wb-intl`. */
function getWorkbuddyProfileDir(hubDir, sourceId) {
    const canonical = normalizeWorkbuddySourceId(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    return path.join(hubDir, 'profiles', canonical === types_1.WORKBUDDY_SOURCE_INTL ? 'wb-intl' : 'wb-cn');
}
/** Create the isolated profile directory tree and return the directory paths. */
function ensureWorkbuddyProfileDirs(hubDir, sourceId) {
    const profileDir = getWorkbuddyProfileDir(hubDir, sourceId);
    const appDataRoaming = path.join(profileDir, 'AppData', 'Roaming');
    const appDataLocal = path.join(profileDir, 'AppData', 'Local');
    const codebuddyDir = path.join(profileDir, '.codebuddy');
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(appDataRoaming, { recursive: true, mode: 0o700 });
    fs.mkdirSync(appDataLocal, { recursive: true, mode: 0o700 });
    fs.mkdirSync(codebuddyDir, { recursive: true, mode: 0o700 });
    return {
        profileDir,
        appDataRoaming,
        appDataLocal,
        codebuddyDir,
        appDataRoamingDir: appDataRoaming,
        appDataLocalDir: appDataLocal,
    };
}
/**
 * Build an isolated environment for a WorkBuddy profile without mutating `baseEnv`.
 * CN keeps both internet env vars as `internal`; INTL must spawn with neither
 * `CODEBUDDY_INTERNET_ENVIRONMENT` nor `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT`
 * (deleted even when present in `baseEnv`).
 */
function buildWorkbuddyProfileEnv(profileDir, edition, baseEnv = process.env) {
    const normalizedEdition = (0, types_1.normalizeWorkbuddyEdition)(edition);
    const env = {
        ...baseEnv,
        USERPROFILE: profileDir,
        HOME: profileDir,
        APPDATA: path.join(profileDir, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(profileDir, 'AppData', 'Local'),
    };
    if (normalizedEdition === 'intl') {
        delete env.CODEBUDDY_INTERNET_ENVIRONMENT;
        delete env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT;
    }
    else {
        env.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal';
        env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT = 'internal';
    }
    return env;
}
function directoryHasNonEmptyFile(dir, maxDepth = 4, depth = 0) {
    if (depth > maxDepth)
        return false;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return false;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        try {
            if (entry.isFile()) {
                const stat = fs.statSync(full);
                if (stat.isFile() && stat.size > 0)
                    return true;
            }
            else if (entry.isDirectory()) {
                if (directoryHasNonEmptyFile(full, maxDepth, depth + 1))
                    return true;
            }
        }
        catch {
            /* ignore unreadable entry */
        }
    }
    return false;
}
exports.WORKBUDDY_CLI_AUTH_FILENAME = 'Tencent-Cloud.coding-copilot.info';
exports.WORKBUDDY_CLI_AUTH_RELATIVE_PATH = 'AppData/Local/CodeBuddyExtension/Data/Public/auth/' + exports.WORKBUDDY_CLI_AUTH_FILENAME;
/** Directory holding profile-local CodeBuddy/WorkBuddy CLI auth `.info` files. */
function getWorkbuddyProfileAuthDir(profileDir) {
    return path.join(profileDir, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}
/** Profile-local CodeBuddy/WorkBuddy CLI auth file path. */
function getWorkbuddyProfileAuthPath(profileDir) {
    return path.join(getWorkbuddyProfileAuthDir(profileDir), exports.WORKBUDDY_CLI_AUTH_FILENAME);
}
const AUTH_TOKEN_KEY_RE = /^(?:access_?token|refresh_?token)$/i;
const LOGOUT_ORIGIN_FILENAME_RE = /\.logout-origin\.json$/i;
function hasNonEmptyTokenValue(value) {
    return typeof value === 'string' && value.trim().length > 0;
}
function jsonContainsCredentialTokens(value, depth = 0) {
    if (depth > 8 || !value || typeof value !== 'object')
        return false;
    if (Array.isArray(value)) {
        return value.some((entry) => jsonContainsCredentialTokens(entry, depth + 1));
    }
    for (const [key, entry] of Object.entries(value)) {
        if (AUTH_TOKEN_KEY_RE.test(key) && hasNonEmptyTokenValue(entry))
            return true;
        if (entry && typeof entry === 'object' && jsonContainsCredentialTokens(entry, depth + 1))
            return true;
    }
    return false;
}
function isNonEmptyRegularFile(filePath) {
    try {
        const stat = fs.statSync(filePath);
        return stat.isFile() && stat.size > 0;
    }
    catch {
        return false;
    }
}
function asPlainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : null;
}
/** Accept finite numeric ms, numeric seconds (<1e12 → ×1000), or ISO date strings. */
function parseAuthExpiryTimestamp(value) {
    let numeric;
    if (typeof value === 'number') {
        numeric = value;
    }
    else if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed)
            return null;
        if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
            numeric = Number(trimmed);
        }
        else {
            const parsed = Date.parse(trimmed);
            return Number.isFinite(parsed) ? parsed : null;
        }
    }
    else {
        return null;
    }
    if (!Number.isFinite(numeric))
        return null;
    return numeric < 1e12 ? numeric * 1000 : numeric;
}
function collectTokenStrings(value, out, depth = 0) {
    if (depth > 8 || !value || typeof value !== 'object')
        return;
    if (Array.isArray(value)) {
        for (const entry of value)
            collectTokenStrings(entry, out, depth + 1);
        return;
    }
    for (const [key, entry] of Object.entries(value)) {
        if (AUTH_TOKEN_KEY_RE.test(key) && typeof entry === 'string' && entry.trim()) {
            out.push(entry.trim());
        }
        else if (entry && typeof entry === 'object') {
            collectTokenStrings(entry, out, depth + 1);
        }
    }
}
function extractJwtExpiryMs(parsed) {
    const tokens = [];
    collectTokenStrings(parsed, tokens);
    for (const token of tokens) {
        const parts = token.split('.');
        if (parts.length !== 3)
            continue;
        try {
            const payloadRaw = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
            const payload = asPlainObject(JSON.parse(payloadRaw));
            const exp = payload?.exp;
            if (typeof exp === 'number' && Number.isFinite(exp)) {
                return exp < 1e12 ? exp * 1000 : exp;
            }
        }
        catch {
            /* ignore non-JWT token strings */
        }
    }
    return null;
}
function hasNewerLogoutOriginMarker(authDir, mainMtimeMs) {
    let entries;
    try {
        entries = fs.readdirSync(authDir, { withFileTypes: true });
    }
    catch {
        return false;
    }
    for (const entry of entries) {
        if (!entry.isFile() || !LOGOUT_ORIGIN_FILENAME_RE.test(entry.name))
            continue;
        try {
            const stat = fs.statSync(path.join(authDir, entry.name));
            if (stat.isFile() && stat.mtimeMs > mainMtimeMs)
                return true;
        }
        catch {
            /* ignore unreadable marker */
        }
    }
    return false;
}
/**
 * Strict main-file-only local auth inspection. Only the profile's exact
 * `getWorkbuddyProfileAuthDir(profileDir)/Tencent-Cloud.coding-copilot.info`
 * is considered; rotated/backup `*.info` files and `.codebuddy/local_storage`
 * are ignored. Never logs token values.
 */
function inspectWorkbuddyLocalAuth(profileDir) {
    if (typeof profileDir !== 'string' || !profileDir.trim()) {
        return { valid: false, reason: 'missing' };
    }
    const authDir = getWorkbuddyProfileAuthDir(profileDir);
    const mainPath = path.join(authDir, exports.WORKBUDDY_CLI_AUTH_FILENAME);
    let mainStat;
    try {
        mainStat = fs.statSync(mainPath);
    }
    catch {
        return { valid: false, reason: 'missing' };
    }
    if (!mainStat.isFile() || mainStat.size <= 0 || mainStat.size > PROFILE_SNAPSHOT_MAX_FILE_BYTES) {
        return { valid: false, reason: 'invalid' };
    }
    if (hasNewerLogoutOriginMarker(authDir, mainStat.mtimeMs)) {
        return { valid: false, reason: 'logout_marker' };
    }
    let parsed;
    try {
        parsed = asPlainObject(JSON.parse(fs.readFileSync(mainPath, 'utf8')));
    }
    catch {
        return { valid: false, reason: 'invalid' };
    }
    if (!parsed || !jsonContainsCredentialTokens(parsed)) {
        return { valid: false, reason: 'invalid' };
    }
    const authObj = asPlainObject(parsed.auth);
    let expiryMs = null;
    if (authObj && Object.prototype.hasOwnProperty.call(authObj, 'refreshExpiresAt')) {
        expiryMs = parseAuthExpiryTimestamp(authObj.refreshExpiresAt);
    }
    if (expiryMs === null && authObj && Object.prototype.hasOwnProperty.call(authObj, 'expiresAt')) {
        expiryMs = parseAuthExpiryTimestamp(authObj.expiresAt);
    }
    if (expiryMs === null && Object.prototype.hasOwnProperty.call(parsed, 'expiresAt')) {
        expiryMs = parseAuthExpiryTimestamp(parsed.expiresAt);
    }
    if (expiryMs === null) {
        expiryMs = extractJwtExpiryMs(parsed);
    }
    if (expiryMs !== null && expiryMs <= Date.now()) {
        return { valid: false, reason: 'expired' };
    }
    return { valid: true, reason: 'ok' };
}
/**
 * Check whether a profile has real WorkBuddy auth credentials in its exact
 * profile-local main CLI auth `.info` file. Rotated/backup `.info` files and
 * `.codebuddy/local_storage` contents never count.
 */
function profileHasWorkbuddyAuth(profileDir) {
    try {
        return inspectWorkbuddyLocalAuth(profileDir).valid;
    }
    catch {
        return false;
    }
}
const WORKBUDDY_AUTH_STATES = [
    'disconnected',
    'unverified_local',
    'connected_verified',
    'auth_expired',
    'account_restricted',
];
function isWorkbuddyAuthState(value) {
    return typeof value === 'string' && WORKBUDDY_AUTH_STATES.includes(value);
}
/** Contract P0 v1 §R3 — safe default auth info (`disconnected`, never verified). */
function createDefaultWorkbuddyAuthInfo() {
    return { state: 'disconnected', verifiedAt: null };
}
/** Contract P0 v1 §R3.2 — true only for `connected_verified` / `unverified_local`. */
function isWorkbuddyAuthLoggedIn(state) {
    return state === 'connected_verified' || state === 'unverified_local';
}
/**
 * Contract P0 v1 §R3 — normalize persisted/legacy auth info defensively.
 * Missing/invalid state falls back to `disconnected`; `verifiedAt` is kept only
 * for `connected_verified` (string|null), and optional error fields are kept
 * only when non-empty/valid.
 */
function normalizeWorkbuddyAuthInfo(raw) {
    const obj = asPlainObject(raw);
    const state = obj && isWorkbuddyAuthState(obj.state) ? obj.state : 'disconnected';
    const normalized = {
        state,
        verifiedAt: state === 'connected_verified' && typeof obj?.verifiedAt === 'string' && obj.verifiedAt.trim()
            ? obj.verifiedAt.trim()
            : null,
    };
    const lastAuthError = obj?.lastAuthError;
    if (typeof lastAuthError === 'string' && lastAuthError.trim()) {
        normalized.lastAuthError = lastAuthError.trim();
    }
    const lastErrorCode = obj?.lastErrorCode;
    if (typeof lastErrorCode === 'number' && Number.isFinite(lastErrorCode)) {
        normalized.lastErrorCode = lastErrorCode;
    }
    else if (typeof lastErrorCode === 'string' && lastErrorCode.trim()) {
        normalized.lastErrorCode = lastErrorCode.trim();
    }
    const lastProbeError = obj?.lastProbeError;
    if (typeof lastProbeError === 'string' && lastProbeError.trim()) {
        normalized.lastProbeError = lastProbeError.trim();
    }
    return normalized;
}
/**
 * Contract P0 v1 §R3.3 — reconcile persisted auth against strict profile-local
 * main auth file inspection.
 * - Explicit `disconnected` / `auth_expired` / `account_restricted` are never
 *   auto-promoted.
 * - `connected_verified` / `unverified_local` are kept only while the strict
 *   local auth check passes; otherwise demoted to `auth_expired` (expired) or
 *   `disconnected`, with `verifiedAt: null`.
 * - Missing `auth` (legacy state): valid main auth → `unverified_local`,
 *   expired → `auth_expired`, else `disconnected`; legacy `loggedIn` is ignored.
 */
function reconcileWorkbuddyAuthForProfile(profileDir, existingAuth, legacyLoggedIn) {
    void legacyLoggedIn; // legacy boolean is never trusted as auth proof
    let inspected;
    const inspect = () => {
        try {
            return inspectWorkbuddyLocalAuth(profileDir);
        }
        catch {
            return { valid: false, reason: 'invalid' };
        }
    };
    if (existingAuth !== undefined && existingAuth !== null) {
        const normalized = normalizeWorkbuddyAuthInfo(existingAuth);
        if (normalized.state !== 'connected_verified' && normalized.state !== 'unverified_local') {
            return normalized;
        }
        inspected = inspect();
        if (inspected.valid)
            return normalized;
        return {
            state: inspected.reason === 'expired' ? 'auth_expired' : 'disconnected',
            verifiedAt: null,
        };
    }
    inspected = inspect();
    if (inspected.valid) {
        return { state: 'unverified_local', verifiedAt: null };
    }
    if (inspected.reason === 'expired') {
        return { state: 'auth_expired', verifiedAt: null };
    }
    return { state: 'disconnected', verifiedAt: null };
}
function copyRegularFilesRecursive(srcDir, destDir, maxDepth = 5, depth = 0) {
    if (depth > maxDepth)
        return 0;
    let entries;
    try {
        entries = fs.readdirSync(srcDir, { withFileTypes: true });
    }
    catch {
        return 0;
    }
    let copied = 0;
    for (const entry of entries) {
        const src = path.join(srcDir, entry.name);
        const dest = path.join(destDir, entry.name);
        try {
            if (entry.isDirectory()) {
                fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
                copied += copyRegularFilesRecursive(src, dest, maxDepth, depth + 1);
            }
            else if (entry.isFile()) {
                fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
                fs.copyFileSync(src, dest);
                copied += 1;
            }
        }
        catch {
            /* best-effort copy; never move/delete source */
        }
    }
    return copied;
}
function resolveLegacyAppDataLocal(options) {
    if (typeof options.legacyAppDataLocal === 'string' && options.legacyAppDataLocal.trim()) {
        return options.legacyAppDataLocal;
    }
    if (options.legacyHome !== undefined) {
        return path.join(options.legacyHome, 'AppData', 'Local');
    }
    return process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
}
function readMigrationMarker(markerPath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    }
    catch {
        /* ignore unreadable/invalid marker */
    }
    return {};
}
function writeMigrationMarker(markerPath, payload) {
    try {
        fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(markerPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    catch {
        /* marker write is best-effort */
    }
}
function copyNonEmptyFileBestEffort(src, dest) {
    try {
        if (!isNonEmptyRegularFile(src))
            return false;
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.copyFileSync(src, dest);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * One-time legacy migration into an isolated profile: copies (never moves/deletes)
 * `~/.codebuddy/local_storage` AND the non-empty legacy CLI auth `.info` file into
 * the target profile's AppData auth path. Existing markers without `authCopied:true`
 * are upgraded once when the target lacks real auth.
 */
function migrateLegacyWorkbuddyProfile(options) {
    const hubDir = options.hubDir;
    const targetSource = normalizeWorkbuddySourceId(options.sourceId) ?? sourceIdForEdition(options.edition ?? 'cn');
    const profileDir = getWorkbuddyProfileDir(hubDir, targetSource);
    const markerPath = path.join(profileDir, '.legacy-migration.json');
    const legacyEdition = (0, types_1.normalizeWorkbuddyEdition)(options.edition ?? 'cn');
    const legacySource = sourceIdForEdition(legacyEdition);
    if (legacySource !== targetSource) {
        return {
            migrated: false,
            profileDir,
            sourceId: targetSource,
            markerPath,
            reason: 'edition_mismatch',
        };
    }
    const legacyHome = options.legacyHome ?? os.homedir();
    const legacyAuthDir = path.join(legacyHome, '.codebuddy', 'local_storage');
    const legacyCliAuthFile = path.join(resolveLegacyAppDataLocal(options), 'CodeBuddyExtension', 'Data', 'Public', 'auth', exports.WORKBUDDY_CLI_AUTH_FILENAME);
    const targetAuthDir = path.join(profileDir, '.codebuddy', 'local_storage');
    const targetCliAuthFile = getWorkbuddyProfileAuthPath(profileDir);
    if (fs.existsSync(markerPath)) {
        const marker = readMigrationMarker(markerPath);
        if (marker.authCopied === true || profileHasWorkbuddyAuth(profileDir)) {
            return {
                migrated: false,
                profileDir,
                sourceId: targetSource,
                markerPath,
                reason: 'already_migrated',
            };
        }
        const authCopied = copyNonEmptyFileBestEffort(legacyCliAuthFile, targetCliAuthFile);
        if (!authCopied) {
            return {
                migrated: false,
                profileDir,
                sourceId: targetSource,
                markerPath,
                reason: 'already_migrated',
            };
        }
        writeMigrationMarker(markerPath, {
            ...marker,
            version: 2,
            authCopied: true,
            authFrom: legacyCliAuthFile,
            authTo: targetCliAuthFile,
        });
        return {
            migrated: true,
            profileDir,
            sourceId: targetSource,
            from: legacyCliAuthFile,
            to: targetCliAuthFile,
            markerPath,
            reason: 'copied',
        };
    }
    if (profileHasWorkbuddyAuth(profileDir)) {
        return {
            migrated: false,
            profileDir,
            sourceId: targetSource,
            markerPath,
            reason: 'profile_has_auth',
        };
    }
    const hasLegacyLocalStorage = fs.existsSync(legacyAuthDir) && directoryHasNonEmptyFile(legacyAuthDir, 2);
    const hasLegacyCliAuth = isNonEmptyRegularFile(legacyCliAuthFile);
    if (!hasLegacyLocalStorage && !hasLegacyCliAuth) {
        return {
            migrated: false,
            profileDir,
            sourceId: targetSource,
            markerPath,
            reason: 'legacy_missing',
        };
    }
    ensureWorkbuddyProfileDirs(hubDir, targetSource);
    let copiedFiles = 0;
    if (hasLegacyLocalStorage) {
        copiedFiles = copyRegularFilesRecursive(legacyAuthDir, targetAuthDir, 5, 0);
    }
    const authCopied = hasLegacyCliAuth
        ? copyNonEmptyFileBestEffort(legacyCliAuthFile, targetCliAuthFile)
        : false;
    if (copiedFiles === 0 && !authCopied) {
        return {
            migrated: false,
            profileDir,
            sourceId: targetSource,
            markerPath,
            reason: 'legacy_missing',
        };
    }
    const nowMs = (options.now ?? Date.now)();
    writeMigrationMarker(markerPath, {
        version: 2,
        migratedAt: new Date(nowMs).toISOString(),
        sourceId: targetSource,
        legacyEdition,
        copiedFiles,
        from: copiedFiles > 0 ? legacyAuthDir : legacyCliAuthFile,
        to: copiedFiles > 0 ? targetAuthDir : targetCliAuthFile,
        authCopied,
        authFrom: legacyCliAuthFile,
        authTo: targetCliAuthFile,
    });
    return {
        migrated: true,
        profileDir,
        sourceId: targetSource,
        from: copiedFiles > 0 ? legacyAuthDir : legacyCliAuthFile,
        to: copiedFiles > 0 ? targetAuthDir : targetCliAuthFile,
        markerPath,
        reason: 'copied',
    };
}
function copyProfileCacheFiles(profileDir, rootDir, snapshotDir, state, depth = 0) {
    if (depth > PROFILE_SNAPSHOT_MAX_DEPTH || state.copied >= PROFILE_SNAPSHOT_MAX_FILES)
        return;
    let entries;
    try {
        entries = fs.readdirSync(rootDir, { withFileTypes: true });
    }
    catch {
        return; // missing directories tolerated
    }
    for (const entry of entries) {
        if (state.copied >= PROFILE_SNAPSHOT_MAX_FILES)
            break;
        const full = path.join(rootDir, entry.name);
        try {
            if (entry.isDirectory()) {
                copyProfileCacheFiles(profileDir, full, snapshotDir, state, depth + 1);
                continue;
            }
            if (!entry.isFile())
                continue;
            const rel = path.relative(profileDir, full);
            if (!rel || rel.startsWith('..') || path.isAbsolute(rel))
                continue;
            const normalizedRel = rel.split(path.sep).join('/');
            const isJson = /\.json$/i.test(entry.name);
            const isLocalStorageAuth = normalizedRel.startsWith('.codebuddy/local_storage/');
            if (!isJson && !isLocalStorageAuth)
                continue;
            const stat = fs.statSync(full);
            if (!stat.isFile() || stat.size <= 0 || stat.size >= PROFILE_SNAPSHOT_MAX_FILE_BYTES)
                continue;
            const dest = path.join(snapshotDir, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
            fs.copyFileSync(full, dest);
            state.copied += 1;
        }
        catch {
            /* tolerate unreadable/in-flight files */
        }
    }
}
/**
 * Copy (never move) small (<2MB each) local cache/auth JSON files from a
 * profile's `.codebuddy`, `AppData/Roaming/WorkBuddy AI`, and
 * `AppData/Local/CodeBuddyExtension` into
 * `<hubDir>/profiles/_snapshots/<sourceId>/...` and return the snapshot dir.
 */
function snapshotWorkbuddyProfileCache(hubDir, sourceId) {
    const canonical = normalizeWorkbuddySourceId(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    const profileDir = getWorkbuddyProfileDir(hubDir, canonical);
    const snapshotDir = path.join(hubDir, 'profiles', '_snapshots', canonical);
    try {
        fs.rmSync(snapshotDir, { recursive: true, force: true });
    }
    catch {
        /* best-effort clean */
    }
    try {
        fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    }
    catch {
        /* tolerate filesystem errors; missing files return empty dir */
    }
    const roots = [
        path.join(profileDir, '.codebuddy'),
        path.join(profileDir, 'AppData', 'Roaming', 'WorkBuddy AI'),
        path.join(profileDir, 'AppData', 'Local', 'CodeBuddyExtension'),
    ];
    const state = { copied: 0 };
    for (const root of roots) {
        copyProfileCacheFiles(profileDir, root, snapshotDir, state);
    }
    return snapshotDir;
}
let conflictCache = null;
/**
 * Read-only, best-effort `cmdkey /list` scan for shared Windows Credential
 * Manager targets mentioning `codebuddy`/`workbuddy`. Cached, timed out, and
 * fully swallowed on failure; never logs or returns credential values.
 */
function detectWorkbuddyCredentialManagerConflict(options = {}) {
    const cacheMs = typeof options.cacheMs === 'number' && Number.isFinite(options.cacheMs)
        ? options.cacheMs
        : CREDENTIAL_CONFLICT_DEFAULT_CACHE_MS;
    const nowMs = (options.now ?? Date.now)();
    const injectedExec = options.execFileSync;
    if (conflictCache &&
        conflictCache.execFn === injectedExec &&
        cacheMs > 0 &&
        nowMs - conflictCache.checkedAt < cacheMs) {
        return { ...conflictCache.result };
    }
    const execFn = injectedExec ?? (process.platform === 'win32' ? node_child_process_1.execFileSync : undefined);
    let result = { risk: false, targets: 0 };
    if (execFn) {
        let output = '';
        try {
            const raw = execFn('cmdkey', ['/list'], {
                timeout: CREDENTIAL_CONFLICT_CMD_TIMEOUT_MS,
                windowsHide: true,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            output =
                typeof raw === 'string'
                    ? raw
                    : Buffer.isBuffer(raw)
                        ? raw.toString('utf8')
                        : String(raw ?? '');
        }
        catch {
            output = '';
        }
        const matchedTargets = new Set();
        for (const line of output.split(/\r?\n/)) {
            const match = /^\s*Target:\s*(.+?)\s*$/i.exec(line);
            if (!match)
                continue;
            const target = match[1].trim();
            if (!target)
                continue;
            if (/(?:codebuddy|workbuddy)/i.test(target)) {
                matchedTargets.add(target.toLowerCase());
            }
        }
        result = { risk: matchedTargets.size > 0, targets: matchedTargets.size };
    }
    conflictCache = { execFn: injectedExec, checkedAt: nowMs, result: { ...result } };
    return { ...result };
}
/** Canonical per-source WorkBuddy state file path (`<hubDir>/<sourceId>-<kind>.json`). */
function workbuddySourceJsonPath(hubDir, sourceId, kind) {
    const canonical = normalizeWorkbuddySourceId(sourceId) ?? types_1.WORKBUDDY_SOURCE_CN;
    return path.join(hubDir, `${canonical}-${kind}.json`);
}
/**
 * Copy legacy `workbuddy-*.json` files into `workbuddy-cn-*.json` when absent.
 * Copies only (never moves/deletes); returns the migrated destination paths.
 */
function migrateLegacyWorkbuddyStateFiles(hubDir) {
    const migrated = [];
    let entries;
    try {
        entries = fs.readdirSync(hubDir);
    }
    catch {
        return migrated;
    }
    for (const name of entries) {
        if (!/^workbuddy-.+\.json$/i.test(name))
            continue;
        if (name.startsWith(`${types_1.WORKBUDDY_SOURCE_CN}-`) || name.startsWith(`${types_1.WORKBUDDY_SOURCE_INTL}-`)) {
            continue;
        }
        const suffix = name.slice('workbuddy-'.length);
        if (!suffix)
            continue;
        const src = path.join(hubDir, name);
        const dest = path.join(hubDir, `${types_1.WORKBUDDY_SOURCE_CN}-${suffix}`);
        try {
            if (!fs.existsSync(src))
                continue;
            const stat = fs.statSync(src);
            if (!stat.isFile())
                continue;
            if (fs.existsSync(dest))
                continue;
            fs.copyFileSync(src, dest);
            migrated.push(dest);
        }
        catch {
            /* best-effort migration */
        }
    }
    return migrated;
}
//# sourceMappingURL=workbuddyProfiles.js.map