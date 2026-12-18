import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type * as cp from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CliSubagentError,
  createStreamJsonAccumulator,
  killProcessTree,
  parseNpmCmdShim,
  resolveCodebuddyBinary,
  runCliSubagentTask,
} from '../hub/drivers/cliSubagent';
import { OAuthCreditsQuota } from '../hub/quota/oauthCredits';
import { resolveWorkbuddyCliModelId } from '../hub/workbuddyModels';
import type { FetchLike } from '../hub/quota/balanceApi';
import type { HubState, ProviderConfig } from '../hub/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-slice-b-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

interface FakeChildProcess extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: string[];
}

function createFakeChild(pid = 4242): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdinChunks = [];
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (chunk: string) => {
    child.stdinChunks.push(chunk);
  });
  return child;
}

function makeWbProvider(): ProviderConfig {
  return {
    id: 'workbuddy',
    label: 'WorkBuddy CLI',
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    models: [{ id: 'workbuddy-default', context_window: 200_000 }],
  };
}

function makeWbState(overrides: Partial<HubState['workbuddy']> = {}): HubState['workbuddy'] {
  return {
    enabled: false,
    selectedModel: 'workbuddy-default',
    allowAutoModelSwitch: false,
    autoSwitchScope: 'per_task',
    allowedAutoModels: ['workbuddy-default'],
    maxTurns: 20,
    creditFuseLimit: 50,
    officialCredits: null,
    activeTaskSpentCredits: 0,
    expiringSoon: [],
    quotaSource: 'unconfigured',
    lastSyncAt: null,
    ...overrides,
  };
}

