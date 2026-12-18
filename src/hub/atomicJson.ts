/**
 * Atomic JSON persistence with .bak backup fallback and timezone-aware
 * day-boundary utilities (Contract WorkBuddy v2 §1.1, Multi-Profile v1 §A).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDateKeyInTimezone } from './timezone';

/**
 * Return `YYYY-MM-DD` in `Asia/Shanghai` without depending on host timezone.
 */
export function getShanghaiDate(nowMs: number = Date.now()): string {
  return getDateKeyInTimezone(new Date(nowMs), 'Asia/Shanghai');
}

/**
 * Atomically write JSON to `filePath` with a `.bak` backup of the previous file:
 *   1. Write serialized JSON to `${filePath}.tmp`
 *   2. Copy existing `filePath` to `${filePath}.bak` if present
 *   3. Atomically rename `${filePath}.tmp` -> `filePath`
 */
export function atomicWriteJsonWithBackup(filePath: string, data: unknown): void {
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
      } catch {
        /* best-effort backup */
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

function tryReadValidJson<T>(filePath: string, validate: (v: unknown) => v is T): T | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || raw.trim().length === 0) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (validate(parsed)) return parsed;
  } catch {
    /* fall through to backup or default */
  }
  return undefined;
}

/**
 * Read and validate JSON from `filePath`; if missing, 0-byte, invalid JSON, or
 * fails `validate`, try `${filePath}.bak`; if still invalid, return
 * `createDefault()` and invoke `onWarning` once (never throws).
 */
export function readJsonWithBackupFallback<T>(
  filePath: string,
  validate: (v: unknown) => v is T,
  createDefault: () => T,
  onWarning?: (msg: string) => void,
): T {
  const primary = tryReadValidJson(filePath, validate);
  if (primary !== undefined) return primary;

  const bakPath = `${filePath}.bak`;
  const backup = tryReadValidJson(bakPath, validate);
  if (backup !== undefined) return backup;

  if (onWarning) {
    try {
      onWarning(`Failed to read valid JSON from ${path.basename(filePath)} or its .bak backup; using defaults.`);
    } catch {
      /* never throw from warning handler */
    }
  }
  return createDefault();
}
