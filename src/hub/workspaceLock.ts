/**
 * Per-workspace FIFO lock (Contract v1 §3). Prevents parallel writes to the
 * same cwd. Node stdlib only; no Electron imports.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Canonical workspace key: realpath when possible, lowercased on win32. */
export function normalizeWorkspaceKey(cwd: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(cwd);
  } catch {
    resolved = path.resolve(cwd);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  timeoutMs?: number;
}

interface Queue {
  active: boolean;
  waiters: Waiter[];
}

export interface AcquireOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class WorkspaceLock {
  private queues = new Map<string, Queue>();

  private queueFor(key: string): Queue {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = { active: false, waiters: [] };
      this.queues.set(key, queue);
    }
    return queue;
  }

  private cleanup(key: string, queue: Queue): void {
    if (!queue.active && queue.waiters.length === 0) this.queues.delete(key);
  }

  private release(key: string): void {
    const queue = this.queues.get(key);
    if (!queue) return;
    const next = queue.waiters.shift();
    if (!next) {
      queue.active = false;
      this.cleanup(key, queue);
      return;
    }
    this.arm(key, queue, next);
  }

  private arm(key: string, queue: Queue, waiter: Waiter): void {
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.timer = undefined;
    waiter.onAbort = undefined;
    queue.active = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.release(key);
    };
    waiter.resolve(release);
  }

  private enqueue(key: string, queue: Queue, waiter: Waiter): void {
    const abort = () => {
      const index = queue.waiters.indexOf(waiter);
      if (index >= 0) queue.waiters.splice(index, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error('Workspace lock acquisition aborted'));
      this.cleanup(key, queue);
    };
    waiter.onAbort = abort;
    waiter.signal?.addEventListener('abort', abort, { once: true });
    if (waiter.timeoutMs !== undefined) {
      waiter.timer = setTimeout(() => {
        const index = queue.waiters.indexOf(waiter);
        if (index >= 0) queue.waiters.splice(index, 1);
        waiter.reject(new Error('Workspace lock acquisition timed out'));
        this.cleanup(key, queue);
      }, waiter.timeoutMs);
      waiter.timer.unref?.();
    }
    queue.waiters.push(waiter);
  }

  acquire(cwd: string, options: AcquireOptions = {}): Promise<() => void> {
    // Fail fast: an already-aborted signal must reject without acquiring.
    if (options.signal?.aborted) {
      return Promise.reject(new Error('Workspace lock acquisition aborted'));
    }
    const key = normalizeWorkspaceKey(cwd);
    const queue = this.queueFor(key);
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      };
      if (!queue.active) {
        this.arm(key, queue, waiter);
        return;
      }
      this.enqueue(key, queue, waiter);
    });
  }

  async withLock<T>(cwd: string, fn: () => Promise<T>, options: AcquireOptions = {}): Promise<T> {
    const release = await this.acquire(cwd, options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  activeCount(cwd?: string): number {
    if (cwd !== undefined) {
      const queue = this.queues.get(normalizeWorkspaceKey(cwd));
      return queue?.active ? 1 : 0;
    }
    let count = 0;
    for (const queue of this.queues.values()) if (queue.active) count += 1;
    return count;
  }
}
