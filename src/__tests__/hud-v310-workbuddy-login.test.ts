/**
 * Contract UI v3.10 (§1–§4) unit tests:
 *  - §1: 5-environment `WorkbuddyEdition` (`cn` | `intl` | `cloudhosted` | `selfhosted` | `iOA`)
 *  - §2: Real silent CLI login (no positional `'login'`, `/login\n` via stdin, 5 CLI env vars,
 *        verified login completion via stdout markers or `local_storage` update, `hub:flash` emission)
 *  - §3: Modal-only 5-option picker, Connection card cleanup (no inline Edition toggle),
 *        and green `✓ WorkBuddy 登录成功` confirmation banner in HUD
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import type * as cp from 'node:child_process';

import {
  WORKBUDDY_EDITIONS,
  normalizeWorkbuddyEdition,
  type WorkbuddyEdition,
} from '../hub/types';
import { HubStateStore } from '../hub/stateStore';
import { getWorkbuddyLoginUrl, getProviderLoginUrl } from '../hub/iconResolver';
import {
  WORKBUDDY_EDITION_TO_ENV,
  WORKBUDDY_SILENT_LOGIN_FALLBACK_URLS,
  cancelActiveWorkbuddySilentLogin,
  launchWorkbuddySilentLogin,
  type ResolvedCliBinary,
} from '../hub/drivers/cliSubagent';
import { renderCapabilityCard, renderWorkbuddyLoginModal } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';
import { HUD_CSS } from '../hud/styles';
import type { HubPublicSnapshot } from '../hud/types';
import { getWorkbuddyProfileAuthPath, isWorkbuddyAuthLoggedIn, reconcileWorkbuddyAuthForProfile } from '../hub/workbuddyProfiles';

function makeFakeChild(pid = 5151) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
}

function makeHudSnapshot(edition: WorkbuddyEdition = 'cn', cliReady = true): HubPublicSnapshot {
  return {
    version: 1,
    cliReady,
    errorAgentCount: 0,
    activeSubagents: [],
    tiers: {},
    providers: [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        category: 'official',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        configured: true,
        hasApiKey: true,
        thinkingKinds: 'deepseek',
        models: [{ id: 'deepseek-chat', context_window: 64000 }],
      },
      {
        id: 'workbuddy',
        label: 'WorkBuddy',
        category: 'cli',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        configured: cliReady,
        hasApiKey: false,
        thinkingKinds: 'none',
        models: [{ id: 'workbuddy-default', context_window: 200000 }],
      },
    ],
    state: {
      version: 1,
      updatedAt: new Date().toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: {
        enabled: true,
        edition,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: false,
        allowedAutoModels: ['workbuddy-default'],
        autoSwitchScope: 'per_task',
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
      },
      quotas: {},
      cooldowns: {},
      tasks: [],
      providerSettings: {},
      disabledProviders: [],
      ui: { pinnedSlots: ['deepseek', 'workbuddy'] },
    },
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cancelActiveWorkbuddySilentLogin();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

describe('Contract UI v3.10 §1 — 5-Environment WorkbuddyEdition Support', () => {
  it('normalizes and persists all 5 WorkBuddy CLI environments in HubStateStore & iconResolver', () => {
    expect(WORKBUDDY_EDITIONS).toEqual(['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA']);
    expect(normalizeWorkbuddyEdition('cn')).toBe('cn');
    expect(normalizeWorkbuddyEdition('internal')).toBe('cn');
    expect(normalizeWorkbuddyEdition('intl')).toBe('intl');
    expect(normalizeWorkbuddyEdition('external')).toBe('intl');
    expect(normalizeWorkbuddyEdition('cloudhosted')).toBe('cloudhosted');
    expect(normalizeWorkbuddyEdition('selfhosted')).toBe('selfhosted');
    expect(normalizeWorkbuddyEdition('iOA')).toBe('iOA');
    expect(normalizeWorkbuddyEdition('ioa')).toBe('iOA');
    expect(normalizeWorkbuddyEdition('unknown')).toBe('cn');

    const hubDir = makeTempDir('wb-v310-store-');
    const store = new HubStateStore({ dataDir: hubDir });
    for (const edition of WORKBUDDY_EDITIONS) {
      store.setWorkbuddyConfig({ edition });
      expect(store.getState().workbuddy.edition).toBe(edition);
      expect(getWorkbuddyLoginUrl(edition)).toMatch(/^https:\/\//);
    }
    expect(getWorkbuddyLoginUrl('intl')).toBe('https://www.codebuddy.ai/');
    expect(getWorkbuddyLoginUrl('cn')).toBe('https://www.codebuddy.cn/');
    expect(getWorkbuddyLoginUrl('cloudhosted')).toBe('https://www.codebuddy.cn/');
    expect(getWorkbuddyLoginUrl('selfhosted')).toBe('https://www.codebuddy.cn/');
    expect(getWorkbuddyLoginUrl('iOA')).toBe('https://www.codebuddy.cn/');
    expect(WORKBUDDY_SILENT_LOGIN_FALLBACK_URLS).toEqual({
      cn: 'https://www.codebuddy.cn/',
      intl: 'https://www.codebuddy.ai/',
      cloudhosted: 'https://www.codebuddy.cn/',
      selfhosted: 'https://www.codebuddy.cn/',
      iOA: 'https://www.codebuddy.cn/',
    });

    // Re-open store from disk to verify persistence/migration of 'iOA'.
    const reloaded = new HubStateStore({ dataDir: hubDir });
    expect(reloaded.getState().workbuddy.edition).toBe('iOA');
  });
});

describe('Contract UI v3.10 §2 — Real Silent CLI Login & Verified Success Detection', () => {
  const sampleBin: ResolvedCliBinary = {
    available: true,
    command: 'C:\\Program Files\\nodejs\\node.exe',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    entryJs: 'C:\\Users\\Test\\AppData\\Roaming\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js',
    source: 'npm_global',
  };

  it.each<[WorkbuddyEdition, string]>([
    ['cn', 'internal'],
    ['intl', 'absent'],
    ['cloudhosted', 'cloudhosted'],
    ['selfhosted', 'selfhosted'],
    ['iOA', 'iOA'],
  ])(
    'spawns standalone codebuddy --acp, writes ACP initialize request to stdin, and sets spawn env (%s -> %s)',
    (edition, expectedSpawnEnv) => {
      // ACP auth method mapping stays separate from spawn env (INTL still maps to 'external').
      expect(WORKBUDDY_EDITION_TO_ENV.intl).toBe('external');
      expect(WORKBUDDY_EDITION_TO_ENV.cn).toBe('internal');
      const child = makeFakeChild(6001);
      const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);

      const res = launchWorkbuddySilentLogin(edition, {
        binary: sampleBin,
        spawnImpl: spawnImpl as unknown as typeof cp.spawn,
        localStorageDir: makeTempDir('wb-ls-empty-'),
      });

      expect(res.ok).toBe(true);
      expect(res.mode).toBe('cli_silent');
      expect(res.edition).toBe(edition);
      expect(spawnImpl).toHaveBeenCalledTimes(1);

      const [cmd, args, opts] = spawnImpl.mock.calls[0] as unknown as [string, string[], cp.SpawnOptions];
      expect(cmd).toBe(sampleBin.nodePath);
      expect(args).toEqual([sampleBin.entryJs, '--acp']);
      expect(args).not.toContain('login');
      expect(opts.windowsHide).toBe(true);
      expect(opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
      if (expectedSpawnEnv === 'absent') {
        expect(opts.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
        expect(opts.env?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
        expect(opts.env).not.toHaveProperty('CODEBUDDY_INTERNET_ENVIRONMENT');
        expect(opts.env).not.toHaveProperty('CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT');
      } else {
        expect(opts.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBe(expectedSpawnEnv);
        expect(opts.env?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe(expectedSpawnEnv);
      }

      const stdinData = String(child.stdin.read() ?? '');
      expect(JSON.parse(stdinData.trim())).toEqual({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      });
    },
  );

  it.each<[WorkbuddyEdition, string]>([
    ['cn', 'internal'],
    ['intl', 'external'],
    ['cloudhosted', 'cloudhosted'],
    ['selfhosted', 'selfhosted'],
    ['iOA', 'iOA'],
  ])(
    'ACP login (%s): initialize -> authenticate methodId=%s -> result {} triggers verified success',
    (edition, expectedMethodId) => {
      const child = makeFakeChild(6200);
      const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);
      const onComplete = vi.fn();
      const onStatus = vi.fn();

      const res = launchWorkbuddySilentLogin(edition, {
        binary: sampleBin,
        spawnImpl: spawnImpl as unknown as typeof cp.spawn,
        onComplete,
        onStatus,
        localStorageDir: makeTempDir('wb-ls-acp-'),
      });
      expect(res.ok).toBe(true);
      expect(res.mode).toBe('cli_silent');

      const initial = String(child.stdin.read() ?? '');
      expect(JSON.parse(initial.trim())).toEqual({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      });

      const stdinChunks: string[] = [];
      child.stdin.on('data', (chunk) => stdinChunks.push(String(chunk)));

      child.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            protocolVersion: 1,
            authMethods: [
              { id: 'iOA', name: 'Login with iOA' },
              { id: 'external', name: 'Login with Google/Github' },
              { id: 'internal', name: 'Login with WeChat' },
              { id: 'selfhosted', name: 'Login with Enterprise Domain' },
              { id: 'cloudhosted', name: 'Login with Cloud Hosted' },
            ],
          },
        }) + '\n',
      );

      expect(onStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'pending',
          edition,
          message: '正在跳转网页登录…',
        }),
      );
      expect(JSON.parse(stdinChunks.join('').trim())).toEqual({
        jsonrpc: '2.0',
        id: 2,
        method: 'authenticate',
        params: { methodId: expectedMethodId },
      });

      // Split the id:2 response across chunks to verify ndJSON line buffering.
      const resultLine = JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }) + '\n';
      child.stdout.write(resultLine.slice(0, 18));
      expect(onComplete).not.toHaveBeenCalled();
      child.stdout.write(resultLine.slice(18));

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          exitCode: 0,
          edition,
          loggedIn: true,
        }),
      );
      expect(onStatus).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'success',
          edition,
          message: '✓ WorkBuddy 登录成功',
        }),
      );
    },
  );

  it('ACP authenticate error response emits onStatus(error) without false verified success', () => {
    const child = makeFakeChild(6300);
    const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);
    const onComplete = vi.fn();
    const onStatus = vi.fn();

    launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      onComplete,
      onStatus,
      localStorageDir: makeTempDir('wb-ls-acp-err-'),
    });

    String(child.stdin.read() ?? '');
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: 1, authMethods: [{ id: 'internal' }] },
      }) + '\n',
    );
    child.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32000, message: 'User cancelled login' },
      }) + '\n',
    );

    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        edition: 'cn',
        message: 'User cancelled login',
      }),
    );
    expect(onComplete).not.toHaveBeenCalledWith(expect.objectContaining({ loggedIn: true }));

    // Closing cleanly after an ACP error must never emit a false success.
    child.emit('close', 0);
    expect(onComplete).not.toHaveBeenCalled();

    // Error responses without a message use the localized default.
    const child2 = makeFakeChild(6301);
    const onComplete2 = vi.fn();
    const onStatus2 = vi.fn();
    launchWorkbuddySilentLogin('iOA', {
      binary: sampleBin,
      spawnImpl: vi.fn(() => child2 as unknown as cp.ChildProcess) as unknown as typeof cp.spawn,
      onComplete: onComplete2,
      onStatus: onStatus2,
      localStorageDir: makeTempDir('wb-ls-acp-err2-'),
    });
    String(child2.stdin.read() ?? '');
    child2.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n');
    child2.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -1 } }) + '\n',
    );
    expect(onStatus2).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        edition: 'iOA',
        message: 'WorkBuddy 登录失败或已取消',
      }),
    );
    expect(onComplete2).not.toHaveBeenCalled();
  });

  it('verifies login completion via stdout auth success markers immediately and sends /exit', () => {
    const child = makeFakeChild(6002);
    const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);
    const openExternal = vi.fn();
    const onComplete = vi.fn();
    const onStatus = vi.fn();

    launchWorkbuddySilentLogin('cloudhosted', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      openExternal,
      onComplete,
      onStatus,
      localStorageDir: makeTempDir('wb-ls-marker-'),
    });

    const stdinChunks: string[] = [];
    const initial = child.stdin.read();
    if (initial) stdinChunks.push(String(initial));
    child.stdin.on('data', (chunk) => stdinChunks.push(String(chunk)));

    child.stdout.write('Open OAuth: https://copilot.tencent.com/oauth/authorize?state=abc\n');
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://copilot.tencent.com/oauth/authorize?state=abc');
    expect(onComplete).not.toHaveBeenCalled();

    child.stdout.write('登录成功! nickname: tester\n');
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        exitCode: 0,
        edition: 'cloudhosted',
        loggedIn: true,
        openedUrl: 'https://copilot.tencent.com/oauth/authorize?state=abc',
      }),
    );
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'success',
        edition: 'cloudhosted',
        message: '✓ WorkBuddy 登录成功',
      }),
    );
    expect(stdinChunks.join('')).toContain('/exit\n');
  });

  it('verifies login completion via ~/.codebuddy/local_storage update on clean exit, and rejects unverified exit', () => {
    const lsDir = makeTempDir('wb-ls-update-');
    const child1 = makeFakeChild(6003);
    const onComplete1 = vi.fn();
    const onStatus1 = vi.fn();

    launchWorkbuddySilentLogin('selfhosted', {
      binary: sampleBin,
      spawnImpl: vi.fn(() => child1 as unknown as cp.ChildProcess) as unknown as typeof cp.spawn,
      onComplete: onComplete1,
      onStatus: onStatus1,
      localStorageDir: lsDir,
    });

    // Clean exit with NO stdout marker, NO OAuth URL, and NO local_storage update -> NOT verified.
    child1.emit('close', 0);
    expect(onComplete1).not.toHaveBeenCalled();
    expect(onStatus1).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', edition: 'selfhosted' }),
    );

    // Second attempt: write an auth file into local_storage before clean exit -> verified!
    const child2 = makeFakeChild(6004);
    const onComplete2 = vi.fn();
    launchWorkbuddySilentLogin('iOA', {
      binary: sampleBin,
      spawnImpl: vi.fn(() => child2 as unknown as cp.ChildProcess) as unknown as typeof cp.spawn,
      onComplete: onComplete2,
      localStorageDir: lsDir,
    });

    fs.writeFileSync(path.join(lsDir, 'auth_token.json'), '{"ok":true}', 'utf8');
    child2.emit('close', 0);
    expect(onComplete2).toHaveBeenCalledTimes(1);
    expect(onComplete2).toHaveBeenCalledWith(
      expect.objectContaining({
        exitCode: 0,
        edition: 'iOA',
        loggedIn: true,
        storageUpdated: true,
      }),
    );
  });

  it('customIpc hub:open-provider-login reprobes CLI, reconciles local auth (unverified_local), broadcasts state, and emits hub:flash login_success', async () => {
    const hubDir = makeTempDir('wb-v310-login-hub-');
    const cnProfileDir = path.join(hubDir, 'profiles', 'wb-cn');
    const cnAuthPath = getWorkbuddyProfileAuthPath(cnProfileDir);
    fs.mkdirSync(path.dirname(cnAuthPath), { recursive: true });
    fs.writeFileSync(
      cnAuthPath,
      JSON.stringify({
        accessToken: 'tok',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      'utf8',
    );

    const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
    const transpiled = ts.transpileModule(customIpcSource, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
    }).outputText;

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const openExternal = vi.fn(async () => undefined);
    const spawnedChildren: ReturnType<typeof makeFakeChild>[] = [];
    const spawn = vi.fn(() => {
      const child = makeFakeChild(6100 + spawnedChildren.length);
      spawnedChildren.push(child);
      return child;
    });

    const emitFlash = vi.fn();
    const setWorkbuddyConfig = vi.fn();
    const healCredentialHealth = vi.fn();
    const reprobeCli = vi.fn(() => ({ available: true, source: 'npm_global' }));
    const broadcastState = vi.fn();

    const hub = {
      hubDir,
      store: { setWorkbuddyConfig, emitFlash },
      reprobeCli,
      broadcastState,
      quota: { oauthCredits: { healCredentialHealth, resetCredentialHealth: vi.fn() } },
    };

    const deps: Record<string, unknown> = {
      electron: {
        app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
        ipcMain: {
          handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn),
          on: () => undefined,
        },
        shell: { openExternal },
      },
      path,
      'node:path': path,
      'node:child_process': { spawn },
      './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
      './modelManagement': { createModelManager: () => ({ store: { list: () => [] }, get: () => [] }) },
      './modelActions': { createModelActions: () => ({}) },
      './hub/iconResolver': {
        createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
        getProviderLoginUrl,
      },
      './hub/drivers/cliSubagent': {
        launchWorkbuddySilentLogin,
        resolveCliBinary: () => sampleBin,
      },
      './hub/workbuddyProfiles': { isWorkbuddyAuthLoggedIn, reconcileWorkbuddyAuthForProfile },
      './proxy/deepseekMonitor': {
        getDeepseekStats: () => ({ balance: null }),
        getReasoningEffort: () => ({}),
        getSubagentModel: () => null,
        isDeepseekModel: () => false,
        refreshDeepseekBalance: async () => ({ isAvailable: true, balances: [], fetchedAt: 1 }),
        resetDeepseekSession: () => undefined,
        setReasoningEffort: () => undefined,
        setSessionReasoningEffort: () => undefined,
        setSubagentModel: () => undefined,
        consumeOverlayDumpRequest: () => false,
        recordOverlayDump: () => undefined,
      },
    };

    const moduleObj = { exports: {} as Record<string, any> };
    runInNewContext(transpiled, {
      module: moduleObj,
      exports: moduleObj.exports,
      require: (id: string) => {
        if (!Object.prototype.hasOwnProperty.call(deps, id)) {
          throw new Error(`Unexpected dependency: ${id}`);
        }
        return deps[id];
      },
      process,
      console,
      URL,
    });
    moduleObj.exports.registerCustomModelHandlers(() => hub);

    const handler = handlers.get('hub:open-provider-login')!;
    const res = await handler({}, { providerId: 'workbuddy', edition: 'cloudhosted' });
    expect(res).toMatchObject({ ok: true, mode: 'cli_silent', edition: 'cloudhosted' });

    const child = spawnedChildren[0];
    child.stdout.write('Authenticated successfully!\n');
    expect(reprobeCli).toHaveBeenCalledTimes(1);
    expect(setWorkbuddyConfig).toHaveBeenCalledWith({
      edition: 'cloudhosted',
      auth: { state: 'unverified_local', verifiedAt: null },
    });
    expect(healCredentialHealth).not.toHaveBeenCalled();
    expect(broadcastState).toHaveBeenCalledWith(true);
    expect(emitFlash).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'login_success',
        providerId: 'workbuddy',
        edition: 'cloudhosted',
        message: '✓ WorkBuddy 登录成功',
      }),
    );
  });
});

describe('Contract UI v3.10 §3 — Modal-Only 5-Option Picker, Connection Cleanup & Success Toast', () => {
  it('removes Edition switch from Connection card and renders all 5 options in login modal', () => {
    const cardHtml = renderCapabilityCard({
      stats: null,
      snapshot: makeHudSnapshot('cn', false),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
    });

    const connHtml = cardHtml.slice(cardHtml.lastIndexOf('agy-hub-connection-card'));
    expect(connHtml).not.toContain('agy-hub-wb-conn-edition-row');
    expect(connHtml).not.toContain('data-agy-hub-control="wb-edition"');
    expect(connHtml).not.toContain('CN 中国版');
    expect(connHtml).not.toContain('Intl 国际版');
    expect(connHtml).toContain('Login \u2197');
    expect(connHtml).toContain('Install CLI');

    const modalHtml = renderWorkbuddyLoginModal({
      stats: null,
      snapshot: makeHudSnapshot('selfhosted', true),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
      wbLoginModalOpen: true,
    });
    expect(modalHtml).toContain('选择 WorkBuddy 登录方式');
    expect(modalHtml).toContain('中国版 (CN)');
    expect(modalHtml).toContain('国际版 (International)');
    expect(modalHtml).toContain('企业云托管 (Cloud-Hosted)');
    expect(modalHtml).toContain('企业私有化 (Self-Hosted)');
    expect(modalHtml).toContain('腾讯 iOA (iOA)');
    expect(modalHtml).toContain('data-agy-hub-value="cn"');
    expect(modalHtml).toContain('data-agy-hub-value="intl"');
    expect(modalHtml).toContain('data-agy-hub-value="cloudhosted"');
    expect(modalHtml).toContain('data-agy-hub-value="selfhosted"');
    expect(modalHtml).toContain('data-agy-hub-value="iOA"');
    expect(modalHtml).toContain('取消');
    expect(HUD_CSS).toContain('.agy-hub-wb-login-status--success');
  });

  it('displays green confirmation banner on hub:flash login_success and auto-clears after 8s', async () => {
    vi.useFakeTimers();
    const dom = new JSDOM('<!doctype html><html><body><textarea></textarea></body></html>', {
      url: 'http://localhost/',
    });
    const win = dom.window as unknown as Window & typeof globalThis;
    if (!win.matchMedia) {
      (win as any).matchMedia = () => ({ matches: false, addEventListener: () => undefined });
    }

    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const invoked: Array<{ channel: string; args: unknown[] }> = [];
    const snap = makeHudSnapshot('cn', true);
    const ipc = {
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args });
        if (channel === 'hub:get-state') return snap;
        if (channel === 'deepseek:get-stats') return { success: true, configured: true };
        return { ok: true, mode: 'cli_silent', edition: 'iOA' };
      }),
      on: vi.fn((ch: string, fn: (...args: any[]) => void) => {
        const list = listeners.get(ch) ?? [];
        list.push(fn);
        listeners.set(ch, list);
      }),
      send: vi.fn(),
      removeListener: vi.fn(),
    };

    const hub = createFloatingHub({ ipc, document: dom.window.document, window: win });
    hub.setSnapshot(snap);
    hub.setStats({ success: true, configured: true } as any);

    const popover = hub.popover!;
    // Switch to WorkBuddy panel
    popover
      .querySelector<HTMLElement>('[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    // Open 5-option login modal & pick iOA
    popover
      .querySelector<HTMLButtonElement>('[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(popover.querySelectorAll('[data-agy-hub-control="wb-login-region"]')).toHaveLength(5);

    popover
      .querySelector<HTMLButtonElement>('[data-agy-hub-control="wb-login-region"][data-agy-hub-value="iOA"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    await Promise.resolve();
    expect(invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: 'workbuddy', edition: 'iOA' }],
    });
    expect(popover.querySelector('[data-agy-wb-login-status="active"]')?.textContent).toContain(
      '正在跳转网页登录…',
    );

    // Push `hub:flash` login_success event from main process
    for (const fn of listeners.get('hub:flash') ?? []) {
      fn(
        {},
        {
          kind: 'login_success',
          providerId: 'workbuddy',
          edition: 'iOA',
          text: '✓ WorkBuddy 登录成功',
          message: '✓ WorkBuddy 登录成功',
          timestamp: Date.now(),
        },
      );
    }

    const successBanner = popover.querySelector('[data-agy-wb-login-status="success"]');
    expect(successBanner).toBeTruthy();
    expect(successBanner?.className).toContain('agy-hub-wb-login-status--success');
    expect(successBanner?.textContent).toContain('✓ WorkBuddy 登录成功（腾讯 iOA (iOA)）');

    // Auto-clears after 8s
    vi.advanceTimersByTime(8000);
    expect(popover.querySelector('[data-agy-wb-login-status]')).toBeNull();

    hub.destroy();
    dom.window.close();
  });
});
