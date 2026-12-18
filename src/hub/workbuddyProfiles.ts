/**
 * WorkBuddy CN/INTL multi-profile isolation utilities (Contract v1 §A/B).
 * Node stdlib only; no Electron imports.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync as nodeExecFileSync } from 'node:child_process';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  normalizeWorkbuddyEdition,
  type WorkbuddyAuthInfo,
  type WorkbuddyAuthState,
  type WorkbuddyEdition,
  type WorkbuddySourceId,
} from './types';
export { WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL, WORKBUDDY_SOURCE_IDS };
export type { WorkbuddySourceId };

const LEGACY_WORKBUDDY_SOURCE_ALIASES = new Set([
  'workbuddy',
  'workbuddy_cli',
  'workbuddy:active',
]);

const PROFILE_SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024; // < 2 MB per file
const PROFILE_SNAPSHOT_MAX_FILES = 500;
const PROFILE_SNAPSHOT_MAX_DEPTH = 6;
const CREDENTIAL_CONFLICT_DEFAULT_CACHE_MS = 60_000;
const CREDENTIAL_CONFLICT_CMD_TIMEOUT_MS = 3000;

/**
 * Normalize any WorkBuddy source selector/alias to a canonical virtual source id.
 * Accepts canonical source ids, `wb-cn`/`wb-intl`, `cn`/`intl`, and legacy
 * `workbuddy`/`workbuddy_cli`/`workbuddy:active` aliases (which map to CN).
 * Unknown inputs return `null`.
 */
export function normalizeWorkbuddySourceId(input?: unknown): WorkbuddySourceId | null {
  if (typeof input !== 'string') return null;
  const id = input.trim().toLowerCase();
  if (!id) return null;
  if (id === WORKBUDDY_SOURCE_CN || id === 'wb-cn' || id === 'cn' || LEGACY_WORKBUDDY_SOURCE_ALIASES.has(id)) {
    return WORKBUDDY_SOURCE_CN;
  }
  if (id === WORKBUDDY_SOURCE_INTL || id === 'wb-intl' || id === 'intl') {
    return WORKBUDDY_SOURCE_INTL;
  }
  return null;
}

/** True only for canonical virtual source ids (`workbuddy-cn` | `workbuddy-intl`). */
export function isWorkbuddySourceId(input: unknown): input is WorkbuddySourceId {
  return typeof input === 'string' && (input === WORKBUDDY_SOURCE_CN || input === WORKBUDDY_SOURCE_INTL);
}

/** True for canonical virtual source ids plus legacy WorkBuddy provider aliases. */
export function isWorkbuddyProviderId(input: unknown): boolean {
  if (typeof input !== 'string') return false;
  const id = input.trim().toLowerCase();
  return (
    id === WORKBUDDY_SOURCE_CN ||
    id === WORKBUDDY_SOURCE_INTL ||
    LEGACY_WORKBUDDY_SOURCE_ALIASES.has(id)
  );
}

/** Map a WorkBuddy edition selector to its virtual source id (`intl`→INTL, else CN). */
export function sourceIdForEdition(edition?: WorkbuddyEdition | string | null): WorkbuddySourceId {
  if (typeof edition === 'string' && edition.trim()) {
    const normalizedSource = normalizeWorkbuddySourceId(edition);
    if (normalizedSource) return normalizedSource;
  }
  return normalizeWorkbuddyEdition(edition) === 'intl'
    ? WORKBUDDY_SOURCE_INTL
    : WORKBUDDY_SOURCE_CN;
}

/** Map a virtual source id (or legacy alias) to its isolated edition (`cn` | `intl`). */
export function editionForSourceId(sourceId?: WorkbuddySourceId | string | null): 'cn' | 'intl' {
  return normalizeWorkbuddySourceId(sourceId) === WORKBUDDY_SOURCE_INTL ? 'intl' : 'cn';
}

/** Display label for a WorkBuddy virtual source (legacy aliases resolve to CN). */
export function labelForWorkbuddySource(id?: WorkbuddySourceId | string | null): string {
  return normalizeWorkbuddySourceId(id) === WORKBUDDY_SOURCE_INTL ? 'WorkBuddy INTL' : 'WorkBuddy CN';
}

/** `<hubDir>/profiles/wb-cn` or `<hubDir>/profiles/wb-intl`. */
export function getWorkbuddyProfileDir(
  hubDir: string,
  sourceId?: WorkbuddySourceId | string | null,
): string {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  return path.join(hubDir, 'profiles', canonical === WORKBUDDY_SOURCE_INTL ? 'wb-intl' : 'wb-cn');
}