describe('cliSubagent — §1.1 binary & Windows shim resolution', () => {
  it('parseNpmCmdShim resolves %dp0% and %~dp0 targets when they exist on disk', () => {
    const root = makeTempDir();
    const binJs = path.join(root, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy.js');
    fs.mkdirSync(path.dirname(binJs), { recursive: true });
    fs.writeFileSync(binJs, '#!/usr/bin/env node\n', 'utf8');

    const cmdPath = path.join(root, 'codebuddy.cmd');
    fs.writeFileSync(
      cmdPath,
      `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js" %*\r\n`,
      'utf8',
    );

    expect(parseNpmCmdShim(cmdPath)).toBe(path.resolve(binJs));

    const mjsPath = path.join(root, 'cli.mjs');
    fs.writeFileSync(mjsPath, 'export {};\n', 'utf8');
    const cmd2 = path.join(root, 'cbc.cmd');
    fs.writeFileSync(cmd2, `@ECHO off\r\nnode %~dp0\\cli.mjs %*\r\n`, 'utf8');
    expect(parseNpmCmdShim(cmd2)).toBe(path.resolve(mjsPath));
  });

  it('parseNpmCmdShim returns undefined when target script is missing', () => {
    const root = makeTempDir();
    const cmdPath = path.join(root, 'broken.cmd');
    fs.writeFileSync(cmdPath, `"%_prog%" "%dp0%\\missing\\codebuddy.js" %*\r\n`, 'utf8');
    expect(parseNpmCmdShim(cmdPath)).toBeUndefined();
    expect(parseNpmCmdShim(path.join(root, 'nonexistent.cmd'))).toBeUndefined();
  });

  it('resolveCodebuddyBinary honors search order: configured > env > PATH > npm_global', () => {
    const files = new Map<string, string>();
    const cmdInPath = 'C:\\bin\\codebuddy.cmd';
    const jsInPath = path.resolve('C:\\bin', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy.js');
    const envBin = 'C:\\env\\codebuddy.exe';
    const cfgBin = 'C:\\cfg\\codebuddy.js';
    const npmGlobalJs = path.join(
      'C:\\Users\\Test\\AppData\\Roaming',
      'npm',
      'node_modules',
      '@tencent-ai',
      'codebuddy-code',
      'bin',
      'codebuddy.js',
    );

    files.set(cmdInPath, '"%_prog%" "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js" %*');
    files.set(jsInPath, 'console.log("ok")');
    files.set(envBin, '');
    files.set(cfgBin, '');
    files.set(npmGlobalJs, '');

    const existsSync = ((p: fs.PathLike) => files.has(String(p))) as typeof fs.existsSync;
    const readFileSync = ((p: fs.PathOrFileDescriptor) => {
      const val = files.get(String(p));
      if (val === undefined) throw new Error('ENOENT');
      return val;
    }) as typeof fs.readFileSync;

    // 1. Configured wins over all
    const r1 = resolveCodebuddyBinary({
      binaryPath: cfgBin,
      env: { AGY_CODEBUDDY_BIN: envBin, PATH: 'C:\\bin', APPDATA: 'C:\\Users\\Test\\AppData\\Roaming' },
      platform: 'win32',
      existsSync,
      readFileSync,
    });
    expect(r1).toEqual({ available: true, command: cfgBin, entryJs: cfgBin, source: 'configured' });

    // 2. Env wins over PATH
    const r2 = resolveCodebuddyBinary({
      env: { CODEBUDDY_BIN: envBin, PATH: 'C:\\bin' },
      platform: 'win32',
      existsSync,
      readFileSync,
    });
    expect(r2).toEqual({ available: true, command: envBin, source: 'env' });

    // 3. PATH .cmd shim resolves entryJs for Node-direct spawn
    const r3 = resolveCodebuddyBinary({
      env: { PATH: 'C:\\bin' },
      platform: 'win32',
      existsSync,
      readFileSync,
    });
    expect(r3).toEqual({ available: true, command: cmdInPath, entryJs: jsInPath, source: 'path' });

    // 4. npm_global fallback on win32
    const r4 = resolveCodebuddyBinary({
      env: { PATH: 'C:\\empty', APPDATA: 'C:\\Users\\Test\\AppData\\Roaming' },
      platform: 'win32',
      existsSync,
      readFileSync,
    });
    expect(r4).toEqual({ available: true, command: npmGlobalJs, entryJs: npmGlobalJs, source: 'npm_global' });

    // 5. Missing everywhere
    const r5 = resolveCodebuddyBinary({
      env: { PATH: '/usr/local/bin' },
      platform: 'linux',
      existsSync: () => false,
    });
    expect(r5).toEqual({ available: false });
  });
});

describe('cliSubagent — §1.2 NDJSON stream-json upsert accumulator', () => {
  it('deduplicates repeated frames by stable key and sums across distinct keys', () => {
    const acc = createStreamJsonAccumulator();

    // Turn 1: initial partial frame then updated snapshot with same request_id
    acc.push({
      type: 'assistant',
      session_id: 'sess-1',
      request_id: 'req-1',
      model: 'workbuddy-deep',
      message: { content: [{ type: 'text', text: 'Hello ' }] },
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20, credits_used: 1.5, cost_usd: 0.01 },
    });
    acc.push({
      type: 'assistant',
      session_id: 'sess-1',
      request_id: 'req-1',
      delta: { text: 'world!' },
      usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 20, credits_used: 2.0, cost_usd: 0.015 },
    });

    // Turn 2: camelCase usage keyed by session_id + turn, duplicated twice
    acc.push({
      type: 'content_block_delta',
      sessionId: 'sess-1',
      turn: 2,
      delta: { text: ' More.' },
      usage: { promptTokens: 50, completionTokens: 15, cachedTokens: 5, reasoningTokens: 8, credits: 1.25, total_cost_usd: 0.005 },
    });
    acc.push({
      type: 'content_block_delta',
      sessionId: 'sess-1',
      turn: 2,
      usage: { promptTokens: 50, completionTokens: 15, cachedTokens: 5, reasoningTokens: 8, credits: 1.25, total_cost_usd: 0.005 },
    });

    // Authoritative result frame overrides streamed delta concatenation
    acc.push({
      type: 'result',
      session_id: 'sess-1',
      result: 'Final authoritative answer',
    });

    expect(acc.getSessionId()).toBe('sess-1');
    expect(acc.getModel()).toBe('workbuddy-deep');
    expect(acc.getText()).toBe('Final authoritative answer');
    expect(acc.getTotals()).toEqual({
      input: 150,
      output: 40,
      cached: 25,
      reasoning: 8,
      creditsUsed: 3.25,
      costUsd: 0.02,
    });
    expect(acc.getError()).toBeUndefined();
  });

  it('classifies structured CLI errors (14018 quota, 401 auth, 429 rate limit)', () => {
    const acc1 = createStreamJsonAccumulator();
    acc1.push({ type: 'error', code: 14018, message: 'Insufficient credits' });
    expect(acc1.getError()).toEqual({ kind: 'quota_exhausted', code: 14018, message: 'Insufficient credits' });

    const acc2 = createStreamJsonAccumulator();
    acc2.push({ type: 'result', is_error: true, status: 401, message: 'Unauthorized token' });
    expect(acc2.getError()).toEqual({ kind: 'auth', code: 401, message: 'Unauthorized token' });

    const acc3 = createStreamJsonAccumulator();
    acc3.push({ type: 'error', code: 429, message: 'Rate limit exceeded' });
    expect(acc3.getError()).toEqual({ kind: 'rate_limit', code: 429, message: 'Rate limit exceeded' });
  });
});

