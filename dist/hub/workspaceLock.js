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
exports.WorkspaceLock = void 0;
exports.normalizeWorkspaceKey = normalizeWorkspaceKey;
/**
 * Per-workspace FIFO lock (Contract v1 §3). Prevents parallel writes to the
 * same cwd. Node stdlib only; no Electron imports.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
/** Canonical workspace key: realpath when possible, lowercased on win32. */
function normalizeWorkspaceKey(cwd) {
    let resolved;
    try {
        resolved = fs.realpathSync(cwd);
    }
    catch {
        resolved = path.resolve(cwd);
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
class WorkspaceLock {
    constructor() {
        this.queues = new Map();
    }
    queueFor(key) {
        let queue = this.queues.get(key);
        if (!queue) {
            queue = { active: false, waiters: [] };
            this.queues.set(key, queue);
        }
        return queue;
    }
    cleanup(key, queue) {
        if (!queue.active && queue.waiters.length === 0)
            this.queues.delete(key);
    }
    release(key) {
        const queue = this.queues.get(key);
        if (!queue)
            return;
        const next = queue.waiters.shift();
        if (!next) {
            queue.active = false;
            this.cleanup(key, queue);
            return;
        }
        this.arm(key, queue, next);
    }
    arm(key, queue, waiter) {
        if (waiter.signal && waiter.onAbort)
            waiter.signal.removeEventListener('abort', waiter.onAbort);
        if (waiter.timer)
            clearTimeout(waiter.timer);
        waiter.timer = undefined;
        waiter.onAbort = undefined;
        queue.active = true;
        let released = false;
        const release = () => {
            if (released)
                return;
            released = true;
            this.release(key);
        };
        waiter.resolve(release);
    }
    enqueue(key, queue, waiter) {
        const abort = () => {
            const index = queue.waiters.indexOf(waiter);
            if (index >= 0)
                queue.waiters.splice(index, 1);
            if (waiter.timer)
                clearTimeout(waiter.timer);
            waiter.reject(new Error('Workspace lock acquisition aborted'));
            this.cleanup(key, queue);
        };
        waiter.onAbort = abort;
        waiter.signal?.addEventListener('abort', abort, { once: true });
        if (waiter.timeoutMs !== undefined) {
            waiter.timer = setTimeout(() => {
                const index = queue.waiters.indexOf(waiter);
                if (index >= 0)
                    queue.waiters.splice(index, 1);
                waiter.reject(new Error('Workspace lock acquisition timed out'));
                this.cleanup(key, queue);
            }, waiter.timeoutMs);
            waiter.timer.unref?.();
        }
        queue.waiters.push(waiter);
    }
    acquire(cwd, options = {}) {
        // Fail fast: an already-aborted signal must reject without acquiring.
        if (options.signal?.aborted) {
            return Promise.reject(new Error('Workspace lock acquisition aborted'));
        }
        const key = normalizeWorkspaceKey(cwd);
        const queue = this.queueFor(key);
        return new Promise((resolve, reject) => {
            const waiter = {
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
    async withLock(cwd, fn, options = {}) {
        const release = await this.acquire(cwd, options);
        try {
            return await fn();
        }
        finally {
            release();
        }
    }
    activeCount(cwd) {
        if (cwd !== undefined) {
            const queue = this.queues.get(normalizeWorkspaceKey(cwd));
            return queue?.active ? 1 : 0;
        }
        let count = 0;
        for (const queue of this.queues.values())
            if (queue.active)
                count += 1;
        return count;
    }
}
exports.WorkspaceLock = WorkspaceLock;
//# sourceMappingURL=workspaceLock.js.map