export interface WorkbuddyProfileDirs {
  profileDir: string;
  appDataRoaming: string;
  appDataLocal: string;
  codebuddyDir: string;
  appDataRoamingDir: string;
  appDataLocalDir: string;
}

/** Create the isolated profile directory tree and return the directory paths. */
export function ensureWorkbuddyProfileDirs(
  hubDir: string,
  sourceId?: WorkbuddySourceId | string | null,
): WorkbuddyProfileDirs {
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
export function buildWorkbuddyProfileEnv(
  profileDir: string,
  edition?: WorkbuddyEdition | string | null,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const normalizedEdition = normalizeWorkbuddyEdition(edition);
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    USERPROFILE: profileDir,
    HOME: profileDir,
    APPDATA: path.join(profileDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(profileDir, 'AppData', 'Local'),
  };
  if (normalizedEdition === 'intl') {
    delete env.CODEBUDDY_INTERNET_ENVIRONMENT;
    delete env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT;
  } else {
    env.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal';
    env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT = 'internal';
  }
  return env;
}

function directoryHasNonEmptyFile(dir: string, maxDepth = 4, depth = 0): boolean {
  if (depth > maxDepth) return false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isFile()) {
        const stat = fs.statSync(full);
        if (stat.isFile() && stat.size > 0) return true;
      } else if (entry.isDirectory()) {
        if (directoryHasNonEmptyFile(full, maxDepth, depth + 1)) return true;
      }
    } catch {
      /* ignore unreadable entry */
    }
  }
  return false;
}

export const WORKBUDDY_CLI_AUTH_FILENAME = 'Tencent-Cloud.coding-copilot.info';
export const WORKBUDDY_CLI_AUTH_RELATIVE_PATH =
  'AppData/Local/CodeBuddyExtension/Data/Public/auth/' + WORKBUDDY_CLI_AUTH_FILENAME;

/** Directory holding profile-local CodeBuddy/WorkBuddy CLI auth `.info` files. */
export function getWorkbuddyProfileAuthDir(profileDir: string): string {
  return path.join(profileDir, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

/** Profile-local CodeBuddy/WorkBuddy CLI auth file path. */
export function getWorkbuddyProfileAuthPath(profileDir: string): string {
  return path.join(getWorkbuddyProfileAuthDir(profileDir), WORKBUDDY_CLI_AUTH_FILENAME);
}

const AUTH_TOKEN_KEY_RE = /^(?:access_?token|refresh_?token)$/i;
const LOGOUT_ORIGIN_FILENAME_RE = /\.logout-origin\.json$/i;

function hasNonEmptyTokenValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function jsonContainsCredentialTokens(value: unknown, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((entry) => jsonContainsCredentialTokens(entry, depth + 1));
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (AUTH_TOKEN_KEY_RE.test(key) && hasNonEmptyTokenValue(entry)) return true;
    if (entry && typeof entry === 'object' && jsonContainsCredentialTokens(entry, depth + 1)) return true;
  }
  return false;
}

function isNonEmptyRegularFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export type WorkbuddyLocalAuthReason = 'ok' | 'missing' | 'invalid' | 'expired' | 'logout_marker';

export interface WorkbuddyLocalAuthInspection {
  valid: boolean;
  reason: WorkbuddyLocalAuthReason;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Accept finite numeric ms, numeric seconds (<1e12 → ×1000), or ISO date strings. */
function parseAuthExpiryTimestamp(value: unknown): number | null {
  let numeric: number;
  if (typeof value === 'number') {
    numeric = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      numeric = Number(trimmed);
    } else {
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
  } else {
    return null;
  }
  if (!Number.isFinite(numeric)) return null;
  return numeric < 1e12 ? numeric * 1000 : numeric;
}

function collectTokenStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) collectTokenStrings(entry, out, depth + 1);
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (AUTH_TOKEN_KEY_RE.test(key) && typeof entry === 'string' && entry.trim()) {
      out.push(entry.trim());
    } else if (entry && typeof entry === 'object') {
      collectTokenStrings(entry, out, depth + 1);
    }
  }
}

function extractJwtExpiryMs(parsed: Record<string, unknown>): number | null {
  const tokens: string[] = [];
  collectTokenStrings(parsed, tokens);
  for (const token of tokens) {
    const parts = token.split('.');
    if (parts.length !== 3) continue;
    try {
      const payloadRaw = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      const payload = asPlainObject(JSON.parse(payloadRaw));
      const exp = payload?.exp;
      if (typeof exp === 'number' && Number.isFinite(exp)) {
        return exp < 1e12 ? exp * 1000 : exp;
      }
    } catch {
      /* ignore non-JWT token strings */
    }
  }
  return null;
}

