import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HubStateStore } from '../hub/stateStore';
import {
  WorkbuddyAuthService,
  cancelActiveWorkbuddyAuthLogin,
  cleanupLoginStagingDir,
  cleanupStaleLoginStagingDirs,
  getLoginStagingRoot,
  probeWorkbuddyAcp,
  type WorkbuddyProbeResult,
} from '../hub/workbuddyAuthService';
import {
  getWorkbuddyProfileAuthDir,
  getWorkbuddyProfileAuthPath,
  getWorkbuddyProfileDir,
} from '../hub/workbuddyProfiles';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

afterEach(() => {
  try {
    cancelActiveWorkbuddyAuthLogin();
  } catch {
    /* ignore */
  }
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeTempDir(prefix = 'agy-p1-auth-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(prefix = 'agy-p1-auth-') {
  const dataDir = makeTempDir(prefix);
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const store = new HubStateStore({
    dataDir,
    watch: false,
    cliReady: true,
    env: {} as NodeJS.ProcessEnv,
  });
  const profileDir = getWorkbuddyProfileDir(hubDir, 'workbuddy-cn');
  return { dataDir, hubDir, store, profileDir };
}

function authOf(store: HubStateStore, sourceId = 'workbuddy-cn'): any {
  const state = store.getState() as any;
  return (
    state.workbuddySources?.[sourceId]?.auth ??
    (sourceId === 'workbuddy-cn' ? state.workbuddy?.auth : undefined)
  );
}

function writeMainAuth(profileDir: string, payload: unknown): void {
  const file = getWorkbuddyProfileAuthPath(profileDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
}

function writeValidMainAuth(profileDir: string): void {
  writeMainAuth(profileDir, {
    accessToken: 'tok-live',
    refreshToken: 'ref-live',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

function writeProbeJsonl(profileDir: string, sessionId: string): void {
  const dir = path.join(profileDir, '.codebuddy', 'projects', 'encoded-cwd');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), '{"type":"session-meta"}\n', 'utf8');
}

function successProbeResult(overrides: Partial<WorkbuddyProbeResult> = {}): WorkbuddyProbeResult {
  return {
    ok: true,
    outcome: 'connected_verified',
    timedOut: false,
    sessionId: 'probe-sess-1',
    models: {
      currentModelId: 'hy4std',
      availableModels: [{ modelId: 'hy4std', name: 'Hy4 Std', credits: 'x0.34 credits' }],
    },
    durationMs: 5,
    ...overrides,
  };
}

type FakeSpawnMode = 'success' | 'timeout' | 'auth_error' | 'restricted' | 'logout';
interface FakeSpawnOptions {
  sessionId?: string;
  currentModelId?: string;
  models?: Array<Record<string, unknown>>;
}

function makeFakeSpawn(mode: FakeSpawnMode, opts: FakeSpawnOptions = {}) {
  const writes: any[] = [];
  const spawnOpts: Array<{ command: string; args: string[]; options: any }> = [];
  const children: any[] = [];
  const killTreeImpl = vi.fn();
  const spawnImpl = vi.fn((command: string, args: string[], options: any) => {
    spawnOpts.push({ command, args, options });
    const child = new EventEmitter() as any;
    child.pid = 1234;
    child.kill = vi.fn(() => true);
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = {
      on: vi.fn(),
      write: vi.fn((chunk: string) => {
        const msg = JSON.parse(String(chunk).trim());
        writes.push(msg);
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            if (mode === 'timeout') return;
            child.stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: 1, authMethods: [] },
              }) + '\n',
            );
          } else if (msg.method === 'session/new') {
            if (mode === 'auth_error') {
              child.stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: 401, message: 'Authentication required. Please use /login' },
                }) + '\n',
              );
            } else if (mode === 'restricted') {
              child.stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: 11140, message: '11140 account restricted' },
                }) + '\n',
              );
            } else {
              child.stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    sessionId: opts.sessionId ?? 'probe-sess-1',
                    models: {
                      currentModelId: opts.currentModelId ?? 'hy4std',
                      availableModels: opts.models ?? [
                        {
                          modelId: 'hy4std',
                          name: 'Hy4 Std',
                          description: 'CN default',
                          _meta: { credits: 'x0.34 credits', supportsImages: true },
                        },
                      ],
                    },
                  },
                }) + '\n',
              );
            }
          } else if (msg.method === 'logout') {
            child.stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { success: true },
              }) + '\n',
            );
          }
        });
        return true;
      }),
    };
    children.push(child);
    return child;
  });
  return { spawnImpl, spawnOpts, writes, children, killTreeImpl };
}

