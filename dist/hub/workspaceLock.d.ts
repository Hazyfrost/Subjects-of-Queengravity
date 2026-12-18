/** Canonical workspace key: realpath when possible, lowercased on win32. */
export declare function normalizeWorkspaceKey(cwd: string): string;
export interface AcquireOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}
export declare class WorkspaceLock {
    private queues;
    private queueFor;
    private cleanup;
    private release;
    private arm;
    private enqueue;
    acquire(cwd: string, options?: AcquireOptions): Promise<() => void>;
    withLock<T>(cwd: string, fn: () => Promise<T>, options?: AcquireOptions): Promise<T>;
    activeCount(cwd?: string): number;
}
//# sourceMappingURL=workspaceLock.d.ts.map