function hasNewerLogoutOriginMarker(authDir: string, mainMtimeMs: number): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(authDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !LOGOUT_ORIGIN_FILENAME_RE.test(entry.name)) continue;
    try {
      const stat = fs.statSync(path.join(authDir, entry.name));
      if (stat.isFile() && stat.mtimeMs > mainMtimeMs) return true;
    } catch {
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
export function inspectWorkbuddyLocalAuth(profileDir: string): WorkbuddyLocalAuthInspection {
  if (typeof profileDir !== 'string' || !profileDir.trim()) {
    return { valid: false, reason: 'missing' };
  }
  const authDir = getWorkbuddyProfileAuthDir(profileDir);
  const mainPath = path.join(authDir, WORKBUDDY_CLI_AUTH_FILENAME);
  let mainStat: fs.Stats;
  try {
    mainStat = fs.statSync(mainPath);
  } catch {
    return { valid: false, reason: 'missing' };
  }
  if (!mainStat.isFile() || mainStat.size <= 0 || mainStat.size > PROFILE_SNAPSHOT_MAX_FILE_BYTES) {
    return { valid: false, reason: 'invalid' };
  }
  if (hasNewerLogoutOriginMarker(authDir, mainStat.mtimeMs)) {
    return { valid: false, reason: 'logout_marker' };
  }
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asPlainObject(JSON.parse(fs.readFileSync(mainPath, 'utf8')));
  } catch {
    return { valid: false, reason: 'invalid' };
  }
  if (!parsed || !jsonContainsCredentialTokens(parsed)) {
    return { valid: false, reason: 'invalid' };
  }
  const authObj = asPlainObject(parsed.auth);
  let expiryMs: number | null = null;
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
export function profileHasWorkbuddyAuth(profileDir: string): boolean {
  try {
    return inspectWorkbuddyLocalAuth(profileDir).valid;
  } catch {
    return false;
  }
}

const WORKBUDDY_AUTH_STATES: readonly WorkbuddyAuthState[] = [
  'disconnected',
  'unverified_local',
  'connected_verified',
  'auth_expired',
  'account_restricted',
];

function isWorkbuddyAuthState(value: unknown): value is WorkbuddyAuthState {
  return typeof value === 'string' && (WORKBUDDY_AUTH_STATES as readonly string[]).includes(value);
}

/** Contract P0 v1 §R3 — safe default auth info (`disconnected`, never verified). */
export function createDefaultWorkbuddyAuthInfo(): WorkbuddyAuthInfo {
  return { state: 'disconnected', verifiedAt: null };
}

/** Contract P0 v1 §R3.2 — true only for `connected_verified` / `unverified_local`. */
export function isWorkbuddyAuthLoggedIn(state?: WorkbuddyAuthState | string | null): boolean {
  return state === 'connected_verified' || state === 'unverified_local';
}

/**
 * Contract P0 v1 §R3 — normalize persisted/legacy auth info defensively.
 * Missing/invalid state falls back to `disconnected`; `verifiedAt` is kept only
 * for `connected_verified` (string|null), and optional error fields are kept
 * only when non-empty/valid.
 */
export function normalizeWorkbuddyAuthInfo(raw: unknown): WorkbuddyAuthInfo {
  const obj = asPlainObject(raw);
  const state: WorkbuddyAuthState =
    obj && isWorkbuddyAuthState(obj.state) ? obj.state : 'disconnected';
  const normalized: WorkbuddyAuthInfo = {
    state,
    verifiedAt:
      state === 'connected_verified' && typeof obj?.verifiedAt === 'string' && obj.verifiedAt.trim()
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
  } else if (typeof lastErrorCode === 'string' && lastErrorCode.trim()) {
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
export function reconcileWorkbuddyAuthForProfile(
  profileDir: string,
  existingAuth?: WorkbuddyAuthInfo | null,
  legacyLoggedIn?: boolean,
): WorkbuddyAuthInfo {
  void legacyLoggedIn; // legacy boolean is never trusted as auth proof
  let inspected: WorkbuddyLocalAuthInspection;
  const inspect = (): WorkbuddyLocalAuthInspection => {
    try {
      return inspectWorkbuddyLocalAuth(profileDir);
    } catch {
      return { valid: false, reason: 'invalid' };
    }
  };

  if (existingAuth !== undefined && existingAuth !== null) {
    const normalized = normalizeWorkbuddyAuthInfo(existingAuth);
    if (normalized.state !== 'connected_verified' && normalized.state !== 'unverified_local') {
      return normalized;
    }
    inspected = inspect();
    if (inspected.valid) return normalized;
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

function copyRegularFilesRecursive(
  srcDir: string,
  destDir: string,
  maxDepth = 5,
  depth = 0,
): number {
  if (depth > maxDepth) return 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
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
      } else if (entry.isFile()) {
        fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
        fs.copyFileSync(src, dest);
        copied += 1;
      }
    } catch {
      /* best-effort copy; never move/delete source */
    }
  }
  return copied;
}

export interface MigrateLegacyWorkbuddyProfileOptions {
  hubDir: string;
  sourceId?: WorkbuddySourceId | string | null;
  edition?: WorkbuddyEdition | string | null;
  legacyHome?: string;
  legacyAppDataLocal?: string;
  now?: () => number;
}

export interface MigrateLegacyWorkbuddyProfileResult {
  migrated: boolean;
  profileDir: string;
  sourceId: WorkbuddySourceId;
  from?: string;
  to?: string;
  markerPath?: string;
  reason: 'copied' | 'profile_has_auth' | 'already_migrated' | 'edition_mismatch' | 'legacy_missing';
}

function resolveLegacyAppDataLocal(options: MigrateLegacyWorkbuddyProfileOptions): string {
  if (typeof options.legacyAppDataLocal === 'string' && options.legacyAppDataLocal.trim()) {
    return options.legacyAppDataLocal;
  }
  if (options.legacyHome !== undefined) {
    return path.join(options.legacyHome, 'AppData', 'Local');
  }
  return process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
}

function readMigrationMarker(markerPath: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* ignore unreadable/invalid marker */
  }
  return {};
}

function writeMigrationMarker(markerPath: string, payload: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(markerPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* marker write is best-effort */
  }
}

function copyNonEmptyFileBestEffort(src: string, dest: string): boolean {
  try {
    if (!isNonEmptyRegularFile(src)) return false;
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(src, dest);
    return true;
  } catch {
    return false;
  }
}

/**
 * One-time legacy migration into an isolated profile: copies (never moves/deletes)
 * `~/.codebuddy/local_storage` AND the non-empty legacy CLI auth `.info` file into
 * the target profile's AppData auth path. Existing markers without `authCopied:true`
 * are upgraded once when the target lacks real auth.
 */
export function migrateLegacyWorkbuddyProfile(
  options: MigrateLegacyWorkbuddyProfileOptions,
): MigrateLegacyWorkbuddyProfileResult {
  const hubDir = options.hubDir;
  const targetSource =
    normalizeWorkbuddySourceId(options.sourceId) ?? sourceIdForEdition(options.edition ?? 'cn');
  const profileDir = getWorkbuddyProfileDir(hubDir, targetSource);
  const markerPath = path.join(profileDir, '.legacy-migration.json');

  const legacyEdition = normalizeWorkbuddyEdition(options.edition ?? 'cn');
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
  const legacyCliAuthFile = path.join(
    resolveLegacyAppDataLocal(options),
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    WORKBUDDY_CLI_AUTH_FILENAME,
  );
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

function copyProfileCacheFiles(
  profileDir: string,
  rootDir: string,
  snapshotDir: string,
  state: { copied: number },
  depth = 0,
): void {
  if (depth > PROFILE_SNAPSHOT_MAX_DEPTH || state.copied >= PROFILE_SNAPSHOT_MAX_FILES) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return; // missing directories tolerated
  }
  for (const entry of entries) {
    if (state.copied >= PROFILE_SNAPSHOT_MAX_FILES) break;
    const full = path.join(rootDir, entry.name);
    try {
      if (entry.isDirectory()) {
        copyProfileCacheFiles(profileDir, full, snapshotDir, state, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(profileDir, full);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const normalizedRel = rel.split(path.sep).join('/');
      const isJson = /\.json$/i.test(entry.name);
      const isLocalStorageAuth = normalizedRel.startsWith('.codebuddy/local_storage/');
      if (!isJson && !isLocalStorageAuth) continue;
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size <= 0 || stat.size >= PROFILE_SNAPSHOT_MAX_FILE_BYTES) continue;
      const dest = path.join(snapshotDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.copyFileSync(full, dest);
      state.copied += 1;
    } catch {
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
export function snapshotWorkbuddyProfileCache(
  hubDir: string,
  sourceId?: WorkbuddySourceId | string | null,
): string {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  const profileDir = getWorkbuddyProfileDir(hubDir, canonical);
  const snapshotDir = path.join(hubDir, 'profiles', '_snapshots', canonical);
  try {
    fs.rmSync(snapshotDir, { recursive: true, force: true });
  } catch {
    /* best-effort clean */
  }
  try {
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  } catch {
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

export type ExecFileSyncLike = (
  file: string,
  args: readonly string[],
  options?: {
    timeout?: number;
    windowsHide?: boolean;
    encoding?: BufferEncoding;
    stdio?: readonly ('ignore' | 'pipe' | 'inherit')[] | 'pipe' | 'ignore';
  },
) => string | Buffer;

export interface DetectWorkbuddyCredentialManagerConflictOptions {
  execFileSync?: ExecFileSyncLike;
  cacheMs?: number;
  now?: () => number;
}

export interface WorkbuddyCredentialManagerConflictResult {
  risk: boolean;
  targets: number;
}

let conflictCache: {
  execFn: ExecFileSyncLike | undefined;
  checkedAt: number;
  result: WorkbuddyCredentialManagerConflictResult;
} | null = null;

/**
 * Read-only, best-effort `cmdkey /list` scan for shared Windows Credential
 * Manager targets mentioning `codebuddy`/`workbuddy`. Cached, timed out, and
 * fully swallowed on failure; never logs or returns credential values.
 */
export function detectWorkbuddyCredentialManagerConflict(
  options: DetectWorkbuddyCredentialManagerConflictOptions = {},
): WorkbuddyCredentialManagerConflictResult {
  const cacheMs =
    typeof options.cacheMs === 'number' && Number.isFinite(options.cacheMs)
      ? options.cacheMs
      : CREDENTIAL_CONFLICT_DEFAULT_CACHE_MS;
  const nowMs = (options.now ?? Date.now)();
  const injectedExec = options.execFileSync;

  if (
    conflictCache &&
    conflictCache.execFn === injectedExec &&
    cacheMs > 0 &&
    nowMs - conflictCache.checkedAt < cacheMs
  ) {
    return { ...conflictCache.result };
  }

  const execFn: ExecFileSyncLike | undefined =
    injectedExec ?? (process.platform === 'win32' ? (nodeExecFileSync as unknown as ExecFileSyncLike) : undefined);

  let result: WorkbuddyCredentialManagerConflictResult = { risk: false, targets: 0 };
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
    } catch {
      output = '';
    }

    const matchedTargets = new Set<string>();
    for (const line of output.split(/\r?\n/)) {
      const match = /^\s*Target:\s*(.+?)\s*$/i.exec(line);
      if (!match) continue;
      const target = match[1].trim();
      if (!target) continue;
      if (/(?:codebuddy|workbuddy)/i.test(target)) {
        matchedTargets.add(target.toLowerCase());
      }
    }
    result = { risk: matchedTargets.size > 0, targets: matchedTargets.size };
  }

  conflictCache = { execFn: injectedExec, checkedAt: nowMs, result: { ...result } };
  return { ...result };
}

// ───────────────────────────── Per-source WorkBuddy state files ─────────────────────────────

export type WorkbuddyPerSourceJsonKind = 'state' | 'credits' | 'models';

/** Canonical per-source WorkBuddy state file path (`<hubDir>/<sourceId>-<kind>.json`). */
export function workbuddySourceJsonPath(
  hubDir: string,
  sourceId: WorkbuddySourceId | string | null | undefined,
  kind: WorkbuddyPerSourceJsonKind,
): string {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  return path.join(hubDir, `${canonical}-${kind}.json`);
}

/**
 * Copy legacy `workbuddy-*.json` files into `workbuddy-cn-*.json` when absent.
 * Copies only (never moves/deletes); returns the migrated destination paths.
 */
export function migrateLegacyWorkbuddyStateFiles(hubDir: string): string[] {
  const migrated: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(hubDir);
  } catch {
    return migrated;
  }
  for (const name of entries) {
    if (!/^workbuddy-.+\.json$/i.test(name)) continue;
    if (name.startsWith(`${WORKBUDDY_SOURCE_CN}-`) || name.startsWith(`${WORKBUDDY_SOURCE_INTL}-`)) {
      continue;
    }
    const suffix = name.slice('workbuddy-'.length);
    if (!suffix) continue;
    const src = path.join(hubDir, name);
    const dest = path.join(hubDir, `${WORKBUDDY_SOURCE_CN}-${suffix}`);
    try {
      if (!fs.existsSync(src)) continue;
      const stat = fs.statSync(src);
      if (!stat.isFile()) continue;
      if (fs.existsSync(dest)) continue;
      fs.copyFileSync(src, dest);
      migrated.push(dest);
    } catch {
      /* best-effort migration */
    }
  }
  return migrated;
}
