import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { handleHubRequest } from '../hub/httpRoutes';
import { WorkbuddyAuthService } from '../hub/workbuddyAuthService';

const tmpDirs: string[] = [];
const runtimes: HubRuntime[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  for (const rt of runtimes.splice(0)) {
    await rt.stop();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wb-p1-wiring-'));
  tmpDirs.push(dir);
  return dir;
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makeFakeAuth() {
  const login = vi.fn(async (sourceId: string, _opts?: any) => ({
    ok: true,
    mode: 'cli_silent',
    loggedIn: true,
    sourceId,
    auth: { state: 'connected_verified', verifiedAt: new Date().toISOString() },
  }));
  const logout = vi.fn(async (sourceId: string) => ({
    ok: true,
    sourceId,
    auth: { state: 'disconnected', verifiedAt: null },
  }));
  const probe = vi.fn(async (_sourceId: string) => ({
    ok: true,
    outcome: 'connected_verified',
    timedOut: false,
    durationMs: 4,
  }));
  const getAuth = vi.fn((sourceId: string) => ({
    state: sourceId === 'workbuddy-intl' ? 'connected_verified' : 'unverified_local',
    verifiedAt: sourceId === 'workbuddy-intl' ? '2026-01-02T00:00:00.000Z' : null,
  }));
  return { login, logout, probe, getAuth };
}

describe('WorkBuddy P1 auth wiring', () => {
  it('createHubRuntime exposes a default WorkbuddyAuthService and honors injected workbuddyAuth', async () => {
    const rtDefault = await createHubRuntime({
      dataDir: makeTempDir(),
      cliReady: false,
      watch: false,
    });
    runtimes.push(rtDefault);
    expect(rtDefault.workbuddyAuth).toBeInstanceOf(WorkbuddyAuthService);
    expect(typeof rtDefault.workbuddyAuth.login).toBe('function');
    expect(typeof rtDefault.workbuddyAuth.logout).toBe('function');
    expect(typeof rtDefault.workbuddyAuth.probe).toBe('function');

    const fake = makeFakeAuth();
    const openExternal = vi.fn(async () => true);
    const rtInjected = await createHubRuntime({
      dataDir: makeTempDir(),
      cliReady: true,
      watch: false,
      workbuddyAuth: fake as any,
      openExternal,
    });
    runtimes.push(rtInjected);
    expect(rtInjected.workbuddyAuth).toBe(fake);
    const res = await hubFetch(rtInjected.port, rtInjected.token, 'POST', '/_hub/workbuddy/login', {
      sourceId: 'workbuddy-intl',
      forceReauth: true,
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.mode).toBe('cli_silent');
    expect(res.json.loggedIn).toBe(true);
    expect(res.json.sourceId).toBe('workbuddy-intl');
    expect(res.json.source).toBe('workbuddy-intl');
    expect(res.json.edition).toBe('intl');
    expect(res.json.auth).toMatchObject({ state: 'connected_verified' });
    expect(res.json.quad).toBeTruthy();
    expect(fake.login).toHaveBeenCalledWith(
      'workbuddy-intl',
      expect.objectContaining({ forceReauth: true }),
    );
  });

  it('routes logout via body source and path :source with path precedence', async () => {
    const fake = makeFakeAuth();
    const rt = await createHubRuntime({
      dataDir: makeTempDir(),
      cliReady: true,
      watch: false,
      workbuddyAuth: fake as any,
    });
    runtimes.push(rt);

    const bodyRes = await hubFetch(rt.port, rt.token, 'POST', '/_hub/workbuddy/logout', {
      sourceId: 'workbuddy-intl',
    });
    expect(bodyRes.status).toBe(200);
    expect(bodyRes.json.ok).toBe(true);
    expect(bodyRes.json.sourceId).toBe('workbuddy-intl');
    expect(bodyRes.json.edition).toBe('intl');
    expect(bodyRes.json.auth).toBeDefined();
    expect(bodyRes.json.quad).toBeTruthy();
    expect(fake.logout).toHaveBeenCalledWith('workbuddy-intl');

    const pathRes = await hubFetch(
      rt.port,
      rt.token,
      'POST',
      '/_hub/workbuddy/workbuddy-cn/logout',
      { sourceId: 'workbuddy-intl' },
    );
    expect(pathRes.status).toBe(200);
    expect(pathRes.json.sourceId).toBe('workbuddy-cn');
    expect(pathRes.json.edition).toBe('cn');
    expect(fake.logout).toHaveBeenLastCalledWith('workbuddy-cn');
  });

  it('routes verify via path/body and returns result + auth + quad', async () => {
    const fake = makeFakeAuth();
    const rt = await createHubRuntime({
      dataDir: makeTempDir(),
      cliReady: true,
      watch: false,
      workbuddyAuth: fake as any,
    });
    runtimes.push(rt);

    const bodyRes = await hubFetch(rt.port, rt.token, 'POST', '/_hub/workbuddy/verify', {
      sourceId: 'workbuddy-intl',
    });
    expect(bodyRes.status).toBe(200);
    expect(bodyRes.json.ok).toBe(true);
    expect(bodyRes.json.sourceId).toBe('workbuddy-intl');
    expect(bodyRes.json.source).toBe('workbuddy-intl');
    expect(bodyRes.json.edition).toBe('intl');
    expect(bodyRes.json.result).toMatchObject({
      ok: true,
      outcome: 'connected_verified',
      timedOut: false,
    });
    expect(bodyRes.json.auth).toBeDefined();
    expect(bodyRes.json.quad).toBeTruthy();
    expect(fake.probe).toHaveBeenCalledWith('workbuddy-intl');

    const pathRes = await hubFetch(
      rt.port,
      rt.token,
      'POST',
      '/_hub/workbuddy/workbuddy-cn/verify',
      {},
    );
    expect(pathRes.status).toBe(200);
    expect(pathRes.json.sourceId).toBe('workbuddy-cn');
    expect(fake.probe).toHaveBeenLastCalledWith('workbuddy-cn');
  });

  it('returns 400 invalid_source for invalid explicit body or path source', async () => {
    const fake = makeFakeAuth();
    const rt = await createHubRuntime({
      dataDir: makeTempDir(),
      cliReady: true,
      watch: false,
      workbuddyAuth: fake as any,
    });
    runtimes.push(rt);

    const badBody = await hubFetch(rt.port, rt.token, 'POST', '/_hub/workbuddy/login', {
      sourceId: 'not-a-source',
    });
    expect(badBody.status).toBe(400);
    expect(badBody.json).toEqual({ ok: false, error: 'invalid_source' });

    const badPath = await hubFetch(
      rt.port,
      rt.token,
      'POST',
      '/_hub/workbuddy/not-a-source/verify',
      {},
    );
    expect(badPath.status).toBe(400);
    expect(badPath.json).toEqual({ ok: false, error: 'invalid_source' });
    expect(fake.login).not.toHaveBeenCalled();
    expect(fake.probe).not.toHaveBeenCalled();
  });

  it('returns 503 workbuddy_auth_unavailable when route has no auth service', async () => {
    const server = http.createServer((req, res) => {
      const handled = handleHubRequest(req, res, {
        store: { getState: () => ({}) } as any,
        tasks: {} as any,
        quota: {
          oauthCredits: { getQuadState: () => ({ version: 2 }) },
        } as any,
        token: 'tok-503',
        instance: 'inst-503',
      });
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const res = await hubFetch(port, 'tok-503', 'POST', '/_hub/workbuddy/workbuddy-cn/login', {});
    expect(res.status).toBe(503);
    expect(res.json).toEqual({ ok: false, error: 'workbuddy_auth_unavailable' });
  });
});
