/**
 * P1 ACP auth-URL tests for `cliSubagent.ts`:
 *  - `extractAcpAuthUrl`: accept http/https `params.authUrl`, reject junk/other protocols/docs URLs.
 *  - ACP notification `method:'_codebuddy.ai/authUrl'`: open external once (first valid URL only),
 *    emit pending status with url, ignore duplicates/invalid, then verify completion carries `openedUrl`.
 *  - win32 `BROWSER` override to where.exe while keeping profile isolation env intact.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type * as cp from 'node:child_process';

import {
  extractAcpAuthUrl,
  launchWorkbuddySilentLogin,
  cancelActiveWorkbuddySilentLogin,
  type ResolvedCliBinary,
} from '../hub/drivers/cliSubagent';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeChild(pid = 7171) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
}

const sampleBin: ResolvedCliBinary = {
  available: true,
  command: 'C:\\Program Files\\nodejs\\node.exe',
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  entryJs: 'C:\\Users\\Test\\AppData\\Roaming\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js',
  source: 'npm_global',
};

const AUTH_URL = 'https://copilot.tencent.com/oauth/login?code=p1-authurl';

afterEach(() => {
  cancelActiveWorkbuddySilentLogin('cn');
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort temp cleanup */
    }
  }
  vi.restoreAllMocks();
});

describe('extractAcpAuthUrl', () => {
  it('accepts http/https URLs from params.authUrl', () => {
    expect(extractAcpAuthUrl({ authUrl: AUTH_URL })).toBe(AUTH_URL);
    expect(extractAcpAuthUrl({ authUrl: 'http://example.com/cb?x=1' })).toBe(
      'http://example.com/cb?x=1',
    );
  });

  it('returns undefined for missing / null / non-object params', () => {
    expect(extractAcpAuthUrl({})).toBeUndefined();
    expect(extractAcpAuthUrl({ authUrl: null })).toBeUndefined();
    expect(extractAcpAuthUrl({ authUrl: undefined })).toBeUndefined();
    expect(extractAcpAuthUrl(null)).toBeUndefined();
    expect(extractAcpAuthUrl(undefined)).toBeUndefined();
  });

  it('rejects non-http protocols, garbage, and docs URLs', () => {
    expect(extractAcpAuthUrl({ authUrl: 'javascript:alert(1)' })).toBeUndefined();
    expect(extractAcpAuthUrl({ authUrl: 'file:///etc/passwd' })).toBeUndefined();
    expect(extractAcpAuthUrl({ authUrl: 'not a url' })).toBeUndefined();
    expect(
      extractAcpAuthUrl({ authUrl: 'https://github.com/microsoft/vscode/issues/1234' }),
    ).toBeUndefined();
    expect(
      extractAcpAuthUrl({ authUrl: 'https://www.codebuddy.cn/docs/getting-started' }),
    ).toBeUndefined();
  });
});

describe('ACP `_codebuddy.ai/authUrl` notification flow', () => {
  it('opens the first valid auth URL once, emits pending status with url, ignores duplicates/invalid, and completes with openedUrl', () => {
    const child = makeFakeChild(7172);
    const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);
    const openExternal = vi.fn();
    const onComplete = vi.fn();
    const onStatus = vi.fn();

    const res = launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      openExternal,
      onComplete,
      onStatus,
      localStorageDir: makeTempDir('wb-p1-ls-'),
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('cli_silent');

    // Consume the initialize request the launcher writes on start.
    String(child.stdin.read() ?? '');

    // Complete initialize -> launcher issues authenticate (id:2).
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n');

    // First valid auth URL notification.
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: '_codebuddy.ai/authUrl',
        params: { authUrl: AUTH_URL },
      }) + '\n',
    );

    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith(AUTH_URL);
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'pending',
        message: expect.stringContaining('正在跳转网页登录'),
        url: AUTH_URL,
        edition: 'cn',
      }),
    );

    // Duplicate (different URL) and invalid-protocol notifications must be ignored.
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: '_codebuddy.ai/authUrl',
        params: { authUrl: 'https://evil.example.com/second' },
      }) + '\n',
    );
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: '_codebuddy.ai/authUrl',
        params: { authUrl: 'javascript:alert(1)' },
      }) + '\n',
    );
    expect(openExternal).toHaveBeenCalledTimes(1);

    // Authenticate result -> verified completion carrying the captured URL.
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }) + '\n');
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        loggedIn: true,
        openedUrl: AUTH_URL,
        edition: 'cn',
      }),
    );

    child.stdout.end();
    child.emit('close', 0);
  });
});

describe('launchWorkbuddySilentLogin spawn env', () => {
  it('overrides BROWSER with where.exe on win32 and keeps profile isolation env', () => {
    const child = makeFakeChild(7173);
    const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);
    const profileDir = makeTempDir('wb-p1-profile-');
    const fakeBrowser = 'C:\\fake\\browser.exe';

    const res = launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      profileDir,
      env: { ...process.env, BROWSER: fakeBrowser },
      localStorageDir: makeTempDir('wb-p1-ls-env-'),
    });
    expect(res.ok).toBe(true);

    const [, , opts] = spawnImpl.mock.calls[0] as unknown as [string, string[], cp.SpawnOptions];
    const env = opts.env as Record<string, string | undefined>;

    if (process.platform === 'win32') {
      const whereExe = path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'where.exe',
      );
      expect(fs.existsSync(whereExe)).toBe(true);
      expect(env.BROWSER).toBe(whereExe);
    } else {
      expect(env.BROWSER).toBe(fakeBrowser);
    }

    for (const key of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA']) {
      expect(String(env[key])).toContain(profileDir);
    }

    child.stdout.end();
    child.emit('close', 0);
  });
});
