import { WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL, WORKBUDDY_SOURCE_IDS, type WorkbuddyAuthInfo, type WorkbuddyAuthState, type WorkbuddyEdition, type WorkbuddySourceId } from './types';
export { WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL, WORKBUDDY_SOURCE_IDS };
export type { WorkbuddySourceId };
/**
 * Normalize any WorkBuddy source selector/alias to a canonical virtual source id.
 * Accepts canonical source ids, `wb-cn`/`wb-intl`, `cn`/`intl`, and legacy
 * `workbuddy`/`workbuddy_cli`/`workbuddy:active` aliases (which map to CN).
 * Unknown inputs return `null`.
 */
export declare function normalizeWorkbuddySourceId(input?: unknown): WorkbuddySourceId | null;
/** True only for canonical virtual source ids (`workbuddy-cn` | `workbuddy-intl`). */
export declare function isWorkbuddySourceId(input: unknown): input is WorkbuddySourceId;
/** True for canonical virtual source ids plus legacy WorkBuddy provider aliases. */
export declare function isWorkbuddyProviderId(input: unknown): boolean;
/** Map a WorkBuddy edition selector to its virtual source id (`intl`→INTL, else CN). */
export declare function sourceIdForEdition(edition?: WorkbuddyEdition | string | null): WorkbuddySourceId;
/** Map a virtual source id (or legacy alias) to its isolated edition (`cn` | `intl`). */
export declare function editionForSourceId(sourceId?: WorkbuddySourceId | string | null): 'cn' | 'intl';
/** Display label for a WorkBuddy virtual source (legacy aliases resolve to CN). */
export declare function labelForWorkbuddySource(id?: WorkbuddySourceId | string | null): string;
/** `<hubDir>/profiles/wb-cn` or `<hubDir>/profiles/wb-intl`. */
export declare function getWorkbuddyProfileDir(hubDir: string, sourceId?: WorkbuddySourceId | string | null): string;
export interface WorkbuddyProfileDirs {
    profileDir: string;
    appDataRoaming: string;
    appDataLocal: string;
    codebuddyDir: string;
    appDataRoamingDir: string;
    appDataLocalDir: string;
}
/** Create the isolated profile directory tree and return the directory paths. */
export declare function ensureWorkbuddyProfileDirs(hubDir: string, sourceId?: WorkbuddySourceId | string | null): WorkbuddyProfileDirs;
/**
 * Build an isolated environment for a WorkBuddy profile without mutating `baseEnv`.
 * CN keeps both internet env vars as `internal`; INTL must spawn with neither
 * `CODEBUDDY_INTERNET_ENVIRONMENT` nor `CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT`
 * (deleted even when present in `baseEnv`).
 */
