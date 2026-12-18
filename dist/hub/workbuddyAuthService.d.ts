import * as cp from 'node:child_process';
import { type WorkbuddyAuthInfo, type WorkbuddyEdition, type WorkbuddySourceId, type WorkbuddySourceState } from './types';
import { type ResolvedCliBinary, type WorkbuddyLoginEdition, type WorkbuddySilentLoginOptions, type WorkbuddySilentLoginResult } from './drivers/cliSubagent';
export interface WorkbuddyAcpProbeModel {
    modelId: string;
    name?: string;
    description?: string;
    credits?: string;
    meta?: Record<string, unknown>;
}
export interface WorkbuddyAcpModels {
    currentModelId: string | null;
    availableModels: WorkbuddyAcpProbeModel[];
}
export type WorkbuddyProbeOutcome = 'connected_verified' | 'auth_expired' | 'account_restricted' | 'timeout' | 'network_error' | 'cli_unavailable' | 'error';
export interface WorkbuddyProbeResult {
    ok: boolean;
    outcome: WorkbuddyProbeOutcome;
    timedOut: boolean;
    sessionId?: string;
    models?: WorkbuddyAcpModels;
    error?: string;
    errorCode?: string | number;
    durationMs: number;
    exitCode?: number | null;
}
export interface ProbeWorkbuddyAcpOptions {
    profileDir: string;
    edition: WorkbuddyEdition | string;
    binary?: ResolvedCliBinary;
    resolveBinary?: () => ResolvedCliBinary;
    spawnImpl?: typeof cp.spawn;
    killTreeImpl?: (pid?: number) => void;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
}
export interface RunAcpLogoutBestEffortOptions {
    profileDir: string;
    edition: WorkbuddyEdition | string;
    binary?: ResolvedCliBinary;
    resolveBinary?: () => ResolvedCliBinary;
    spawnImpl?: typeof cp.spawn;
    killTreeImpl?: (pid?: number) => void;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
}
/** Probe a WorkBuddy CLI over newline-delimited JSON-RPC to verify ACP auth. */
export declare function probeWorkbuddyAcp(options: ProbeWorkbuddyAcpOptions): Promise<WorkbuddyProbeResult>;
/** Best-effort ACP logout; always resolves boolean, never throws. */
export declare function runAcpLogoutBestEffort(options: RunAcpLogoutBestEffortOptions): Promise<boolean>;
export interface WorkbuddyLoginOptions {
    forceReauth?: boolean;
    openExternal?: (url: string) => void | Promise<unknown>;
    binary?: ResolvedCliBinary;
}
export interface WorkbuddyLoginResult {
    ok: boolean;
    mode: 'already_connected' | 'cli_silent' | 'failed' | 'browser_fallback';
    sourceId?: WorkbuddySourceId;
    edition?: WorkbuddyEdition;
    loggedIn?: boolean;
    alreadyLoggedIn?: boolean;
    deduped?: boolean;
    message?: string;
    error?: string;
    auth?: WorkbuddyAuthInfo;
    models?: WorkbuddyAcpModels;
    stagingCleaned?: boolean;
}
export interface WorkbuddyLogoutResult {
    ok: boolean;
    sourceId?: WorkbuddySourceId;
    edition?: WorkbuddyEdition;
    auth?: WorkbuddyAuthInfo;
    error?: string;
    message?: string;
}
export interface WorkbuddyAuthServiceStore {
    getState: () => {
        workbuddySources?: Partial<Record<WorkbuddySourceId, WorkbuddySourceState>>;
        workbuddy?: WorkbuddySourceState;
    };
    setWorkbuddyConfig: (patch: Partial<WorkbuddySourceState>, sourceId?: string) => unknown;
}
export interface WorkbuddyAuthServiceOptions {
    hubDir: string;
    store: WorkbuddyAuthServiceStore;
    quota?: unknown;
    resolveBinary?: () => ResolvedCliBinary;
    spawnImpl?: typeof cp.spawn;
    killTreeImpl?: (pid?: number) => void;
    launchSilentLogin?: (edition: WorkbuddyLoginEdition | string, options: WorkbuddySilentLoginOptions) => WorkbuddySilentLoginResult;
    openExternal?: (url: string) => void | Promise<unknown>;
    onBroadcast?: () => void;
    broadcastState?: () => void;
    now?: () => number;
    probeTimeoutMs?: number;
    loginTimeoutMs?: number;
    probeImpl?: typeof probeWorkbuddyAcp;
    /** Injectable knobs for staging-dir cleanup retries (tests drive this without real sleeps). */
    stagingCleanup?: WorkbuddyStagingCleanupOptions;
}
export interface WorkbuddyStagingCleanupOptions {
    /** Bounded number of rm attempts (default 4, clamped to 1..8). */
    attempts?: number;
    /** First backoff delay in ms (default 150). */
    baseDelayMs?: number;
    /** Upper bound for a single backoff delay in ms (default 800). */
    maxDelayMs?: number;
    /** Delay before the best-effort deferred retry fires (default 5000). */
    delayedRetryDelayMs?: number;
    /** Skip scheduling the deferred retry timer. */
    disableDelayedRetry?: boolean;
    /** Injected removal (defaults to async fs.promises.rm recursive+force). */
    rmImpl?: (target: string) => void | Promise<void>;
    /** Injected existence probe (defaults to fs.existsSync). */
    existsImpl?: (target: string) => boolean;
    /** Injected backoff sleep (defaults to setTimeout). */
    sleepImpl?: (ms: number) => Promise<void>;
    /** Injected scheduler for the deferred retry (defaults to unref'd setTimeout). */
    scheduleImpl?: (fn: () => void, delayMs: number) => void;
}
export declare function getLoginStagingRoot(hubDir: string): string;
/**
 * Bounded async retry removal of a single staging dir.
 * Never throws; returns true only when the path no longer exists after the attempts.
 * On persistent failure a best-effort deferred retry is scheduled via an unref'd timer.
 */
export declare function cleanupLoginStagingDir(hubDir: string, target: string, opts?: WorkbuddyStagingCleanupOptions): Promise<boolean>;
/**
 * Best-effort cleanup of stale staging dirs belonging to a single source.
 * Only `wb-cn-*` / `wb-intl-*` dirs of this source are touched; the active lease dir
 * and the other source's dirs are always preserved.
 */
export declare function cleanupStaleLoginStagingDirs(hubDir: string, sourceId: string | WorkbuddySourceId, activeStagingDir?: string, opts?: WorkbuddyStagingCleanupOptions): Promise<string[]>;
export declare function cancelActiveWorkbuddyAuthLogin(): boolean;
export declare class WorkbuddyAuthService {
    private readonly options;
    constructor(options: WorkbuddyAuthServiceOptions);
    getAuth(sourceId: string | WorkbuddySourceId): WorkbuddyAuthInfo | undefined;
    probe(sourceId: string | WorkbuddySourceId, opts?: {
        timeoutMs?: number;
        binary?: ResolvedCliBinary;
    }): Promise<WorkbuddyProbeResult>;
    login(sourceId: string | WorkbuddySourceId, opts?: WorkbuddyLoginOptions): Promise<WorkbuddyLoginResult>;
    logout(sourceId?: string | WorkbuddySourceId): Promise<WorkbuddyLogoutResult>;
}
export declare function createWorkbuddyAuthService(options: WorkbuddyAuthServiceOptions): WorkbuddyAuthService;
//# sourceMappingURL=workbuddyAuthService.d.ts.map