/**
 * WorkBuddy multi-profile driver / models / quota tests (Contract v1 §A-§C, §G).
 *
 * Covers isolated CLI profile env/auth, per-source silent-login concurrency,
 * snapshot-copy read-only model/free-quota sync, timezone-aware free-quota
 * rollover/reset, and per-source OAuthCreditsQuota / QuotaManager isolation
 * with legacy back-compat.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type * as cp from 'node:child_process';

import {
  cancelActiveWorkbuddySilentLogin,
  createStreamJsonAccumulator,
  hasWorkbuddyLocalAuth,
  hasWorkbuddyProfileAuth,
  launchWorkbuddySilentLogin,
  runCliSubagentTask,
  type ResolvedCliBinary,
} from '../hub/drivers/cliSubagent';
import { WorkbuddyModelsManager } from '../hub/workbuddyModels';
import {
  extractServerFreeQuotaFromText,
  nextShanghaiMidnightIso,
  sanitizeFreeQuotasMap,
  WorkbuddyFreeQuotaEngine,
} from '../hub/workbuddyFreeQuota';
import { OAuthCreditsQuota, QuotaManager } from '../hub/quota/index';
import type { RecordCliFrameCreditsMeta } from '../hub/quota/oauthCredits';
import { HubStateStore } from '../hub/stateStore';
import {
  getWorkbuddyProfileAuthDir,
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
} from '../hub/workbuddyProfiles';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-wb-mp-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

interface FakeChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  stdinChunks: string[];
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
}

function makeFakeChild(pid: number): FakeChild {
  const stdin = new PassThrough();
  const stdinChunks: string[] = [];
  stdin.on('data', (chunk) => stdinChunks.push(String(chunk)));
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = stdin;
  child.stdinChunks = stdinChunks;
  child.kill = vi.fn();
  child.unref = vi.fn();
  return child;
}

const RUN_BINARY: ResolvedCliBinary = {
  available: true,
  command: 'C:\\bin\\codebuddy.cmd',
  entryJs: 'C:\\bin\\codebuddy.js',
  source: 'path',
};

const LOGIN_BINARY: ResolvedCliBinary = {
  available: true,
  command: 'C:\\bin\\codebuddy.cmd',
  entryJs: 'C:\\bin\\codebuddy.js',
  source: 'path',
};

afterEach(() => {
  cancelActiveWorkbuddySilentLogin();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
});

describe('cliSubagent — isolated profile env & profile-local auth', () => {
  function makeRunSpawn(pid: number) {
    const child = makeFakeChild(pid);
    const captured: Array<{ cmd: string; args: string[]; opts: cp.SpawnOptions | undefined }> = [];
    const spawnImpl = ((cmd: string, args: string[], opts: cp.SpawnOptions) => {
      captured.push({ cmd, args, opts });
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({ type: 'assistant', session_id: 'sess-mp', text: 'ok' }) + '\n',
        );
        child.stdout.write(
          JSON.stringify({
            type: 'result',
            session_id: 'sess-mp',
            result: 'done-mp',
            usage: { input_tokens: 10, output_tokens: 5, credits_used: 0 },
          }) + '\n',
        );
        child.stdout.end();
        child.emit('close', 0);
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;
    return { captured, spawnImpl };
  }

  it('spawns CN and INTL sources with distinct isolated profile env and never mutates process.env', async () => {
    const hubDir = makeTempDir('agy-wb-mp-env-');
    const envBefore = {
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      CODEBUDDY_INTERNET_ENVIRONMENT: process.env.CODEBUDDY_INTERNET_ENVIRONMENT,
    };

    const cnSpawn = makeRunSpawn(6101);
    const cnRes = await runCliSubagentTask({
      prompt: 'cn task',
      binary: RUN_BINARY,
      spawnImpl: cnSpawn.spawnImpl,
      sourceId: WORKBUDDY_SOURCE_CN,
      hubDir,
    });
    expect(cnRes.text).toBe('done-mp');

    const intlSpawn = makeRunSpawn(6102);
    const intlBaseEnv = {
      PATH: 'C:\\fake-bin',
      USERPROFILE: 'C:\\base-home',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'keep',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'keep-copilot',
    };
    const intlRes = await runCliSubagentTask({
      prompt: 'intl task',
      binary: RUN_BINARY,
      spawnImpl: intlSpawn.spawnImpl,
      sourceId: WORKBUDDY_SOURCE_INTL,
      hubDir,
      profileEnv: intlBaseEnv,
    });
    expect(intlRes.text).toBe('done-mp');

    const cnProfile = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN);
    const intlProfile = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_INTL);
    expect(cnProfile).not.toBe(intlProfile);
    expect(fs.existsSync(path.join(cnProfile, '.codebuddy'))).toBe(true);
    expect(fs.existsSync(path.join(intlProfile, 'AppData', 'Roaming'))).toBe(true);

    const cnEnv = cnSpawn.captured[0]!.opts!.env!;
    expect(cnEnv.USERPROFILE).toBe(cnProfile);
    expect(cnEnv.HOME).toBe(cnProfile);
    expect(cnEnv.APPDATA).toBe(path.join(cnProfile, 'AppData', 'Roaming'));
    expect(cnEnv.LOCALAPPDATA).toBe(path.join(cnProfile, 'AppData', 'Local'));
    expect(cnEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(cnEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');

    const intlEnv = intlSpawn.captured[0]!.opts!.env!;
    expect(intlEnv.USERPROFILE).toBe(intlProfile);
    expect(intlEnv.HOME).toBe(intlProfile);
    expect(intlEnv.APPDATA).toBe(path.join(intlProfile, 'AppData', 'Roaming'));
    expect(intlEnv.LOCALAPPDATA).toBe(path.join(intlProfile, 'AppData', 'Local'));
    expect(intlEnv.PATH).toBe('C:\\fake-bin');
    expect(intlEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect('CODEBUDDY_INTERNET_ENVIRONMENT' in intlEnv).toBe(false);
    expect('CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT' in intlEnv).toBe(false);
    expect(intlEnv.USERPROFILE).not.toBe(cnEnv.USERPROFILE);
    expect(intlBaseEnv).toEqual({
      PATH: 'C:\\fake-bin',
      USERPROFILE: 'C:\\base-home',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'keep',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'keep-copilot',
    });

    // Global process.env was never mutated.
    expect(process.env.USERPROFILE).toBe(envBefore.USERPROFILE);
    expect(process.env.HOME).toBe(envBefore.HOME);
    expect(process.env.APPDATA).toBe(envBefore.APPDATA);
    expect(process.env.LOCALAPPDATA).toBe(envBefore.LOCALAPPDATA);
    expect(process.env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe(envBefore.CODEBUDDY_INTERNET_ENVIRONMENT);
  });

  it('keeps legacy no-profile runCliSubagentTask call shape unchanged (no injected profile env)', async () => {
    const spawn = makeRunSpawn(6103);
    const res = await runCliSubagentTask({
      prompt: 'legacy task',
      binary: RUN_BINARY,
      spawnImpl: spawn.spawnImpl,
    });
    expect(res.text).toBe('done-mp');
    expect(spawn.captured[0]!.opts?.env).toBeUndefined();
  });

  it('requires a valid unexpired main .info for profile-local auth (strict, ignores local_storage)', () => {
    const hubDir = makeTempDir('agy-wb-mp-auth-');
    const cnProfile = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN);
    const intlProfile = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_INTL);

    expect(hasWorkbuddyProfileAuth(cnProfile)).toBe(false);
    expect(hasWorkbuddyLocalAuth({ hubDir, sourceId: WORKBUDDY_SOURCE_CN })).toBe(false);
    expect(hasWorkbuddyLocalAuth({ hubDir, sourceId: WORKBUDDY_SOURCE_INTL })).toBe(false);

    // Empty local_storage file does not count.
    writeFile(path.join(cnProfile, '.codebuddy', 'local_storage', 'empty.json'), '');
    expect(hasWorkbuddyProfileAuth(cnProfile)).toBe(false);

    // Token-bearing local_storage files do not count under strict main-file-only auth.
    writeFile(
      path.join(cnProfile, '.codebuddy', 'local_storage', 'auth.json'),
      JSON.stringify({ accessToken: 'cn-test-token' }),
    );
    expect(hasWorkbuddyProfileAuth(cnProfile)).toBe(false);
    expect(hasWorkbuddyLocalAuth({ hubDir, sourceId: WORKBUDDY_SOURCE_CN })).toBe(false);
    expect(hasWorkbuddyLocalAuth({ profileDir: cnProfile })).toBe(false);

    // Empty main .info file does not count.
    writeFile(getWorkbuddyProfileAuthPath(cnProfile), '');
    expect(hasWorkbuddyProfileAuth(cnProfile)).toBe(false);

    // Valid unexpired main .info counts; INTL remains unauthenticated.
    writeFile(
      getWorkbuddyProfileAuthPath(cnProfile),
      JSON.stringify({
        auth: {
          accessToken: 'cn-test-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
        },
      }),
    );
    expect(hasWorkbuddyProfileAuth(cnProfile)).toBe(true);
    expect(hasWorkbuddyProfileAuth(intlProfile)).toBe(false);
    expect(hasWorkbuddyLocalAuth({ hubDir, sourceId: WORKBUDDY_SOURCE_CN })).toBe(true);
    expect(hasWorkbuddyLocalAuth({ hubDir, sourceId: WORKBUDDY_SOURCE_INTL })).toBe(false);
    expect(hasWorkbuddyLocalAuth({ profileDir: intlProfile })).toBe(false);
    expect(hasWorkbuddyLocalAuth(getWorkbuddyProfileAuthDir(cnProfile))).toBe(true);
  });
});

describe('cliSubagent — per-source silent login isolation', () => {
  it('runs CN and INTL logins concurrently with isolated env and cancels per source', () => {
    const hubDir = makeTempDir('agy-wb-mp-login-');
    const cnChild = makeFakeChild(7101);
    const intlChild = makeFakeChild(7102);
    const spawnImpl = vi
      .fn()
      .mockReturnValueOnce(cnChild as unknown as cp.ChildProcess)
      .mockReturnValueOnce(intlChild as unknown as cp.ChildProcess);
    const killTree = vi.fn(async () => undefined);
    const baseEnv = { PATH: 'C:\\fake', USERPROFILE: 'C:\\legacy-home', CODEBUDDY_INTERNET_ENVIRONMENT: 'keep' };

    const cnRes = launchWorkbuddySilentLogin('cn', {
      sourceId: WORKBUDDY_SOURCE_CN,
      hubDir,
      binary: LOGIN_BINARY,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      killProcessTreeImpl: killTree as never,
      profileEnv: baseEnv,
      timeoutMs: 0,
    });
    const intlRes = launchWorkbuddySilentLogin('intl', {
      sourceId: WORKBUDDY_SOURCE_INTL,
      hubDir,
      binary: LOGIN_BINARY,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      killProcessTreeImpl: killTree as never,
      profileEnv: baseEnv,
      timeoutMs: 0,
    });

    expect(cnRes.ok).toBe(true);
    expect(cnRes.mode).toBe('cli_silent');
    expect(cnRes.edition).toBe('cn');
    expect(cnRes.sourceId).toBe(WORKBUDDY_SOURCE_CN);
    expect(cnRes.profileDir).toBe(getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN));
    expect(intlRes.edition).toBe('intl');
    expect(intlRes.sourceId).toBe(WORKBUDDY_SOURCE_INTL);
    expect(intlRes.profileDir).toBe(getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_INTL));

    expect(spawnImpl).toHaveBeenCalledTimes(2);
    const cnEnv = (spawnImpl.mock.calls[0] as unknown as [string, string[], cp.SpawnOptions])[2].env!;
    const intlEnv = (spawnImpl.mock.calls[1] as unknown as [string, string[], cp.SpawnOptions])[2].env!;
    expect(cnEnv.USERPROFILE).toBe(getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN));
    expect(intlEnv.USERPROFILE).toBe(getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_INTL));
    expect(cnEnv.USERPROFILE).not.toBe(intlEnv.USERPROFILE);
    expect(cnEnv.APPDATA).not.toBe(intlEnv.APPDATA);
    expect(cnEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(cnEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
    expect(intlEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(baseEnv).toEqual({
      PATH: 'C:\\fake',
      USERPROFILE: 'C:\\legacy-home',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'keep',
    });
    // Both children stayed alive concurrently.
    expect(killTree).not.toHaveBeenCalled();

    // Cancel only CN -> INTL remains running.
    cancelActiveWorkbuddySilentLogin('workbuddy-cn');
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(7101);

    // No selector cancels the remaining INTL child.
    cancelActiveWorkbuddySilentLogin();
    expect(killTree).toHaveBeenCalledTimes(2);
    expect(killTree).toHaveBeenCalledWith(7102);
  });

  it('single-flights logins per source without spawning or canceling the other source', () => {
    const hubDir = makeTempDir('agy-wb-mp-login-dup-');
    const cn1 = makeFakeChild(7201);
    const intl1 = makeFakeChild(7202);
    const cn2 = makeFakeChild(7203);
    const spawnImpl = vi
      .fn()
      .mockReturnValueOnce(cn1 as unknown as cp.ChildProcess)
      .mockReturnValueOnce(intl1 as unknown as cp.ChildProcess)
      .mockReturnValueOnce(cn2 as unknown as cp.ChildProcess);
    const killTree = vi.fn(async () => undefined);
    const common = {
      binary: LOGIN_BINARY,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      killProcessTreeImpl: killTree as never,
      timeoutMs: 0,
      hubDir,
    };

    const cnFirst = launchWorkbuddySilentLogin('cn', { ...common, sourceId: WORKBUDDY_SOURCE_CN });
    const intlFirst = launchWorkbuddySilentLogin('intl', { ...common, sourceId: WORKBUDDY_SOURCE_INTL });
    const cnDuplicate = launchWorkbuddySilentLogin('cn', { ...common, sourceId: WORKBUDDY_SOURCE_CN });

    // The duplicate CN login is deduped against the in-flight CN slot: it does
    // not spawn a third child and does not cancel either live child.
    expect(cnFirst.deduped).not.toBe(true);
    expect(intlFirst.deduped).not.toBe(true);
    expect(cnDuplicate.deduped).toBe(true);
    expect(cnDuplicate.message).toBe('WorkBuddy 登录正在进行中');
    expect(spawnImpl).toHaveBeenCalledTimes(2);
    expect(killTree).not.toHaveBeenCalled();

    // Cancel only CN -> INTL remains running.
    cancelActiveWorkbuddySilentLogin(WORKBUDDY_SOURCE_CN);
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(7201);

    // No selector cancels the remaining INTL child (the deduped CN child never spawned).
    cancelActiveWorkbuddySilentLogin();
    expect(killTree).toHaveBeenCalledTimes(2);
    expect(killTree).toHaveBeenCalledWith(7202);
    expect(killTree).not.toHaveBeenCalledWith(7203);
  });

  it('verifies completion from profile-local storage and reports sourceId/profileDir', () => {
    const hubDir = makeTempDir('agy-wb-mp-login-done-');
    const child = makeFakeChild(7301);
    const spawnImpl = vi.fn().mockReturnValueOnce(child as unknown as cp.ChildProcess);
    const killTree = vi.fn(async () => undefined);
    const onComplete = vi.fn();
    const onStatus = vi.fn();

    const res = launchWorkbuddySilentLogin('cn', {
      sourceId: WORKBUDDY_SOURCE_CN,
      hubDir,
      binary: LOGIN_BINARY,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      killProcessTreeImpl: killTree as never,
      onComplete,
      onStatus,
      timeoutMs: 0,
    });
    expect(res.sourceId).toBe(WORKBUDDY_SOURCE_CN);
    const profileDir = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN);
    expect(res.profileDir).toBe(profileDir);

    // Profile-local main auth .info written during login (unexpired) -> verified from profile storage.
    writeFile(
      getWorkbuddyProfileAuthPath(profileDir),
      JSON.stringify({
        accessToken: 'cn-test-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
      }),
    );
    child.emit('close', 0);

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        exitCode: 0,
        edition: 'cn',
        loggedIn: true,
        sourceId: WORKBUDDY_SOURCE_CN,
        profileDir,
        storageUpdated: true,
      }),
    );
    expect(hasWorkbuddyLocalAuth({ hubDir, sourceId: WORKBUDDY_SOURCE_CN })).toBe(true);
    expect(hasWorkbuddyLocalAuth({ hubDir, sourceId: WORKBUDDY_SOURCE_INTL })).toBe(false);
  });
});

describe('workbuddyFreeQuota — timezone-aware reset/rollover', () => {
  const twelveZ = Date.parse('2026-12-14T12:00:00Z'); // 20:00 Asia/Shanghai
  const shanghaiMidnightUtc = '2026-12-14T16:00:00.000Z';
  const nextUtcMidnight = '2026-12-15T00:00:00.000Z';

  it('computes resetAt in Shanghai vs UTC and parses naive error-text resets per timezone', () => {
    expect(nextShanghaiMidnightIso(twelveZ)).toBe(shanghaiMidnightUtc);
    expect(nextShanghaiMidnightIso(twelveZ, 'Asia/Shanghai')).toBe(shanghaiMidnightUtc);
    expect(nextShanghaiMidnightIso(twelveZ, 'UTC')).toBe(nextUtcMidnight);

    const text = 'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00';
    const cn = extractServerFreeQuotaFromText(text, { nowMs: twelveZ, resetTimezone: 'Asia/Shanghai' });
    expect(cn?.resetAt).toBe(shanghaiMidnightUtc);
    expect(cn?.hardLimit).toBe(true);
    const utc = extractServerFreeQuotaFromText(text, { nowMs: twelveZ, resetTimezone: 'UTC' });
    expect(utc?.resetAt).toBe(nextUtcMidnight);
    expect(utc?.hardLimit).toBe(true);

    const accUtc = createStreamJsonAccumulator({ resetTimezone: 'UTC' });
    accUtc.push({
      type: 'result',
      model: 'Hy4 flash',
      free_quota_remaining: 20000,
      free_quota_limit: 100000,
      free_quota_reset_at: '2026-12-15T00:00:00',
    });
    expect(accUtc.getServerFreeQuota()?.resetAt).toBe(nextUtcMidnight);
    const accCn = createStreamJsonAccumulator({ resetTimezone: 'Asia/Shanghai' });
    accCn.push({
      type: 'result',
      model: 'Hy4 flash',
      free_quota_remaining: 20000,
      free_quota_limit: 100000,
      free_quota_reset_at: '2026-12-15T00:00:00',
    });
    expect(accCn.getServerFreeQuota()?.resetAt).toBe(shanghaiMidnightUtc);
  });

  it('rolls over daily exhaustion at source-local midnight (CN 16:00Z vs INTL 00:00Z)', () => {
    let cnClock = twelveZ;
    const cnEngine = new WorkbuddyFreeQuotaEngine({
      now: () => cnClock,
      sourceId: WORKBUDDY_SOURCE_CN,
    });
    expect(cnEngine.getResetTimezone()).toBe('Asia/Shanghai');
    const cnLimit = cnEngine.recordHardLimitError(
      'Hy4 flash',
      'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00',
      { nowMs: cnClock },
    );
    expect(cnLimit?.quota.dayKey).toBe('2026-12-14');
    expect(cnLimit?.quota.resetAt).toBe(shanghaiMidnightUtc);

    cnClock = Date.parse('2026-12-14T15:59:00Z');
    expect(cnEngine.isExhausted('Hy4 flash', cnClock)).toBe(true);
    cnClock = Date.parse('2026-12-14T16:00:00Z');
    expect(cnEngine.isExhausted('Hy4 flash', cnClock)).toBe(false);
    expect(cnEngine.get('Hy4 flash', cnClock)?.dayKey).toBe('2026-12-15');

    let intlClock = twelveZ;
    const intlEngine = new WorkbuddyFreeQuotaEngine({
      now: () => intlClock,
      sourceId: WORKBUDDY_SOURCE_INTL,
    });
    expect(intlEngine.getResetTimezone()).toBe('UTC');
    const intlLimit = intlEngine.recordHardLimitError(
      'Hy4 flash',
      'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00',
      { nowMs: intlClock },
    );
    expect(intlLimit?.quota.dayKey).toBe('2026-12-14');
    expect(intlLimit?.quota.resetAt).toBe(nextUtcMidnight);

    // Still exhausted after CN midnight (16:30Z), resets exactly at UTC midnight.
    intlClock = Date.parse('2026-12-14T16:30:00Z');
    expect(intlEngine.isExhausted('Hy4 flash', intlClock)).toBe(true);
    intlClock = Date.parse('2026-12-15T00:00:00Z');
    expect(intlEngine.isExhausted('Hy4 flash', intlClock)).toBe(false);
    expect(intlEngine.get('Hy4 flash', intlClock)?.dayKey).toBe('2026-12-15');
  });

  it('supports resetDay/setResetTimezone/sanitize timezone parameters', () => {
    const engine = new WorkbuddyFreeQuotaEngine({ now: () => twelveZ });
    expect(engine.getResetTimezone()).toBe('Asia/Shanghai');
    expect(engine.setResetTimezone('Asia/Tokyo', twelveZ)).toBe('Asia/Tokyo');
    engine.recordRun(
      'm1',
      { creditsUsed: 0, requests: 1, inputTokens: 100, outputTokens: 20, isFreeModel: true },
      twelveZ,
    );
    const tokyoQuota = engine.get('m1', twelveZ)!;
    expect(tokyoQuota.dayKey).toBe('2026-12-14');
    expect(tokyoQuota.resetAt).toBe('2026-12-14T15:00:00.000Z');
    // Invalid tz falls back to source/legacy default (Asia/Shanghai).
    expect(engine.setResetTimezone('Not/A_Zone', twelveZ)).toBe('Asia/Shanghai');

    const resetUtc = engine.resetDay('m1', twelveZ, 'UTC');
    expect(resetUtc.m1.dayKey).toBe('2026-12-14');
    expect(resetUtc.m1.resetAt).toBe(nextUtcMidnight);
    expect(resetUtc.m1.exhaustedToday).toBe(false);

    const raw = { m2: { modelId: 'm2', exhaustedToday: true } };
    const cnSan = sanitizeFreeQuotasMap(raw, twelveZ, 'Asia/Shanghai');
    expect(cnSan.m2.resetAt).toBe(shanghaiMidnightUtc);
    const utcSan = sanitizeFreeQuotasMap(raw, twelveZ, 'UTC');
    expect(utcSan.m2.resetAt).toBe(nextUtcMidnight);
  });
});

describe('OAuthCreditsQuota — per-source files, state & free-quota isolation', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');

  it('isolates CN/INTL credits, packages, cooldowns, health and free quotas in separate files', () => {
    const hubDir = makeTempDir('agy-wb-mp-driver-');
    const cn = new OAuthCreditsQuota(hubDir, () => now, undefined, { sourceId: WORKBUDDY_SOURCE_CN });
    const intl = new OAuthCreditsQuota(hubDir, () => now, undefined, { sourceId: WORKBUDDY_SOURCE_INTL });

    expect(cn.sourceId).toBe(WORKBUDDY_SOURCE_CN);
    expect(intl.sourceId).toBe(WORKBUDDY_SOURCE_INTL);
    expect(cn.getResetTimezone()).toBe('Asia/Shanghai');
    expect(intl.getResetTimezone()).toBe('UTC');
    expect(cn.getCreditsDayTimezone()).toBe('Asia/Shanghai');
    expect(intl.getCreditsDayTimezone()).toBe('UTC');

    // Independent credits ledgers.
    cn.reconcileManual({ remainingCredits: 100 });
    intl.reconcileManual({ remainingCredits: 50 });
    expect(cn.getData().remainingCredits).toBe(100);
    expect(intl.getData().remainingCredits).toBe(50);
    cn.recordCliFrameCredits(10);
    expect(cn.getData().remainingCredits).toBe(90);
    expect(cn.getData().spentTodayCredits).toBe(10);
    expect(intl.getData().remainingCredits).toBe(50);
    expect(intl.getData().spentTodayCredits).toBe(0);

    // Independent packages/cooldowns/credential health.
    cn.setPackages([{ id: 'cn-pkg', remaining: 12 }]);
    intl.setPackages([{ id: 'intl-pkg', remaining: 34 }]);
    cn.setModelCooldown('Hy4 flash', 60_000, 'rate_limit');
    cn.pauseCredentialHealth('auth failed', 401);
    expect(cn.getQuadState(now).packages.map((p) => p.id)).toEqual(['cn-pkg']);
    expect(intl.getQuadState(now).packages.map((p) => p.id)).toEqual(['intl-pkg']);
    expect(cn.isModelCoolingDown('Hy4 flash', now)).toBe(true);
    expect(intl.isModelCoolingDown('Hy4 flash', now)).toBe(false);
    expect(cn.getQuadState(now).credentialHealth.status).toBe('paused');
    expect(intl.getQuadState(now).credentialHealth.status).toBe('unknown');

    // Independent free-quota trackers with timezone-aware resetAt.
    cn.recordFreeQuotaHardLimit(
      'Hy4 flash',
      'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00',
      { nowMs: now },
    );
    intl.recordFreeQuotaHardLimit(
      'Deepseek-V4.1-Flash',
      'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00',
      { nowMs: now },
    );
    expect(cn.isFreeQuotaExhausted('Hy4 flash', now)).toBe(true);
    expect(intl.isFreeQuotaExhausted('Hy4 flash', now)).toBe(false);
    expect(intl.isFreeQuotaExhausted('Deepseek-V4.1-Flash', now)).toBe(true);
    expect(cn.getFreeQuotaForModel('Hy4 flash', now)?.resetAt).toBe('2026-12-14T16:00:00.000Z');
    expect(intl.getFreeQuotaForModel('Deepseek-V4.1-Flash', now)?.resetAt).toBe('2026-12-15T00:00:00.000Z');

    const cnReset = cn.resetFreeQuotaDay('Hy4 flash', now);
    expect(cnReset['Hy4 flash'].dayKey).toBe('2026-12-14');
    expect(cnReset['Hy4 flash'].resetAt).toBe('2026-12-14T16:00:00.000Z');
    expect(cnReset['Hy4 flash'].exhaustedToday).toBe(false);
    const intlReset = intl.resetFreeQuotaDay('Deepseek-V4.1-Flash', now);
    expect(intlReset['Deepseek-V4.1-Flash'].dayKey).toBe('2026-12-14');
    expect(intlReset['Deepseek-V4.1-Flash'].resetAt).toBe('2026-12-15T00:00:00.000Z');
    expect(intlReset['Deepseek-V4.1-Flash'].exhaustedToday).toBe(false);

    // Files are separate and contain each source's own data.
    const cnCredits = JSON.parse(
      fs.readFileSync(path.join(hubDir, 'workbuddy-cn-credits.json'), 'utf8'),
    ) as { remainingCredits: number; spentTodayCredits: number };
    const intlCredits = JSON.parse(
      fs.readFileSync(path.join(hubDir, 'workbuddy-intl-credits.json'), 'utf8'),
    ) as { remainingCredits: number; spentTodayCredits: number };
    expect(cnCredits.remainingCredits).toBe(90);
    expect(cnCredits.spentTodayCredits).toBe(10);
    expect(intlCredits.remainingCredits).toBe(50);
    expect(intlCredits.spentTodayCredits).toBe(0);

    const cnState = JSON.parse(
      fs.readFileSync(path.join(hubDir, 'workbuddy-cn-state.json'), 'utf8'),
    ) as {
      packages: Array<{ id: string }>;
      credentialHealth: { status: string };
      modelCooldowns: Record<string, unknown>;
      freeQuotas: Record<string, { resetAt?: string; exhaustedToday?: boolean }>;
    };
    const intlState = JSON.parse(
      fs.readFileSync(path.join(hubDir, 'workbuddy-intl-state.json'), 'utf8'),
    ) as {
      packages: Array<{ id: string }>;
      credentialHealth: { status: string };
      modelCooldowns: Record<string, unknown>;
      freeQuotas: Record<string, { resetAt?: string; exhaustedToday?: boolean }>;
    };
    expect(cnState.packages.map((p) => p.id)).toEqual(['cn-pkg']);
    expect(intlState.packages.map((p) => p.id)).toEqual(['intl-pkg']);
    expect(cnState.credentialHealth.status).toBe('paused');
    expect(intlState.credentialHealth.status).toBe('unknown');
    expect(cnState.modelCooldowns['Hy4 flash']).toBeDefined();
    expect(intlState.modelCooldowns['Hy4 flash']).toBeUndefined();
    expect(cnState.freeQuotas['Hy4 flash']?.resetAt).toBe('2026-12-14T16:00:00.000Z');
    expect(intlState.freeQuotas['Deepseek-V4.1-Flash']?.resetAt).toBe('2026-12-15T00:00:00.000Z');
  });

  it('copies legacy workbuddy-*.json into CN files only when absent and keeps legacy files intact', () => {
    const hubDir = makeTempDir('agy-wb-mp-legacy-');
    const legacyCreditsPath = path.join(hubDir, 'workbuddy-credits.json');
    const legacyStatePath = path.join(hubDir, 'workbuddy-state.json');
    const legacyCredits = JSON.stringify({
      version: 1,
      source: 'manual_reconcile',
      remainingCredits: 77,
      spentTodayCredits: 1,
      spentMonthCredits: 2,
      dayKey: '2026-12-14',
      monthKey: '2026-12',
      expiringSoon: [],
    });
    writeFile(legacyCreditsPath, legacyCredits);
    writeFile(legacyStatePath, '{"legacy":"state"}');

    const cn = new OAuthCreditsQuota(hubDir, () => now, undefined, { sourceId: WORKBUDDY_SOURCE_CN });
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-cn-credits.json'))).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-cn-state.json'))).toBe(true);
    expect(fs.readFileSync(legacyCreditsPath, 'utf8')).toBe(legacyCredits);
    expect(fs.existsSync(legacyStatePath)).toBe(true);
    expect(cn.getData().remainingCredits).toBe(77);

    // Existing CN file wins over legacy copy.
    const cnCreditsPath = path.join(hubDir, 'workbuddy-cn-credits.json');
    writeFile(
      cnCreditsPath,
      JSON.stringify({
        version: 1,
        source: 'manual_reconcile',
        remainingCredits: 5,
        spentTodayCredits: 0,
        spentMonthCredits: 0,
        dayKey: '2026-12-14',
        monthKey: '2026-12',
        expiringSoon: [],
      }),
    );
    const cnExisting = new OAuthCreditsQuota(hubDir, () => now, undefined, { sourceId: WORKBUDDY_SOURCE_CN });
    expect(cnExisting.getData().remainingCredits).toBe(5);
    expect(fs.readFileSync(legacyCreditsPath, 'utf8')).toBe(legacyCredits);

    // Legacy no-source constructor still uses legacy filenames only.
    const hubLegacy = makeTempDir('agy-wb-mp-legacy-direct-');
    const legacy = new OAuthCreditsQuota(hubLegacy, () => now);
    legacy.reconcileManual({ remainingCredits: 12 });
    expect(fs.existsSync(path.join(hubLegacy, 'workbuddy-credits.json'))).toBe(true);
    expect(fs.existsSync(path.join(hubLegacy, 'workbuddy-cn-credits.json'))).toBe(false);
    expect(legacy.getCreditsDayTimezone()).toBe('UTC');
  });

  it('setResetTimezone updates reset/credits day timezone with source fallback', () => {
    const hubDir = makeTempDir('agy-wb-mp-tz-set-');
    const cn = new OAuthCreditsQuota(hubDir, () => now, undefined, { sourceId: WORKBUDDY_SOURCE_CN });
    const intl = new OAuthCreditsQuota(hubDir, () => now, undefined, { sourceId: WORKBUDDY_SOURCE_INTL });

    expect(cn.setResetTimezone('America/New_York', now)).toBe('America/New_York');
    expect(cn.getCreditsDayTimezone()).toBe('America/New_York');
    expect(intl.setResetTimezone('Asia/Tokyo', now)).toBe('Asia/Tokyo');
    expect(intl.setResetTimezone('Invalid/Zone', now)).toBe('UTC');
    expect(cn.setResetTimezone('Invalid/Zone', now)).toBe('Asia/Shanghai');
    expect(intl.getResetTimezone()).toBe('UTC');
  });
});

describe('WorkbuddyModelsManager — per-source files & snapshot-copy sync', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');

  it('syncs models/free-quota from copied snapshots only, isolated per source', async () => {
    const hubDir = makeTempDir('agy-wb-mp-models-');
    const cnProfile = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_CN);
    const intlProfile = getWorkbuddyProfileDir(hubDir, WORKBUDDY_SOURCE_INTL);

    const cnModelsJson = JSON.stringify({
      models: [{ id: 'cn-only-model', label: 'CN Only', multiplier: 0, badge: 'free_now' }],
    });
    const intlModelsJson = JSON.stringify({
      models: [{ id: 'intl-only-model', label: 'INTL Only', multiplier: 2 }],
    });
    const cnModelsPath = path.join(cnProfile, '.codebuddy', 'models.json');
    const intlModelsPath = path.join(intlProfile, '.codebuddy', 'models.json');
    writeFile(cnModelsPath, cnModelsJson);
    writeFile(intlModelsPath, intlModelsJson);
    writeFile(
      path.join(cnProfile, 'AppData', 'Roaming', 'WorkBuddy AI', 'free-quota.json'),
      JSON.stringify({ freeQuota: { remainingPercent: 61 } }),
    );
    writeFile(
      path.join(intlProfile, 'AppData', 'Roaming', 'WorkBuddy AI', 'free-quota.json'),
      JSON.stringify({ freeQuota: { remainingPercent: 22 } }),
    );

    const cnMgr = new WorkbuddyModelsManager(hubDir, () => now, undefined, {
      sourceId: WORKBUDDY_SOURCE_CN,
    });
    const intlMgr = new WorkbuddyModelsManager(hubDir, () => now, undefined, {
      sourceId: WORKBUDDY_SOURCE_INTL,
    });

    expect(cnMgr.getSourceId()).toBe(WORKBUDDY_SOURCE_CN);
    expect(intlMgr.getSourceId()).toBe(WORKBUDDY_SOURCE_INTL);
    expect(cnMgr.getResetTimezone()).toBe('Asia/Shanghai');
    expect(intlMgr.getResetTimezone()).toBe('UTC');

    // Snapshot copies exist; profile files remain untouched.
    const cnSnapshot = path.join(hubDir, 'profiles', '_snapshots', WORKBUDDY_SOURCE_CN);
    const intlSnapshot = path.join(hubDir, 'profiles', '_snapshots', WORKBUDDY_SOURCE_INTL);
    expect(fs.existsSync(path.join(cnSnapshot, '.codebuddy', 'models.json'))).toBe(true);
    expect(fs.existsSync(path.join(intlSnapshot, '.codebuddy', 'models.json'))).toBe(true);
    expect(fs.readFileSync(cnModelsPath, 'utf8')).toBe(cnModelsJson);
    expect(fs.readFileSync(intlModelsPath, 'utf8')).toBe(intlModelsJson);
    expect(cnMgr.getFreeQuota().remainingPercent).toBe(61);
    expect(intlMgr.getFreeQuota().remainingPercent).toBe(22);

    const cnRefreshed = await cnMgr.refresh();
    expect(cnRefreshed.syncSource).toBe('local_cache');
    expect(cnRefreshed.models.map((m) => m.id)).toContain('cn-only-model');
    expect(cnRefreshed.models.map((m) => m.id)).not.toContain('intl-only-model');

    const intlRefreshed = await intlMgr.refresh();
    expect(intlRefreshed.models.map((m) => m.id)).toContain('intl-only-model');
    expect(intlRefreshed.models.map((m) => m.id)).not.toContain('cn-only-model');

    // Per-source model store files and overrides are isolated.
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-cn-models.json'))).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-intl-models.json'))).toBe(true);
    cnMgr.setOverride('cn-only-model', { multiplier: 0.5 });
    expect(
      cnMgr.getSnapshot(now).models.find((m) => m.id === 'cn-only-model')?.multiplier,
    ).toBe(0.5);
    const cnStore = JSON.parse(
      fs.readFileSync(path.join(hubDir, 'workbuddy-cn-models.json'), 'utf8'),
    ) as { overrides: Record<string, { multiplier?: number }> };
    const intlStore = JSON.parse(
      fs.readFileSync(path.join(hubDir, 'workbuddy-intl-models.json'), 'utf8'),
    ) as { overrides: Record<string, { multiplier?: number }> };
    expect(cnStore.overrides['cn-only-model']?.multiplier).toBe(0.5);
    expect(intlStore.overrides['cn-only-model']).toBeUndefined();

    // resetTimezone getter/setter follows source default.
    expect(intlMgr.setResetTimezone('Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(intlMgr.setResetTimezone('Invalid/Zone')).toBe('UTC');
    expect(cnMgr.setResetTimezone('Invalid/Zone')).toBe('Asia/Shanghai');
  });

  it('copies legacy workbuddy-models.json to CN when absent and leaves legacy file intact', () => {
    const hubDir = makeTempDir('agy-wb-mp-models-legacy-');
    const legacyModelsPath = path.join(hubDir, 'workbuddy-models.json');
    const legacyStore = JSON.stringify({
      version: 2,
      selectedModelId: 'legacy-pick',
      syncSource: 'preset',
      baseModels: [{ id: 'legacy-pick', label: 'Legacy Pick', multiplier: 1 }],
      overrides: {},
    });
    writeFile(legacyModelsPath, legacyStore);

    const cnMgr = new WorkbuddyModelsManager(hubDir, () => now, undefined, {
      sourceId: WORKBUDDY_SOURCE_CN,
    });
    const cnModelsPath = path.join(hubDir, 'workbuddy-cn-models.json');
    expect(fs.existsSync(cnModelsPath)).toBe(true);
    expect(fs.existsSync(legacyModelsPath)).toBe(true);
    expect(fs.readFileSync(legacyModelsPath, 'utf8')).toBe(legacyStore);
    expect(cnMgr.getSnapshot(now).selectedModelId).toBe('legacy-pick');

    const intlMgr = new WorkbuddyModelsManager(hubDir, () => now, undefined, {
      sourceId: WORKBUDDY_SOURCE_INTL,
    });
    expect(intlMgr.getSnapshot(now).selectedModelId).not.toBe('legacy-pick');
  });
});

describe('QuotaManager — per-source routing & legacy back-compat', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');

  it('exposes per-source drivers and routes credits/state/snapshots by sourceId', () => {
    const dataDir = makeTempDir('agy-wb-mp-qm-');
    const hubDir = path.join(dataDir, 'hub');
    const store = new HubStateStore({
      dataDir,
      watch: false,
      cliReady: true,
      env: {} as NodeJS.ProcessEnv,
    });
    const quota = new QuotaManager({ store, hubDir, now: () => now });

    expect(quota.oauthCredits).toBe(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_CN]);
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_INTL]).toBeDefined();
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_INTL]).not.toBe(quota.oauthCredits);
    expect(quota.resolveWorkbuddySourceId('workbuddy')).toBe(WORKBUDDY_SOURCE_CN);
    expect(quota.resolveWorkbuddySourceId('workbuddy_cli')).toBe(WORKBUDDY_SOURCE_CN);
    expect(quota.resolveWorkbuddySourceId('wb-intl')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(quota.resolveWorkbuddySourceId({ providerId: 'intl' })).toBe(WORKBUDDY_SOURCE_INTL);
    expect(quota.resolveWorkbuddySourceId('unknown-source')).toBe(WORKBUDDY_SOURCE_CN);
    expect(quota.getOAuthCredits()).toBe(quota.oauthCredits);
    expect(quota.getOAuthCredits('intl')).toBe(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_INTL]);

    // Explicit CN reconcile writes CN source + CN quota snapshot.
    const cnRec = quota.reconcileWorkbuddyCredits({ remainingCredits: 80 }, WORKBUDDY_SOURCE_CN);
    expect(cnRec.snapshot.providerId).toBe(WORKBUDDY_SOURCE_CN);
    expect(cnRec.snapshot.balance).toBe(80);
    expect(store.getState().quotas[WORKBUDDY_SOURCE_CN]?.balance).toBe(80);
    expect(store.getState().workbuddySources?.[WORKBUDDY_SOURCE_CN].officialCredits).toBe(80);
    expect(store.getState().workbuddy.officialCredits).toBe(80);
    expect(store.getState().workbuddySources?.[WORKBUDDY_SOURCE_INTL].officialCredits).toBeNull();

    // Explicit INTL reconcile (via options selector) updates only INTL.
    const intlRec = quota.reconcileWorkbuddyCredits(
      { remainingCredits: 25 },
      { sourceId: WORKBUDDY_SOURCE_INTL },
    );
    expect(intlRec.snapshot.providerId).toBe(WORKBUDDY_SOURCE_INTL);
    expect(intlRec.snapshot.balance).toBe(25);
    expect(store.getState().quotas[WORKBUDDY_SOURCE_INTL]?.balance).toBe(25);
    expect(store.getState().workbuddySources?.[WORKBUDDY_SOURCE_INTL].officialCredits).toBe(25);
    expect(quota.getOAuthCredits(WORKBUDDY_SOURCE_CN).getData().remainingCredits).toBe(80);
    expect(quota.getOAuthCredits(WORKBUDDY_SOURCE_INTL).getData().remainingCredits).toBe(25);

    // INTL credits deduction isolated from CN.
    const intlAfter = quota.recordWorkbuddyCredits(5, undefined, 'workbuddy-intl');
    expect(intlAfter.providerId).toBe(WORKBUDDY_SOURCE_INTL);
    expect(intlAfter.balance).toBe(20);
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_INTL].getData().remainingCredits).toBe(20);
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_INTL].getData().spentTodayCredits).toBe(5);
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_CN].getData().remainingCredits).toBe(80);
    expect(store.getState().workbuddySources?.[WORKBUDDY_SOURCE_INTL].activeTaskSpentCredits).toBe(5);
    expect(store.getState().workbuddySources?.[WORKBUDDY_SOURCE_CN].activeTaskSpentCredits).toBe(0);

    // meta.sourceId routes to CN without touching INTL.
    const cnAfter = quota.recordWorkbuddyCredits(3, {
      sourceId: WORKBUDDY_SOURCE_CN,
    } as unknown as RecordCliFrameCreditsMeta);
    expect(cnAfter.providerId).toBe(WORKBUDDY_SOURCE_CN);
    expect(cnAfter.balance).toBe(77);
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_CN].getData().remainingCredits).toBe(77);
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_INTL].getData().remainingCredits).toBe(20);

    // Snapshot helpers route by selector / provider id.
    const sourceSnap = quota.workbuddySourceSnapshot('wb-intl');
    expect(sourceSnap.providerId).toBe(WORKBUDDY_SOURCE_INTL);
    expect(sourceSnap.balance).toBe(20);
    const intlProvider = store
      .getConfigs()
      .providers.providers.find((p) => p.id === WORKBUDDY_SOURCE_INTL);
    expect(intlProvider).toBeDefined();
    expect(quota.workbuddySnapshot(intlProvider!).providerId).toBe(WORKBUDDY_SOURCE_INTL);

    // Per-source state files were written independently.
    quota.getOAuthCredits(WORKBUDDY_SOURCE_CN).setPackages([{ id: 'cn-pkg', remaining: 1 }]);
    quota.getOAuthCredits(WORKBUDDY_SOURCE_INTL).setPackages([{ id: 'intl-pkg', remaining: 2 }]);
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-cn-credits.json'))).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-intl-credits.json'))).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-cn-state.json'))).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-intl-state.json'))).toBe(true);

    // Legacy source-less calls still map to CN driver and legacy `workbuddy` quota entry.
    const legacyRec = quota.reconcileWorkbuddyCredits({ remainingCredits: 66 });
    expect(legacyRec.snapshot.providerId).toBe('workbuddy');
    expect(legacyRec.snapshot.balance).toBe(66);
    expect(store.getState().quotas.workbuddy?.balance).toBe(66);
    expect(store.getState().quotas.workbuddy?.currency).toBe('credits');
    expect(store.getState().workbuddy.officialCredits).toBe(66);
    expect(quota.oauthCredits.getData().remainingCredits).toBe(66);
    expect(quota.oauthCreditsBySource[WORKBUDDY_SOURCE_INTL].getData().remainingCredits).toBe(20);
  });
});