describe('cliSubagent — §1.3 killProcessTree & runCliSubagentTask', () => {
  it('killProcessTree uses taskkill on win32 and negative-pid fallback on POSIX', async () => {
    const execCalls: Array<{ file: string; args: string[] }> = [];
    const fakeExecFile = ((file: string, args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
      execCalls.push({ file, args });
      cb(new Error('not found'));
    }) as unknown as typeof cp.execFile;

    await killProcessTree(1234, { platform: 'win32', execFile: fakeExecFile });
    expect(execCalls).toEqual([{ file: 'taskkill', args: ['/PID', '1234', '/T', '/F'] }]);

    const killCalls: Array<{ pid: number; sig: string | number }> = [];
    const fakeKill = ((pid: number, sig: string | number) => {
      killCalls.push({ pid, sig });
      if (pid < 0) throw new Error('ESRCH');
      return true;
    }) as unknown as typeof process.kill;

    await killProcessTree(5678, { platform: 'linux', kill: fakeKill });
    expect(killCalls).toEqual([
      { pid: -5678, sig: 'SIGKILL' },
      { pid: 5678, sig: 'SIGKILL' },
    ]);

    // No-op on invalid PIDs
    const noopKill = vi.fn();
    await killProcessTree(undefined, { platform: 'linux', kill: noopKill as unknown as typeof process.kill });
    await killProcessTree(0, { platform: 'linux', kill: noopKill as unknown as typeof process.kill });
    expect(noopKill).not.toHaveBeenCalled();
  });

  it('spawns Node-direct with entryJs, passes args + stdin prompt, and returns parsed result', async () => {
    const child = createFakeChild(7777);
    let capturedCmd = '';
    let capturedArgs: string[] = [];
    let capturedOpts: cp.SpawnOptions | undefined;

    const spawnImpl = ((cmd: string, args: string[], opts: cp.SpawnOptions) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedOpts = opts;
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({
            type: 'assistant',
            session_id: 'wb-sess-99',
            request_id: 'r1',
            text: 'Working...',
            usage: { input_tokens: 200, output_tokens: 50, credits_used: 3 },
          }) + '\n',
        );
        child.stdout.write(
          JSON.stringify({
            type: 'result',
            session_id: 'wb-sess-99',
            request_id: 'r1',
            result: 'All done!',
            usage: { input_tokens: 200, output_tokens: 80, credits_used: 4 },
          }) + '\n',
        );
        child.stdout.end();
        child.emit('close', 0);
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    const progressUpdates: Array<{ sessionId?: string; creditsUsed: number }> = [];
    const result = await runCliSubagentTask({
      prompt: 'Fix the bug',
      context: 'Context block',
      cwd: '/repo',
      model: 'workbuddy-deep',
      permissionMode: 'plan',
      maxTurns: 150, // Contract UI v3.6 §1: capped at cliSegmentMaxTurns (12)
      resumeSessionId: 'prev-sess',
      binary: { available: true, command: 'C:\\bin\\codebuddy.cmd', entryJs: 'C:\\bin\\codebuddy.js', source: 'path' },
      spawnImpl,
      onProgress: (info) => progressUpdates.push({ sessionId: info.sessionId, creditsUsed: info.totals.creditsUsed }),
    });

    expect(capturedCmd).toBe(process.execPath);
    expect(capturedArgs).toEqual([
      'C:\\bin\\codebuddy.js',
      '-p',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'plan',
      '--model',
      'deepseek-v4-pro',
      '--max-turns',
      '12',
      '--resume',
      'prev-sess',
    ]);
    expect(capturedOpts?.windowsHide).toBe(true);
    expect(child.stdinChunks.join('')).toBe('Context block\n\nFix the bug');
    expect(progressUpdates).toEqual([
      { sessionId: 'wb-sess-99', creditsUsed: 3 },
      { sessionId: 'wb-sess-99', creditsUsed: 4 },
    ]);
    expect(result.text).toBe('All done!');
    expect(result.sessionId).toBe('wb-sess-99');
    expect(result.usage.creditsUsed).toBe(4);
    expect(result.usage.output).toBe(80);
    expect(result.exitCode).toBe(0);
    expect(result.model).toBe('workbuddy-deep');
  });

  it('passes --permission-mode bypassPermissions when requested', async () => {
    const child = createFakeChild(7790);
    let capturedArgs: string[] = [];
    const spawnImpl = ((_cmd: string, args: string[]) => {
      capturedArgs = args;
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({
            type: 'result',
            session_id: 'wb-perm',
            request_id: 'r-perm',
            result: 'ok',
            usage: { input_tokens: 10, output_tokens: 5, credits_used: 0 },
          }) + '\n',
        );
        child.stdout.end();
        child.emit('close', 0);
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    const result = await runCliSubagentTask({
      prompt: 'run shell',
      permissionMode: 'bypassPermissions',
      binary: { available: true, command: 'codebuddy', source: 'path' },
      spawnImpl,
    });

    const idx = capturedArgs.indexOf('--permission-mode');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(capturedArgs[idx + 1]).toBe('bypassPermissions');
    expect(result.text).toBe('ok');
  });

  it('trips creditFuseLimit, kills process tree, and rejects with CREDIT_FUSE_TRIPPED', async () => {
    const child = createFakeChild(8888);
    const killMock = vi.fn(async () => {});

    const spawnImpl = (() => {
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({
            type: 'assistant',
            session_id: 'wb-fuse',
            request_id: 'r1',
            usage: { credits_used: 12 },
          }) + '\n',
        );
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    await expect(
      runCliSubagentTask({
        prompt: 'Expensive run',
        creditFuseLimit: 10,
        binary: { available: true, command: 'codebuddy', source: 'path' },
        spawnImpl,
        killProcessTreeImpl: killMock,
      }),
    ).rejects.toMatchObject({
      name: 'CliSubagentError',
      code: 'CREDIT_FUSE_TRIPPED',
      sessionId: 'wb-fuse',
    });

    expect(killMock).toHaveBeenCalledWith(8888);
  });

  it('maps 14018 structured error to QUOTA_EXHAUSTED and throws CLI_NOT_CONFIGURED when unavailable', async () => {
    await expect(
      runCliSubagentTask({
        prompt: 'Hi',
        binary: { available: false },
      }),
    ).rejects.toMatchObject({ code: 'CLI_NOT_CONFIGURED' });

    const child = createFakeChild(9999);
    const spawnImpl = (() => {
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ type: 'error', code: 14018, message: 'Quota exhausted (14018)' }) + '\n');
        child.stdout.end();
        child.emit('close', 1);
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    await expect(
      runCliSubagentTask({
        prompt: 'Hi',
        binary: { available: true, command: 'codebuddy', source: 'path' },
        spawnImpl,
      }),
    ).rejects.toBeInstanceOf(CliSubagentError);

    const child2 = createFakeChild(9998);
    const spawnImpl2 = (() => {
      queueMicrotask(() => {
        child2.stdout.write(JSON.stringify({ type: 'error', code: 14018, message: 'Quota exhausted (14018)' }) + '\n');
        child2.stdout.end();
        child2.emit('close', 1);
      });
      return child2 as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    await expect(
      runCliSubagentTask({
        prompt: 'Hi',
        binary: { available: true, command: 'codebuddy', source: 'path' },
        spawnImpl: spawnImpl2,
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXHAUSTED', exitCode: 1 });
  });

  it('aborts via AbortSignal and kills process tree', async () => {
    const child = createFakeChild(5555);
    const killMock = vi.fn(async () => {});
    const controller = new AbortController();

    const spawnImpl = (() => {
      queueMicrotask(() => controller.abort());
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    await expect(
      runCliSubagentTask({
        prompt: 'Long task',
        signal: controller.signal,
        binary: { available: true, command: 'codebuddy', source: 'path' },
        spawnImpl,
        killProcessTreeImpl: killMock,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    expect(killMock).toHaveBeenCalledWith(5555);
  });
});

describe('OAuthCreditsQuota — §2 Decision 4A credits store & snapshot', () => {
  it('never fabricates fake credits when disabled & unconfigured', () => {
    const dir = makeTempDir();
    const quota = new OAuthCreditsQuota(dir, () => Date.UTC(2026, 4, 10, 12, 0, 0));
    const snap = quota.snapshot(makeWbProvider(), makeWbState({ enabled: false }), false);

    expect(snap.status).toBe('unconfigured');
    expect(snap.source).toBe('unconfigured');
    expect(snap.balance).toBeUndefined();
    expect(snap.spentTodayUsd).toBeUndefined();
  });

  it('records CLI frame credits, manual reconcile, and UTC day/month rollovers', () => {
    const dir = makeTempDir();
    let clock = Date.UTC(2026, 4, 31, 23, 0, 0); // 2026-05-31
    const quota = new OAuthCreditsQuota(dir, () => clock);

    // Manual reconcile sets baseline
    const rec = quota.reconcileManual({
      remainingCredits: 100,
      expiringSoon: [{ amount: 20, daysLeft: 14 }],
      note: 'Dashboard check',
    });
    expect(rec.source).toBe('manual_reconcile');
    expect(rec.remainingCredits).toBe(100);
    expect(rec.reconciledAt).toBeDefined();

    // CLI frame decrements known remainingCredits and keeps manual_reconcile source
    const after1 = quota.recordCliFrameCredits(15);
    expect(after1.source).toBe('manual_reconcile');
    expect(after1.remainingCredits).toBe(85);
    expect(after1.spentTodayCredits).toBe(15);
    expect(after1.spentMonthCredits).toBe(15);

    // Reload from disk verifies atomic persistence
    const reloaded = new OAuthCreditsQuota(dir, () => clock);
    expect(reloaded.getData().remainingCredits).toBe(85);
    expect(reloaded.getData().spentTodayCredits).toBe(15);

    // Advance to next day AND next month (2026-06-01) -> both counters roll over
    clock = Date.UTC(2026, 5, 1, 1, 0, 0);
    const afterRollover = reloaded.recordCliFrameCredits(5);
    expect(afterRollover.dayKey).toBe('2026-06-01');
    expect(afterRollover.monthKey).toBe('2026-06');
    expect(afterRollover.spentTodayCredits).toBe(5);
    expect(afterRollover.spentMonthCredits).toBe(5);
    expect(afterRollover.remainingCredits).toBe(80);
  });

  it('computes snapshot statuses: ok, warn (low balance or expiringSoon <=7d), exhausted (0)', () => {
    const dir = makeTempDir();
    const quota = new OAuthCreditsQuota(dir, () => Date.UTC(2026, 4, 10));
    const provider = makeWbProvider();
    const wbEnabled = makeWbState({ enabled: true });

    // Healthy balance
    quota.reconcileManual({ remainingCredits: 50, expiringSoon: [{ amount: 10, daysLeft: 15 }] });
    let snap = quota.snapshot(provider, wbEnabled, true);
    expect(snap.status).toBe('ok');
    expect(snap.balance).toBe(50);
    expect(snap.currency).toBe('credits');
    expect(snap.spentTodayUsd).toBeUndefined();

    // Expiring soon (<=7 days) triggers warn
    quota.reconcileManual({ remainingCredits: 50, expiringSoon: [{ amount: 10, daysLeft: 5 }] });
    snap = quota.snapshot(provider, wbEnabled, true);
    expect(snap.status).toBe('warn');
    expect(snap.expiringSoon).toEqual([{ amount: 10, daysLeft: 5 }]);

    // Low remaining (<=10) triggers warn
    quota.reconcileManual({ remainingCredits: 8, expiringSoon: [] });
    snap = quota.snapshot(provider, wbEnabled, true);
    expect(snap.status).toBe('warn');

    // Zero remaining triggers exhausted
    quota.recordCliFrameCredits(8);
    snap = quota.snapshot(provider, wbEnabled, true);
    expect(snap.balance).toBe(0);
    expect(snap.status).toBe('exhausted');
  });

  it('refreshFromEndpoint uses single-flight promise, stale-lock cleanup, and never overwrites valid data on failure', async () => {
    const dir = makeTempDir();
    const now = Date.UTC(2026, 4, 10, 12, 0, 0);
    let fetchCalls = 0;
    let resolveFetch!: (value: { status: number; body: string }) => void;

    const fetchImpl: FetchLike = async () => {
      fetchCalls += 1;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    };

    const quota = new OAuthCreditsQuota(dir, () => now, fetchImpl);
    quota.reconcileManual({ remainingCredits: 42 });

    // Pre-create a stale lock (>30s old) to verify stale-lock cleanup
    const lockFile = path.join(dir, 'custom.lock');
    fs.writeFileSync(lockFile, '99999\n', 'utf8');
    const staleDate = new Date(now - 60_000);
    fs.utimesSync(lockFile, staleDate, staleDate);

    // Fire two concurrent refreshes -> single-flight should issue only 1 fetch
    const p1 = quota.refreshFromEndpoint({ endpoint: 'https://example.test/credits', token: 'tok', lockFile });
    const p2 = quota.refreshFromEndpoint({ endpoint: 'https://example.test/credits', token: 'tok', lockFile });

    resolveFetch({
      status: 200,
      body: JSON.stringify({ credits: 120, expiringSoon: [{ amount: 30, daysLeft: 3 }] }),
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchCalls).toBe(1);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.data.source).toBe('oauth_api');
    expect(r1.data.remainingCredits).toBe(120);
    expect(r1.data.expiringSoon).toEqual([{ amount: 30, daysLeft: 3 }]);
    expect(fs.existsSync(lockFile)).toBe(false);

    // Failure must NOT overwrite valid data
    const failingQuota = new OAuthCreditsQuota(dir, () => now, async () => ({ status: 503, body: 'unavailable' }));
    const failRes = await failingQuota.refreshFromEndpoint({ endpoint: 'https://example.test/credits' });
    expect(failRes.ok).toBe(false);
    expect(failRes.data.remainingCredits).toBe(120);
    expect(failRes.data.source).toBe('oauth_api');
  });
});

describe('resolveWorkbuddyCliModelId — WorkBuddy CLI model slug translation', () => {
  it('maps CN display names to supported CN CLI IDs', () => {
    expect(resolveWorkbuddyCliModelId('Deepseek-V4.1-Flash', 'workbuddy-cn')).toBe('deepseek-v4.1-flash');
    expect(resolveWorkbuddyCliModelId('  Hy4 flash  ', 'workbuddy-cn')).toBe('hy4flash-free');
    expect(resolveWorkbuddyCliModelId('Hy4', 'cn')).toBe('hy4std');
    expect(resolveWorkbuddyCliModelId('Fast', 'workbuddy-cn')).toBe('hy4flash');
    expect(resolveWorkbuddyCliModelId('Max', 'workbuddy-cn')).toBe('deepseek-v4-pro');
    expect(resolveWorkbuddyCliModelId('MiniMax-M4', 'workbuddy-cn')).toBe('minimax-m4');
    expect(resolveWorkbuddyCliModelId('workbuddy-default', 'workbuddy-cn')).toBe('deepseek-v4.1-flash');
    expect(resolveWorkbuddyCliModelId('workbuddy-fast', 'workbuddy-cn')).toBe('hy4flash');
    expect(resolveWorkbuddyCliModelId('workbuddy-deep', 'workbuddy-cn')).toBe('deepseek-v4-pro');
    // Case/space-insensitive display names.
    expect(resolveWorkbuddyCliModelId('  HY4   FLASH  ', 'workbuddy-cn')).toBe('hy4flash-free');
  });

  it('maps INTL display names to supported INTL CLI IDs', () => {
    expect(resolveWorkbuddyCliModelId('Deepseek-V4.1-Flash', 'workbuddy-intl')).toBe('deepseek-v4.1-flash');
    expect(resolveWorkbuddyCliModelId('Hy4 flash', 'workbuddy-intl')).toBe('hy3');
    expect(resolveWorkbuddyCliModelId('Hy4', 'intl')).toBe('hy4-preview');
    expect(resolveWorkbuddyCliModelId('Fast', 'workbuddy-intl')).toBe('fast-model');
    expect(resolveWorkbuddyCliModelId('Max', 'workbuddy-intl')).toBe('primary-model');
    expect(resolveWorkbuddyCliModelId('MiniMax-M4', 'workbuddy-intl')).toBe('minimax-m3.1-flash');
    expect(resolveWorkbuddyCliModelId('workbuddy-default', 'workbuddy-intl')).toBe('default-model');
    expect(resolveWorkbuddyCliModelId('workbuddy-fast', 'workbuddy-intl')).toBe('fast-model');
    expect(resolveWorkbuddyCliModelId('workbuddy-deep', 'workbuddy-intl')).toBe('primary-model');
    expect(resolveWorkbuddyCliModelId('GPT-6-Astra', 'workbuddy-intl')).toBe('gpt-6-astra');
    expect(resolveWorkbuddyCliModelId('GPT-6.2-Sol', 'workbuddy-intl')).toBe('gpt-6-sol');
    expect(resolveWorkbuddyCliModelId('GPT-6.2-Astra', 'workbuddy-intl')).toBe('gpt-6-astra');
  });

  it('returns valid CLI slugs as-is and passes through base fallbacks and unknown values', () => {
    for (const slug of [
      'deepseek-v4.1-flash',
      'hy4flash-free',
      'hy4flash',
      'minimax-m4',
      'gpt-6-astra',
      'default-model',
      'hy4std',
    ]) {
      expect(resolveWorkbuddyCliModelId(` ${slug} `, 'workbuddy-cn')).toBe(slug);
      expect(resolveWorkbuddyCliModelId(slug, 'workbuddy-intl')).toBe(slug);
    }
    expect(resolveWorkbuddyCliModelId('Deepseek-V4-Flash')).toBe('deepseek-v4-flash');
    expect(resolveWorkbuddyCliModelId('Deepseek-V4-Pro')).toBe('deepseek-v4-pro');
    expect(resolveWorkbuddyCliModelId('custom-unknown-model', 'workbuddy-cn')).toBe('custom-unknown-model');
    expect(resolveWorkbuddyCliModelId('', 'workbuddy-cn')).toBe('');
  });

  it('passes mapped CLI slug to --model while preserving logical result model', async () => {
    const run = async (model: string, sourceId: 'workbuddy-cn' | 'workbuddy-intl') => {
      const child = createFakeChild(7788);
      let capturedArgs: string[] = [];
      const spawnImpl = ((_cmd: string, args: string[]) => {
        capturedArgs = args;
        queueMicrotask(() => {
          child.stdout.write(
            JSON.stringify({
              type: 'assistant',
              session_id: 'wb-slug-1',
              request_id: 'r-slug',
              model: sourceId === 'workbuddy-cn' ? 'hy4flash-free' : 'hy3',
              text: 'ok',
              usage: { input_tokens: 10, output_tokens: 5, credits_used: 0 },
            }) + '\n',
          );
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              session_id: 'wb-slug-1',
              request_id: 'r-slug',
              result: 'mapped-ok',
              usage: { input_tokens: 10, output_tokens: 5, credits_used: 0 },
            }) + '\n',
          );
          child.stdout.end();
          child.emit('close', 0);
        });
        return child as unknown as cp.ChildProcess;
      }) as unknown as typeof cp.spawn;

      const result = await runCliSubagentTask({
        prompt: 'hi',
        model,
        sourceId,
        hubDir: makeTempDir(),
        binary: {
          available: true,
          command: 'C:\\bin\\codebuddy.cmd',
          entryJs: 'C:\\bin\\codebuddy.js',
          source: 'path',
        },
        spawnImpl,
      });
      const modelIdx = capturedArgs.indexOf('--model');
      return { modelArg: modelIdx >= 0 ? capturedArgs[modelIdx + 1] : undefined, result };
    };

    const cn = await run('Hy4 flash', 'workbuddy-cn');
    expect(cn.modelArg).toBe('hy4flash-free');
    expect(cn.result.model).toBe('Hy4 flash');
    expect(cn.result.text).toBe('mapped-ok');

    const intl = await run('Hy4 flash', 'workbuddy-intl');
    expect(intl.modelArg).toBe('hy3');
    expect(intl.result.model).toBe('Hy4 flash');
  });
});