export declare function buildWorkbuddyProfileEnv(profileDir: string, edition?: WorkbuddyEdition | string | null, baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare const WORKBUDDY_CLI_AUTH_FILENAME = "Tencent-Cloud.coding-copilot.info";
export declare const WORKBUDDY_CLI_AUTH_RELATIVE_PATH: string;
/** Directory holding profile-local CodeBuddy/WorkBuddy CLI auth `.info` files. */
export declare function getWorkbuddyProfileAuthDir(profileDir: string): string;
/** Profile-local CodeBuddy/WorkBuddy CLI auth file path. */
export declare function getWorkbuddyProfileAuthPath(profileDir: string): string;
export type WorkbuddyLocalAuthReason = 'ok' | 'missing' | 'invalid' | 'expired' | 'logout_marker';
export interface WorkbuddyLocalAuthInspection {
    valid: boolean;
    reason: WorkbuddyLocalAuthReason;
}
/**
 * Strict main-file-only local auth inspection. Only the profile's exact
 * `getWorkbuddyProfileAuthDir(profileDir)/Tencent-Cloud.coding-copilot.info`
 * is considered; rotated/backup `*.info` files and `.codebuddy/local_storage`
 * are ignored. Never logs token values.
 */
export declare function inspectWorkbuddyLocalAuth(profileDir: string): WorkbuddyLocalAuthInspection;
/**
 * Check whether a profile has real WorkBuddy auth credentials in its exact
 * profile-local main CLI auth `.info` file. Rotated/backup `.info` files and
 * `.codebuddy/local_storage` contents never count.
 */
export declare function profileHasWorkbuddyAuth(profileDir: string): boolean;
/** Contract P0 v1 §R3 — safe default auth info (`disconnected`, never verified). */
export declare function createDefaultWorkbuddyAuthInfo(): WorkbuddyAuthInfo;
/** Contract P0 v1 §R3.2 — true only for `connected_verified` / `unverified_local`. */
export declare function isWorkbuddyAuthLoggedIn(state?: WorkbuddyAuthState | string | null): boolean;
/**
 * Contract P0 v1 §R3 — normalize persisted/legacy auth info defensively.
 * Missing/invalid state falls back to `disconnected`; `verifiedAt` is kept only
 * for `connected_verified` (string|null), and optional error fields are kept
 * only when non-empty/valid.
 */
export declare function normalizeWorkbuddyAuthInfo(raw: unknown): WorkbuddyAuthInfo;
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
export declare function reconcileWorkbuddyAuthForProfile(profileDir: string, existingAuth?: WorkbuddyAuthInfo | null, legacyLoggedIn?: boolean): WorkbuddyAuthInfo;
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
/**
 * One-time legacy migration into an isolated profile: copies (never moves/deletes)
 * `~/.codebuddy/local_storage` AND the non-empty legacy CLI auth `.info` file into
 * the target profile's AppData auth path. Existing markers without `authCopied:true`
 * are upgraded once when the target lacks real auth.
 */
export declare function migrateLegacyWorkbuddyProfile(options: MigrateLegacyWorkbuddyProfileOptions): MigrateLegacyWorkbuddyProfileResult;
/**
 * Copy (never move) small (<2MB each) local cache/auth JSON files from a
 * profile's `.codebuddy`, `AppData/Roaming/WorkBuddy AI`, and
 * `AppData/Local/CodeBuddyExtension` into
 * `<hubDir>/profiles/_snapshots/<sourceId>/...` and return the snapshot dir.
 */
export declare function snapshotWorkbuddyProfileCache(hubDir: string, sourceId?: WorkbuddySourceId | string | null): string;
export type ExecFileSyncLike = (file: string, args: readonly string[], options?: {
    timeout?: number;
    windowsHide?: boolean;
    encoding?: BufferEncoding;
    stdio?: readonly ('ignore' | 'pipe' | 'inherit')[] | 'pipe' | 'ignore';
}) => string | Buffer;
export interface DetectWorkbuddyCredentialManagerConflictOptions {
    execFileSync?: ExecFileSyncLike;
    cacheMs?: number;
    now?: () => number;
}
export interface WorkbuddyCredentialManagerConflictResult {
    risk: boolean;
    targets: number;
}
/**
 * Read-only, best-effort `cmdkey /list` scan for shared Windows Credential
 * Manager targets mentioning `codebuddy`/`workbuddy`. Cached, timed out, and
 * fully swallowed on failure; never logs or returns credential values.
 */
export declare function detectWorkbuddyCredentialManagerConflict(options?: DetectWorkbuddyCredentialManagerConflictOptions): WorkbuddyCredentialManagerConflictResult;
export type WorkbuddyPerSourceJsonKind = 'state' | 'credits' | 'models';
/** Canonical per-source WorkBuddy state file path (`<hubDir>/<sourceId>-<kind>.json`). */
export declare function workbuddySourceJsonPath(hubDir: string, sourceId: WorkbuddySourceId | string | null | undefined, kind: WorkbuddyPerSourceJsonKind): string;
/**
 * Copy legacy `workbuddy-*.json` files into `workbuddy-cn-*.json` when absent.
 * Copies only (never moves/deletes); returns the migrated destination paths.
 */
export declare function migrateLegacyWorkbuddyStateFiles(hubDir: string): string[];
//# sourceMappingURL=workbuddyProfiles.d.ts.map