function snapshotDir(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const r = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) walk(full, r);
      else if (entry.isFile()) out[r] = fs.readFileSync(full).toString('base64');
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out;
}

describe('workbuddyAuthService P1', () => {
  it('probeWorkbuddyAcp parses models, uses isolated env/cwd, kills tree, and deletes probe JSONL', async () => {
    const profileDir = makeTempDir();
    writeProbeJsonl(profileDir, 'probe-sess-ok');
    const fake = makeFakeSpawn('success', {
      sessionId: 'probe-sess-ok',
      currentModelId: 'hy4std',
      models: [
        {
          modelId: 'hy4std',
          name: 'Hy4 Std',
          description: 'CN default',
          _meta: { credits: 'x0.34 credits', supportsImages: true },
        },
      ],
    });
    const res = await probeWorkbuddyAcp({
      profileDir,
      edition: 'cn',
      binary: { available: true, command: 'codebuddy', entryJs: 'C:/fake/cli.js' } as any,
      spawnImpl: fake.spawnImpl as any,
      killTreeImpl: fake.killTreeImpl as any,
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(true);
    expect(res.outcome).toBe('connected_verified');
    expect(res.timedOut).toBe(false);
    expect(res.sessionId).toBe('probe-sess-ok');
    expect(res.models?.currentModelId).toBe('hy4std');
    expect(res.models?.availableModels[0]).toMatchObject({
      modelId: 'hy4std',
      name: 'Hy4 Std',
      description: 'CN default',
      credits: 'x0.34 credits',
    });
    expect(res.models?.availableModels[0].meta?.credits).toBe('x0.34 credits');
    expect(fake.writes.map((w) => w.method)).toEqual(['initialize', 'session/new']);
    expect(fake.writes[0].params).toMatchObject({ protocolVersion: 1, clientCapabilities: {} });
    expect(fake.writes[1].params.cwd).toBe(path.join(profileDir, '.probe-cwd'));
    expect(fake.writes[1].params.mcpServers).toEqual([]);
    expect(fake.spawnOpts[0].options.cwd).toBe(path.join(profileDir, '.probe-cwd'));
    expect(fake.spawnOpts[0].options.env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(fake.spawnOpts[0].options.env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
    expect(
      fs.existsSync(
        path.join(profileDir, '.codebuddy', 'projects', 'encoded-cwd', 'probe-sess-ok.jsonl'),
      ),
    ).toBe(false);
    expect(
      fake.killTreeImpl.mock.calls.length > 0 || fake.children[0].kill.mock.calls.length > 0,
    ).toBe(true);
  });

  it('probeWorkbuddyAcp INTL removes both inherited internet env vars', async () => {
    const profileDir = makeTempDir();
    const fake = makeFakeSpawn('success', { sessionId: 'probe-intl' });
    const res = await probeWorkbuddyAcp({
      profileDir,
      edition: 'intl',
      binary: { available: true, command: 'node', entryJs: 'C:/fake/cli.js' } as any,
      spawnImpl: fake.spawnImpl as any,
      killTreeImpl: fake.killTreeImpl as any,
      timeoutMs: 1000,
      env: {
        ...process.env,
        CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
        CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
      },
    });
    expect(res.ok).toBe(true);
    const env = fake.spawnOpts[0].options.env;
    expect(env.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
  });

  it('probeWorkbuddyAcp times out, kills child, and reports timeout', async () => {
    const profileDir = makeTempDir();
    const fake = makeFakeSpawn('timeout');
    const res = await probeWorkbuddyAcp({
      profileDir,
      edition: 'cn',
      binary: { available: true, command: 'codebuddy', entryJs: 'C:/fake/cli.js' } as any,
      spawnImpl: fake.spawnImpl as any,
      killTreeImpl: fake.killTreeImpl as any,
      timeoutMs: 15,
    });
    expect(res.ok).toBe(false);
    expect(res.outcome).toBe('timeout');
    expect(res.timedOut).toBe(true);
    expect(
      fake.killTreeImpl.mock.calls.length > 0 || fake.children[0].kill.mock.calls.length > 0,
    ).toBe(true);
    expect(fake.writes.map((w) => w.method)).toEqual(['initialize']);
  });

  it('probeWorkbuddyAcp classifies auth_expired vs account_restricted (11140)', async () => {
    const profileDir = makeTempDir();
    const fakeAuth = makeFakeSpawn('auth_error');
    const resAuth = await probeWorkbuddyAcp({
      profileDir,
      edition: 'cn',
      binary: { available: true, command: 'codebuddy', entryJs: 'C:/fake/cli.js' } as any,
      spawnImpl: fakeAuth.spawnImpl as any,
      killTreeImpl: fakeAuth.killTreeImpl as any,
      timeoutMs: 1000,
    });
    expect(resAuth.ok).toBe(false);
    expect(resAuth.outcome).toBe('auth_expired');
    expect(String(resAuth.error)).toContain('Authentication');

    const fakeRestricted = makeFakeSpawn('restricted');
    const resRestricted = await probeWorkbuddyAcp({
      profileDir,
      edition: 'cn',
      binary: { available: true, command: 'codebuddy', entryJs: 'C:/fake/cli.js' } as any,
      spawnImpl: fakeRestricted.spawnImpl as any,
      killTreeImpl: fakeRestricted.killTreeImpl as any,
      timeoutMs: 1000,
    });
    expect(resRestricted.ok).toBe(false);
    expect(resRestricted.outcome).toBe('account_restricted');
    expect(
      resRestricted.errorCode === 11140 || String(resRestricted.error).includes('11140'),
    ).toBe(true);
  });

  it('WorkbuddyAuthService.probe transitions auth state on verified / auth_expired / account_restricted / network_error', async () => {
    const env = makeEnv();
    const broadcasts = vi.fn();
    const probeImpl = vi.fn();
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      onBroadcast: broadcasts,
    });
    env.store.setWorkbuddyConfig(
      { auth: { state: 'unverified_local', verifiedAt: null } as any },
      'workbuddy-cn',
    );

    probeImpl.mockResolvedValueOnce(successProbeResult());
    const res = await service.probe('workbuddy-cn');
    expect(res.ok).toBe(true);
    const a1 = authOf(env.store);
    expect(a1?.state).toBe('connected_verified');
    expect(typeof a1?.verifiedAt).toBe('string');
    expect(a1?.lastAuthError).toBeUndefined();
    expect(a1?.lastProbeError).toBeUndefined();
    expect(broadcasts).toHaveBeenCalled();

    probeImpl.mockResolvedValueOnce({
      ok: false,
      outcome: 'auth_expired',
      timedOut: false,
      error: 'Authentication required. Please use /login',
      durationMs: 1,
    });
    await service.probe('workbuddy-cn');
    const a2 = authOf(env.store);
    expect(a2?.state).toBe('auth_expired');
    expect(a2?.verifiedAt).toBeNull();
    expect(String(a2?.lastAuthError)).toContain('Authentication');

    probeImpl.mockResolvedValueOnce({
      ok: false,
      outcome: 'account_restricted',
      timedOut: false,
      error: '11140 account restricted',
      errorCode: 11140,
      durationMs: 1,
    });
    await service.probe('workbuddy-cn');
    const a3 = authOf(env.store);
    expect(a3?.state).toBe('account_restricted');
    expect(a3?.lastErrorCode).toBe(11140);
    expect(String(a3?.lastAuthError)).toContain('11140');
    expect(a3?.state).not.toBe('auth_expired');

    probeImpl.mockResolvedValueOnce(successProbeResult());
    await service.probe('workbuddy-cn');
    const verified = authOf(env.store)?.verifiedAt;
    probeImpl.mockResolvedValueOnce({
      ok: false,
      outcome: 'network_error',
      timedOut: false,
      error: 'fetch failed',
      durationMs: 1,
    });
    await service.probe('workbuddy-cn');
    const a4 = authOf(env.store);
    expect(a4?.state).toBe('connected_verified');
    expect(a4?.verifiedAt).toBe(verified);
    expect(a4?.lastProbeError).toBe('fetch failed');
  });

  it('login() returns already_connected with zero authenticate calls when local auth is valid', async () => {
    const env = makeEnv();
    writeValidMainAuth(env.profileDir);
    const probeImpl = vi.fn(async () => successProbeResult());
    const launchSilentLogin = vi.fn();
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      launchSilentLogin: launchSilentLogin as any,
    });
    const res = await service.login('workbuddy-cn');
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('already_connected');
    expect(res.loggedIn).toBe(true);
    expect(res.alreadyLoggedIn).toBe(true);
    expect(res.models).toBeDefined();
    expect(launchSilentLogin).not.toHaveBeenCalled();
    expect(authOf(env.store)?.state).toBe('connected_verified');

    writeValidMainAuth(env.profileDir);
    probeImpl.mockResolvedValueOnce({
      ok: false,
      outcome: 'account_restricted',
      timedOut: false,
      error: '11140 restricted',
      errorCode: 11140,
      durationMs: 1,
    });
    launchSilentLogin.mockClear();
    const res2 = await service.login('workbuddy-cn');
    expect(res2.ok).toBe(false);
    expect(res2.error).toBe('account_restricted');
    expect(launchSilentLogin).not.toHaveBeenCalled();
    expect(authOf(env.store)?.state).toBe('account_restricted');
  });

  it('login staging failure leaves original profile byte-identical and removes staging', async () => {
    const env = makeEnv();
    writeValidMainAuth(env.profileDir);
    fs.writeFileSync(path.join(env.profileDir, 'marker.txt'), 'original-bytes', 'utf8');
    const oldLocal = path.join(env.profileDir, '.codebuddy', 'local_storage');
    fs.mkdirSync(oldLocal, { recursive: true });
    fs.writeFileSync(path.join(oldLocal, 'keep.json'), '{"keep":true}', 'utf8');
    const before = snapshotDir(env.profileDir);
    let capturedStaging = '';
    const launchSilentLogin = vi.fn((_edition: any, options: any) => {
      capturedStaging = String(options.profileDir);
      fs.mkdirSync(path.join(capturedStaging, '.codebuddy'), { recursive: true });
      fs.writeFileSync(path.join(capturedStaging, '.codebuddy', 'partial.tmp'), 'partial', 'utf8');
      queueMicrotask(() =>
        options.onComplete?.({
          exitCode: 1,
          edition: 'cn',
          loggedIn: false,
          sourceId: 'workbuddy-cn',
          profileDir: capturedStaging,
        }),
      );
      return {
        ok: true,
        mode: 'cli_silent',
        edition: 'cn',
        sourceId: 'workbuddy-cn',
        profileDir: capturedStaging,
        cancel: vi.fn(),
      };
    });
    const probeImpl = vi.fn(async () => successProbeResult());
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      launchSilentLogin: launchSilentLogin as any,
    });
    const res = await service.login('workbuddy-cn', { forceReauth: true });
    expect(res.ok).toBe(false);
    expect(res.mode).toBe('failed');
    expect(capturedStaging).toContain('.login-staging');
    expect(capturedStaging.startsWith(path.join(env.hubDir, 'profiles', '.login-staging'))).toBe(
      true,
    );
    expect(fs.existsSync(capturedStaging)).toBe(false);
    expect(probeImpl).not.toHaveBeenCalled();
    expect(snapshotDir(env.profileDir)).toEqual(before);
    expect(cancelActiveWorkbuddyAuthLogin()).toBe(false);
  });

  it('global single-flight lock dedupes concurrent login across CN and INTL', async () => {
    const env = makeEnv();
    let captured: any = null;
    let capturedStaging = '';
    const launchSilentLogin = vi.fn((_edition: any, options: any) => {
      captured = options;
      capturedStaging = String(options.profileDir);
      return {
        ok: true,
        mode: 'cli_silent',
        edition: 'cn',
        sourceId: 'workbuddy-cn',
        profileDir: capturedStaging,
        cancel: vi.fn(),
      };
    });
    const probeImpl = vi.fn(async () => successProbeResult());
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      launchSilentLogin: launchSilentLogin as any,
    });
    const firstPromise = service.login('workbuddy-cn', { forceReauth: true });
    await Promise.resolve();
    const second = await service.login('workbuddy-intl', { forceReauth: true });
    expect(second.ok).toBe(true);
    expect(second.mode).toBe('cli_silent');
    expect(second.deduped).toBe(true);
    expect(String(second.message)).toContain('正在进行中');
    expect(launchSilentLogin).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(capturedStaging)).toBe(true);
    expect(capturedStaging).toContain('.login-staging');
    expect(captured).toBeTruthy();
    captured.onComplete({
      exitCode: 0,
      edition: 'cn',
      loggedIn: true,
      sourceId: 'workbuddy-cn',
      profileDir: capturedStaging,
    });
    const first = await firstPromise;
    expect(first.ok).toBe(true);
    expect(first.mode).toBe('cli_silent');
    expect(first.loggedIn).toBe(true);
    expect(authOf(env.store)?.state).toBe('connected_verified');
    expect(cancelActiveWorkbuddyAuthLogin()).toBe(false);
  });

  it('staging login success probes staging, logs out old profile, swaps auth + local_storage, and cleans staging', async () => {
    const env = makeEnv();
    writeValidMainAuth(env.profileDir);
    const authDir = getWorkbuddyProfileAuthDir(env.profileDir);
    fs.writeFileSync(
      path.join(authDir, 'Tencent-Cloud.coding-copilot.rotated.info'),
      '{"old":true}',
      'utf8',
    );
    fs.writeFileSync(path.join(authDir, 'foo.logout-origin.json'), '{}', 'utf8');
    const oldLocal = path.join(env.profileDir, '.codebuddy', 'local_storage');
    fs.mkdirSync(oldLocal, { recursive: true });
    fs.writeFileSync(
      path.join(oldLocal, 'entry.json'),
      JSON.stringify({
        auth: { access_token: 'old-tok', refresh_token: 'old-ref' },
        modelPrefs: { keep: true, theme: 'light' },
      }),
      'utf8',
    );
    const fakeSpawn = makeFakeSpawn('logout');
    let stagingDir = '';
    const launchSilentLogin = vi.fn((_edition: any, options: any) => {
      stagingDir = String(options.profileDir);
      const sAuth = getWorkbuddyProfileAuthDir(stagingDir);
      fs.mkdirSync(sAuth, { recursive: true });
      fs.writeFileSync(
        path.join(sAuth, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({
          accessToken: 'new-tok',
          refreshToken: 'new-ref',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        'utf8',
      );
      const sLocal = path.join(stagingDir, '.codebuddy', 'local_storage');
      fs.mkdirSync(sLocal, { recursive: true });
      fs.writeFileSync(
        path.join(sLocal, 'entry.json'),
        JSON.stringify({
          auth: { access_token: 'new-tok', refresh_token: 'new-ref' },
          modelPrefs: { theme: 'dark' },
        }),
        'utf8',
      );
      queueMicrotask(() =>
        options.onComplete?.({
          exitCode: 0,
          edition: 'cn',
          loggedIn: true,
          sourceId: 'workbuddy-cn',
          profileDir: stagingDir,
        }),
      );
      return {
        ok: true,
        mode: 'cli_silent',
        edition: 'cn',
        sourceId: 'workbuddy-cn',
        profileDir: stagingDir,
        cancel: vi.fn(),
      };
    });
    const probeImpl = vi.fn(async () => successProbeResult());
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      launchSilentLogin: launchSilentLogin as any,
      spawnImpl: fakeSpawn.spawnImpl as any,
      killTreeImpl: fakeSpawn.killTreeImpl as any,
    });
    const res = await service.login('workbuddy-cn', { forceReauth: true });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('cli_silent');
    expect(res.loggedIn).toBe(true);
    expect(res.stagingCleaned).toBe(true);
    expect(res.auth?.state).toBe('connected_verified');
    expect(res.models).toBeDefined();
    expect(probeImpl).toHaveBeenCalledWith(expect.objectContaining({ profileDir: stagingDir }));
    const methods = fakeSpawn.writes.map((w) => w.method);
    expect(methods).toContain('initialize');
    expect(methods).toContain('logout');
    expect(fs.existsSync(stagingDir)).toBe(false);
    const mainPath = getWorkbuddyProfileAuthPath(env.profileDir);
    expect(fs.existsSync(mainPath)).toBe(true);
    const mainParsed = JSON.parse(fs.readFileSync(mainPath, 'utf8'));
    expect(mainParsed.accessToken).toBe('new-tok');
    expect(fs.existsSync(path.join(authDir, 'Tencent-Cloud.coding-copilot.rotated.info'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(authDir, 'foo.logout-origin.json'))).toBe(false);
    const merged = JSON.parse(fs.readFileSync(path.join(oldLocal, 'entry.json'), 'utf8'));
    expect(merged.auth.access_token).toBe('new-tok');
    expect(merged.auth.refresh_token).toBe('new-ref');
    expect(merged.modelPrefs.keep).toBe(true);
    expect(merged.modelPrefs.theme).toBe('dark');
    expect(authOf(env.store)?.state).toBe('connected_verified');
    expect(typeof authOf(env.store)?.verifiedAt).toBe('string');
  });

  it('logout clears rotated backups, logout markers, device-report, and local_storage auth tokens; second logout is idempotent', async () => {
    const env = makeEnv();
    writeValidMainAuth(env.profileDir);
    const authDir = getWorkbuddyProfileAuthDir(env.profileDir);
    fs.writeFileSync(
      path.join(authDir, 'Tencent-Cloud.coding-copilot.old.info'),
      '{"old":true}',
      'utf8',
    );
    fs.writeFileSync(path.join(authDir, 'foo.logout-origin.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(authDir, '.device-report'), 'x', 'utf8');
    fs.mkdirSync(path.join(env.profileDir, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(env.profileDir, '.codebuddy', '.device-report'), 'y', 'utf8');
    const local = path.join(env.profileDir, '.codebuddy', 'local_storage');
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(
      path.join(local, 'nested.json'),
      JSON.stringify({
        auth: { access_token: 't', refresh_token: 'r', extra: 'keep-me' },
        other: 'keep',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(local, 'profile.json'), JSON.stringify({ keep: 'yes' }), 'utf8');
    fs.writeFileSync(
      path.join(env.profileDir, '.codebuddy', 'models.json'),
      JSON.stringify({ models: ['keep'] }),
      'utf8',
    );
    const fakeSpawn = makeFakeSpawn('logout');
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      spawnImpl: fakeSpawn.spawnImpl as any,
      killTreeImpl: fakeSpawn.killTreeImpl as any,
    });
    const res = await service.logout('workbuddy-cn');
    expect(res.ok).toBe(true);
    expect(res.auth?.state).toBe('disconnected');
    expect(res.auth?.verifiedAt).toBeNull();
    expect(authOf(env.store)?.state).toBe('disconnected');
    expect(fakeSpawn.writes.map((w) => w.method)).toContain('logout');
    expect(fs.existsSync(getWorkbuddyProfileAuthPath(env.profileDir))).toBe(false);
    expect(fs.existsSync(path.join(authDir, 'Tencent-Cloud.coding-copilot.old.info'))).toBe(false);
    expect(fs.existsSync(path.join(authDir, 'foo.logout-origin.json'))).toBe(false);
    expect(fs.existsSync(path.join(authDir, '.device-report'))).toBe(false);
    expect(fs.existsSync(path.join(env.profileDir, '.codebuddy', '.device-report'))).toBe(false);
    const nested = JSON.parse(fs.readFileSync(path.join(local, 'nested.json'), 'utf8'));
    expect(nested.auth.access_token).toBeUndefined();
    expect(nested.auth.refresh_token).toBeUndefined();
    expect(nested.auth.extra).toBe('keep-me');
    expect(nested.other).toBe('keep');
    expect(JSON.parse(fs.readFileSync(path.join(local, 'profile.json'), 'utf8'))).toEqual({
      keep: 'yes',
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(env.profileDir, '.codebuddy', 'models.json'), 'utf8')),
    ).toEqual({ models: ['keep'] });
    const prevSpawnCalls = fakeSpawn.spawnImpl.mock.calls.length;
    const res2 = await service.logout('workbuddy-cn');
    expect(res2.ok).toBe(true);
    expect(res2.auth?.state).toBe('disconnected');
    expect(fakeSpawn.spawnImpl.mock.calls.length).toBe(prevSpawnCalls);
  });
});

describe('workbuddyAuthService staging cleanup resilience', () => {
  function makeStagingSuccessLauncher() {
    let stagingDir = '';
    const launchSilentLogin = vi.fn((_edition: any, options: any) => {
      stagingDir = String(options.profileDir);
      fs.mkdirSync(getWorkbuddyProfileAuthDir(stagingDir), { recursive: true });
      fs.writeFileSync(
        getWorkbuddyProfileAuthPath(stagingDir),
        JSON.stringify({
          accessToken: 'new-tok',
          refreshToken: 'new-ref',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        'utf8',
      );
      queueMicrotask(() =>
        options.onComplete?.({
          exitCode: 0,
          edition: 'cn',
          loggedIn: true,
          sourceId: 'workbuddy-cn',
          profileDir: stagingDir,
        }),
      );
      return {
        ok: true,
        mode: 'cli_silent',
        edition: 'cn',
        sourceId: 'workbuddy-cn',
        profileDir: stagingDir,
        cancel: vi.fn(),
      };
    });
    return { launchSilentLogin, getStagingDir: () => stagingDir };
  }

  function seedStagingDir(root: string, name: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'marker.txt'), name, 'utf8');
    return dir;
  }

  it('retries transient rm failures and reports stagingCleaned from real existence', async () => {
    const env = makeEnv();
    const { launchSilentLogin, getStagingDir } = makeStagingSuccessLauncher();
    const probeImpl = vi.fn(async () => successProbeResult());
    const rmImpl = vi.fn(async (target: string) => {
      if (rmImpl.mock.calls.length <= 2) {
        const err: any = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      await fs.promises.rm(target, { recursive: true, force: true });
    });
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      launchSilentLogin: launchSilentLogin as any,
      stagingCleanup: { rmImpl, sleepImpl: async () => {} },
    });
    const res = await service.login('workbuddy-cn', { forceReauth: true });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('cli_silent');
    expect(res.stagingCleaned).toBe(true);
    expect(rmImpl.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(fs.existsSync(getStagingDir())).toBe(false);
  });

  it('persistent cleanup failure never throws, reports stagingCleaned:false, and defers a retry', async () => {
    const env = makeEnv();
    const { launchSilentLogin, getStagingDir } = makeStagingSuccessLauncher();
    const probeImpl = vi.fn(async () => successProbeResult());
    const deferred: Array<() => void> = [];
    const scheduleImpl = vi.fn((fn: () => void, _delayMs: number) => {
      deferred.push(fn);
    });
    let allowRemove = false;
    const rmImpl = vi.fn(async (target: string) => {
      if (!allowRemove) {
        const err: any = new Error('EPERM: operation not permitted');
        err.code = 'EPERM';
        throw err;
      }
      await fs.promises.rm(target, { recursive: true, force: true });
    });
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      launchSilentLogin: launchSilentLogin as any,
      stagingCleanup: { rmImpl, sleepImpl: async () => {}, scheduleImpl, attempts: 3 },
    });
    const res = await service.login('workbuddy-cn', { forceReauth: true });
    expect(res.ok).toBe(true);
    expect(res.stagingCleaned).toBe(false);
    const stagingDir = getStagingDir();
    expect(fs.existsSync(stagingDir)).toBe(true);
    expect(rmImpl.mock.calls.length).toBe(3);
    expect(scheduleImpl).toHaveBeenCalledTimes(1);
    expect(deferred.length).toBe(1);

    allowRemove = true;
    const callsBefore = rmImpl.mock.calls.length;
    deferred[0]();
    await vi.waitFor(() => {
      expect(rmImpl.mock.calls.length).toBeGreaterThan(callsBefore);
      expect(fs.existsSync(stagingDir)).toBe(false);
    }, { timeout: 2000, interval: 10 });
  });

  it('stale staging cleanup removes only same-source dirs and preserves active/other-source dirs', async () => {
    const env = makeEnv();
    const root = getLoginStagingRoot(env.hubDir);
    const cnStaleA = seedStagingDir(root, 'wb-cn-stale-a');
    const cnStaleB = seedStagingDir(root, 'wb-cn-stale-b');
    const cnActive = seedStagingDir(root, 'wb-cn-active-lease');
    const intlStale = seedStagingDir(root, 'wb-intl-stale-a');
    const unrelated = seedStagingDir(root, 'other-dir');

    const removedCn = await cleanupStaleLoginStagingDirs(env.hubDir, 'workbuddy-cn', cnActive, {
      sleepImpl: async () => {},
    });
    expect(removedCn.slice().sort()).toEqual(['wb-cn-stale-a', 'wb-cn-stale-b']);
    expect(fs.existsSync(cnStaleA)).toBe(false);
    expect(fs.existsSync(cnStaleB)).toBe(false);
    expect(fs.existsSync(cnActive)).toBe(true);
    expect(fs.existsSync(intlStale)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);

    const removedIntl = await cleanupStaleLoginStagingDirs(env.hubDir, 'workbuddy-intl', undefined, {
      sleepImpl: async () => {},
    });
    expect(removedIntl).toEqual(['wb-intl-stale-a']);
    expect(fs.existsSync(intlStale)).toBe(false);
    expect(fs.existsSync(cnActive)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
  });

  it('new login attempt clears stale same-source staging dirs before creating a new one', async () => {
    const env = makeEnv();
    const root = getLoginStagingRoot(env.hubDir);
    const cnStale = seedStagingDir(root, 'wb-cn-stale-prev');
    const intlStale = seedStagingDir(root, 'wb-intl-stale-prev');
    const launchSilentLogin = vi.fn((_edition: any, options: any) => {
      queueMicrotask(() =>
        options.onComplete?.({
          exitCode: 1,
          edition: 'cn',
          loggedIn: false,
          sourceId: 'workbuddy-cn',
          profileDir: options.profileDir,
        }),
      );
      return {
        ok: true,
        mode: 'cli_silent',
        edition: 'cn',
        sourceId: 'workbuddy-cn',
        profileDir: options.profileDir,
        cancel: vi.fn(),
      };
    });
    const probeImpl = vi.fn(async () => successProbeResult());
    const service = new WorkbuddyAuthService({
      hubDir: env.hubDir,
      store: env.store,
      probeImpl: probeImpl as any,
      launchSilentLogin: launchSilentLogin as any,
      stagingCleanup: { sleepImpl: async () => {} },
    });
    const res = await service.login('workbuddy-cn', { forceReauth: true });
    expect(res.ok).toBe(false);
    expect(fs.existsSync(cnStale)).toBe(false);
    expect(fs.existsSync(intlStale)).toBe(true);
    expect(fs.existsSync(String(launchSilentLogin.mock.calls[0][1].profileDir))).toBe(false);
  });

  it('cleanupLoginStagingDir refuses paths outside the staging root', async () => {
    const env = makeEnv();
    const root = getLoginStagingRoot(env.hubDir);
    const outside = path.join(env.hubDir, 'profiles', 'workbuddy-cn');
    fs.mkdirSync(outside, { recursive: true });
    const rmImpl = vi.fn(async () => {});
    const cleanedOutside = await cleanupLoginStagingDir(env.hubDir, outside, {
      rmImpl,
      sleepImpl: async () => {},
    });
    const cleanedRoot = await cleanupLoginStagingDir(env.hubDir, root, {
      rmImpl,
      sleepImpl: async () => {},
    });
    expect(cleanedOutside).toBe(false);
    expect(cleanedRoot).toBe(false);
    expect(rmImpl).not.toHaveBeenCalled();
    expect(fs.existsSync(outside)).toBe(true);
  });
});
