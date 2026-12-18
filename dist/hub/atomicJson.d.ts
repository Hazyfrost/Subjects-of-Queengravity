/**
 * Return `YYYY-MM-DD` in `Asia/Shanghai` without depending on host timezone.
 */
export declare function getShanghaiDate(nowMs?: number): string;
/**
 * Atomically write JSON to `filePath` with a `.bak` backup of the previous file:
 *   1. Write serialized JSON to `${filePath}.tmp`
 *   2. Copy existing `filePath` to `${filePath}.bak` if present
 *   3. Atomically rename `${filePath}.tmp` -> `filePath`
 */
export declare function atomicWriteJsonWithBackup(filePath: string, data: unknown): void;
/**
 * Read and validate JSON from `filePath`; if missing, 0-byte, invalid JSON, or
 * fails `validate`, try `${filePath}.bak`; if still invalid, return
 * `createDefault()` and invoke `onWarning` once (never throws).
 */
export declare function readJsonWithBackupFallback<T>(filePath: string, validate: (v: unknown) => v is T, createDefault: () => T, onWarning?: (msg: string) => void): T;
//# sourceMappingURL=atomicJson.d.ts.map