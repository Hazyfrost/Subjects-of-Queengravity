/**
 * Contract UI v3.7 tests (§1–§3):
 *  - DPAPI / Electron safeStorage encryption into `apiKeyEnc` (`dpapi:<base64>`)
 *  - Legacy plaintext `apiKey` auto-migration + public snapshot masking
 *  - Standalone CLI detection guard (`../dist/codebuddy` verification)
 *  - WorkBuddy CN/Intl edition state, login URL routing & one-click CLI install
 *  - WorkBuddy HUD edition toggle, Install CLI button & IPC wiring
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

import {
  addProviderToConfigFile,
  ensureHubConfigFiles,
  getVisibleProviders,
  loadHubConfigs,
  resolveProviderApiKey,
  setSafeStorageProvider,
  updateProviderConfigInFile,
  type DpapiSafeStorageLike,
} from '../hub/config';
import { HubStateStore } from '../hub/stateStore';
import {
  WORKBUDDY_LOGIN_URLS,
  getProviderLoginUrl,
} from '../hub/iconResolver';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  launchWorkbuddySilentLogin,
  resolveCliBinary,
  unwrapWindowsCmdShim,
  type ResolvedCliBinary,
} from '../hub/drivers/cliSubagent';
import { isWorkbuddyAuthLoggedIn, reconcileWorkbuddyAuthForProfile } from '../hub/workbuddyProfiles';
import { renderCapabilityCard } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot, WorkbuddyV2Snapshot } from '../hud/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-v37-dpapi-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setSafeStorageProvider(null);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

/** Deterministic in-memory DPAPI stand-in for headless Vitest runs. */
function makeFakeSafeStorage(): DpapiSafeStorageLike {
  const prefix = 'DPAPI_BLOB:';
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`${prefix}${plain}`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      const raw = encrypted.toString('utf8');
      if (!raw.startsWith(prefix)) throw new Error('invalid dpapi payload');
      return raw.slice(prefix.length);
    },
  };
}

/* ------------------------------------------------------------------ */
/* §1 DPAPI encryption, zero plaintext on disk & auto-migration       */
/* ------------------------------------------------------------------ */

describe('§1 DPAPI credential storage', () => {
  it('encrypts apiKey into apiKeyEnc (dpapi:<base64>), never writes plaintext, and masks public snapshots', () => {
    setSafeStorageProvider(makeFakeSafeStorage());
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    ensureHubConfigFiles(hubDir);
    const providersPath = path.join(hubDir, 'providers.json');
    const secret = 'sk-deepseek-secret-v37-0001';

    updateProviderConfigInFile(hubDir, 'deepseek', {
      apiKey: secret,
      baseUrl: 'https://api.deepseek.com/v37',
    });

    const raw = fs.readFileSync(providersPath, 'utf8');
    expect(raw).not.toContain(secret);
    const persisted = JSON.parse(raw);
    const ds = persisted.providers.find((p: any) => p.id === 'deepseek');
    expect(ds.base_url).toBe('https://api.deepseek.com/v37');
    expect(ds.apiKey).toBeUndefined();
    expect(ds.api_key_ref ?? '').not.toContain('inline:');
    expect(ds.apiKeyEnc).toMatch(/^dpapi:[A-Za-z0-9+/=]+$/);

    const loaded = loadHubConfigs(hubDir);
    const loadedDs = loaded.providers.providers.find((p) => p.id === 'deepseek')!;
    expect(loadedDs.apiKey).toBeUndefined();
    expect(loadedDs.apiKeyEnc).toMatch(/^dpapi:/);
    expect(resolveProviderApiKey(loadedDs)).toBe(secret);

    const visible = getVisibleProviders(loaded.providers).find((p) => p.id === 'deepseek')!;
    expect(visible.hasApiKey).toBe(true);
    expect((visible as any).apiKey).toBeUndefined();
    expect((visible as any).apiKeyEnc).toBeUndefined();
    expect(JSON.stringify(visible)).not.toContain(secret);
    expect(JSON.stringify(visible)).not.toContain('dpapi:');

    // addProvider also encrypts and strips plaintext.
    const relaySecret = 'sk-relay-secret-v37-0002';
    addProviderToConfigFile(hubDir, {
      id: 'relay_v37',
      label: 'Relay V37',
      kind: 'api',
      baseUrl: 'https://relay-v37.example/v1',
      apiKey: relaySecret,
    });
    const rawAfterAdd = fs.readFileSync(providersPath, 'utf8');
    expect(rawAfterAdd).not.toContain(relaySecret);
    const persistedAfterAdd = JSON.parse(rawAfterAdd);
    const relay = persistedAfterAdd.providers.find((p: any) => p.id === 'relay_v37');
    expect(relay.apiKey).toBeUndefined();
    expect(relay.apiKeyEnc).toMatch(/^dpapi:/);
    const reloaded = loadHubConfigs(hubDir);
    expect(
      resolveProviderApiKey(reloaded.providers.providers.find((p) => p.id === 'relay_v37')!),
    ).toBe(relaySecret);

    // HubStateStore public snapshot exposes only hasApiKey, never key material.
    const store = new HubStateStore({ dataDir, watch: false });
    try {
      const snap = store.updateProviderConfig('deepseek', { apiKey: 'sk-store-secret-v37' });
      const snapJson = JSON.stringify(snap);
      expect(snapJson).not.toContain('sk-store-secret-v37');
      expect(snapJson).not.toContain('dpapi:');
      expect(snapJson).not.toContain('apiKeyEnc');
      expect(snap.providers.find((p) => p.id === 'deepseek')?.hasApiKey).toBe(true);
    } finally {
      store.dispose();
    }
  });

  it('auto-migrates legacy plaintext apiKey and inline api_key_ref on load when safeStorage is available', () => {
    setSafeStorageProvider(makeFakeSafeStorage());
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const providersPath = path.join(hubDir, 'providers.json');
    const legacyApiKey = 'legacy-plaintext-api-key-v37';
    const legacyInline = 'legacy-inline-api-key-v37';
    fs.writeFileSync(
      providersPath,
      JSON.stringify(
        {
          version: 1,
          providers: [
            {
              id: 'legacy_a',
              label: 'Legacy A',
              driver: 'api_agent',
              quota_driver: 'rate_limit',
              api_format: 'openai',
              base_url: 'https://a.example/v1',
              apiKey: legacyApiKey,
              category: 'relay',
              models: [{ id: 'a-model', context_window: 32768 }],
            },
            {
              id: 'legacy_b',
              label: 'Legacy B',
              driver: 'api_agent',
              quota_driver: 'rate_limit',
              api_format: 'openai',
              base_url: 'https://b.example/v1',
              api_key_ref: `inline:${legacyInline}`,
              category: 'relay',
              models: [{ id: 'b-model', context_window: 32768 }],
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const loaded = loadHubConfigs(hubDir);
    const a = loaded.providers.providers.find((p) => p.id === 'legacy_a')!;
    const b = loaded.providers.providers.find((p) => p.id === 'legacy_b')!;
    expect(a.apiKey).toBeUndefined();
    expect(a.apiKeyEnc).toMatch(/^dpapi:/);
    expect(a.api_key_ref).toBeUndefined();
    expect(resolveProviderApiKey(a)).toBe(legacyApiKey);
    expect(b.api_key_ref).toBeUndefined();
    expect(b.apiKeyEnc).toMatch(/^dpapi:/);
    expect(resolveProviderApiKey(b)).toBe(legacyInline);

    const rawDisk = fs.readFileSync(providersPath, 'utf8');
    expect(rawDisk).not.toContain(legacyApiKey);
    expect(rawDisk).not.toContain(legacyInline);
    expect(rawDisk).not.toContain('"apiKey"');
    expect(rawDisk).not.toContain('inline:');
    const persisted = JSON.parse(rawDisk);
    const persistedA = persisted.providers.find((p: any) => p.id === 'legacy_a');
    const persistedB = persisted.providers.find((p: any) => p.id === 'legacy_b');
    expect(persistedA.apiKey).toBeUndefined();
    expect(persistedA.apiKeyEnc).toMatch(/^dpapi:/);
    expect(persistedB.api_key_ref).toBeUndefined();
    expect(persistedB.apiKeyEnc).toMatch(/^dpapi:/);
  });

  it('falls back gracefully when safeStorage is unavailable in headless environments', () => {
    setSafeStorageProvider(null);
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    ensureHubConfigFiles(hubDir);
    const secret = 'headless-secret-v37';
    const res = updateProviderConfigInFile(hubDir, 'deepseek', { apiKey: secret });
    expect(res.provider.apiKey).toBeUndefined();
    expect(res.provider.apiKeyEnc).toBeUndefined();
    expect(resolveProviderApiKey(res.provider)).toBe(secret);
    const reloaded = loadHubConfigs(hubDir);
    expect(
      resolveProviderApiKey(reloaded.providers.providers.find((p) => p.id === 'deepseek')!),
    ).toBe(secret);
  });
});

/* ------------------------------------------------------------------ */
/* §2.1 Standalone CLI detection guard                                */
/* ------------------------------------------------------------------ */

function makeWinFs(files: string[], dirs: Record<string, string[]>) {
  const normalizedFiles = new Set(files.map((f) => path.win32.normalize(f)));
  const dirMap = new Map(
    Object.entries(dirs).map(([k, v]) => [path.win32.normalize(k), v]),
  );
  const existsSync = ((p: fs.PathLike) =>
    normalizedFiles.has(path.win32.normalize(String(p)))) as typeof fs.existsSync;
  const readdirSync = ((p: fs.PathLike) => {
    const entries = dirMap.get(path.win32.normalize(String(p)));
    if (!entries) {
      const err = new Error(`ENOENT: ${String(p)}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return entries;
  }) as typeof fs.readdirSync;
  const readFileSync = (() => '#!/usr/bin/env node\n') as unknown as typeof fs.readFileSync;
  return { existsSync, readdirSync, readFileSync };
}

describe('§2.1 standalone WorkBuddy CLI detection guard', () => {
  it('skips broken WorkBuddy Desktop asar stubs without ../dist/codebuddy', () => {
    const versionsDir = 'C:\\Program Files\\WorkBuddyAI\\versions';
    const stub = path.win32.join(
      versionsDir,
      '5.12.3',
      'resources',
      'app.asar.unpacked',
      'cli',
      'bin',
      'codebuddy',
    );
    const fsMock = makeWinFs([stub], { [versionsDir]: ['5.12.3'] });
    const resolved = resolveCliBinary({
      env: { PATH: 'C:\\empty', ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
      existsSync: fsMock.existsSync,
      readdirSync: fsMock.readdirSync,
      readFileSync: fsMock.readFileSync,
    });
    expect(resolved).toEqual({ available: false });
  });

  it('prefers standalone @tencent-ai/codebuddy-code when desktop stub is broken', () => {
    const versionsDir = 'C:\\Program Files\\WorkBuddyAI\\versions';
    const stub = path.win32.join(
      versionsDir,
      '5.12.3',
      'resources',
      'app.asar.unpacked',
      'cli',
      'bin',
      'codebuddy',
    );
    const npmBin = 'C:\\Users\\Test\\AppData\\Roaming\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy';
    const fsMock = makeWinFs([stub, npmBin], { [versionsDir]: ['5.12.3'] });
    const resolved = resolveCliBinary({
      env: {
        PATH: 'C:\\empty',
        ProgramFiles: 'C:\\Program Files',
        APPDATA: 'C:\\Users\\Test\\AppData\\Roaming',
      },
      platform: 'win32',
      existsSync: fsMock.existsSync,
      readdirSync: fsMock.readdirSync,
      readFileSync: fsMock.readFileSync,
    });
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('npm_global');
    expect(resolved.entryJs).toBe(npmBin);
  });

  it('accepts a desktop binary only when ../dist/codebuddy exists', () => {
    const versionsDir = 'C:\\Program Files\\WorkBuddyAI\\versions';
    const cliBase = path.win32.join(
      versionsDir,
      '5.12.3',
      'resources',
      'app.asar.unpacked',
      'cli',
    );
    const stub = path.win32.join(cliBase, 'bin', 'codebuddy');
    const dist = path.win32.join(cliBase, 'dist', 'codebuddy');
    const nodeOnPath = 'C:\\Tools\\node\\node.exe';
    const fsMock = makeWinFs([stub, dist, nodeOnPath], { [versionsDir]: ['5.12.3'] });
    const resolved = resolveCliBinary({
      env: { PATH: 'C:\\Tools\\node', ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
      existsSync: fsMock.existsSync,
      readdirSync: fsMock.readdirSync,
      readFileSync: fsMock.readFileSync,
    });
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('workbuddy_desktop');
    expect(resolved.entryJs).toBe(stub);
    expect(resolved.command).toBe(nodeOnPath);
  });

  it('skips broken desktop stub even when found on PATH', () => {
    const versionsDir = 'C:\\Program Files\\WorkBuddyAI\\versions';
    const stubBinDir = path.win32.join(
      versionsDir,
      '5.12.3',
      'resources',
      'app.asar.unpacked',
      'cli',
      'bin',
    );
    const stub = path.win32.join(stubBinDir, 'codebuddy');
    const fsMock = makeWinFs([stub], { [versionsDir]: ['5.12.3'] });
    const resolved = resolveCliBinary({
      env: { PATH: stubBinDir, ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
      existsSync: fsMock.existsSync,
      readdirSync: fsMock.readdirSync,
      readFileSync: fsMock.readFileSync,
    });
    expect(resolved).toEqual({ available: false });
  });

  it('unwraps Windows npm codebuddy.cmd shims (extensionless bin/codebuddy target) to entryJs + nodePath', () => {
    const binDir = 'C:\\Users\\Test\\AppData\\Roaming\\npm';
    const cmdShim = path.win32.join(binDir, 'codebuddy.cmd');
    const targetEntry = path.win32.join(
      binDir,
      'node_modules',
      '@tencent-ai',
      'codebuddy-code',
      'bin',
      'codebuddy',
    );
    const nodeOnPath = 'C:\\Tools\\node\\node.exe';
    const shimContent = [
      '@ECHO off',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*',
    ].join('\r\n');
    const normalizeWin = (p: fs.PathLike) => path.win32.normalize(String(p));
    const knownFiles = new Set([cmdShim, targetEntry, nodeOnPath].map((f) => normalizeWin(f)));
    const existsSync = ((p: fs.PathLike) => knownFiles.has(normalizeWin(p))) as typeof fs.existsSync;
    const readFileSync = ((p: fs.PathOrFileDescriptor) => {
      if (normalizeWin(p) === normalizeWin(cmdShim)) return shimContent;
      return '#!/usr/bin/env node\n';
    }) as typeof fs.readFileSync;

    const resolved = resolveCliBinary({
      env: { PATH: `${binDir};C:\\Tools\\node`, ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
      existsSync,
      readFileSync,
    });
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('path');
    expect(resolved.command).toBe(cmdShim);
    expect(resolved.entryJs).toBe(targetEntry);
    expect(resolved.nodePath).toBe(nodeOnPath);

    const unwrapped = unwrapWindowsCmdShim(cmdShim, {
      env: { PATH: 'C:\\Tools\\node' },
      platform: 'win32',
      existsSync,
      readFileSync,
    });
    expect(unwrapped).toMatchObject({ entryJs: targetEntry, nodePath: nodeOnPath });
    expect(
      unwrapWindowsCmdShim('C:\\bin\\missing.cmd', { platform: 'win32', existsSync: () => false }),
    ).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* §2.2/§2.3 CN/Intl edition, login routing, install IPC & HUD        */
/* ------------------------------------------------------------------ */

const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
const customIpcCompiled = ts.transpileModule(customIpcSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText;

function loadCustomIpc(opts: { cliBin?: ResolvedCliBinary; hub?: any } = {}) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const openExternal = vi.fn(async () => undefined);
  const spawnedChildren: Array<EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> }> = [];
  const spawn = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
      unref: vi.fn(),
    });
    spawnedChildren.push(child);
    return child;
  });
  const resolveCli = vi.fn(() => opts.cliBin ?? { available: false });
  const deps: Record<string, unknown> = {
    electron: {
      app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
      ipcMain: {
        handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
          handlers.set(channel, handler),
        on: () => undefined,
      },
      shell: { openExternal },
    },
    path,
    'node:path': path,
    'node:child_process': { spawn },
    './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
    './modelManagement': {
      createModelManager: () => ({ store: { list: () => [] }, get: () => [] }),
    },
    './modelActions': { createModelActions: () => ({}) },
    './hub/iconResolver': {
      createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
      getProviderLoginUrl,
    },
    './hub/drivers/cliSubagent': {
      launchWorkbuddySilentLogin,
      resolveCliBinary: resolveCli,
      resolveCodebuddyBinary: resolveCli,
    },
    './hub/workbuddyProfiles': {
      isWorkbuddyAuthLoggedIn,
      reconcileWorkbuddyAuthForProfile,
    },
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
  runInNewContext(customIpcCompiled, {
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
  const hub = opts.hub ?? {};
  moduleObj.exports.registerCustomModelHandlers(() => hub);
  const invoke = async (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    return handler({}, ...args);
  };
  return { invoke, spawn, spawnedChildren, openExternal, resolveCli };
}

describe('§2.2 WorkBuddy edition state & login URL routing', () => {
  it('defaults edition to cn, persists intl, and normalizes invalid editions', () => {
    expect(WORKBUDDY_LOGIN_URLS).toEqual({
      cn: 'https://www.codebuddy.cn/',
      intl: 'https://www.codebuddy.ai/',
      cloudhosted: 'https://www.codebuddy.cn/',
      selfhosted: 'https://www.codebuddy.cn/',
      iOA: 'https://www.codebuddy.cn/',
    });
    expect(getProviderLoginUrl('workbuddy')).toBe('https://www.codebuddy.cn/');
    expect(getProviderLoginUrl('workbuddy', 'cn')).toBe('https://www.codebuddy.cn/');
    expect(getProviderLoginUrl('workbuddy', 'cloudhosted')).toBe('https://www.codebuddy.cn/');
    expect(getProviderLoginUrl('workbuddy', 'selfhosted')).toBe('https://www.codebuddy.cn/');
    expect(getProviderLoginUrl('workbuddy', 'iOA')).toBe('https://www.codebuddy.cn/');
    expect(getProviderLoginUrl('workbuddy', 'intl')).toBe('https://www.codebuddy.ai/');

    const dataDir = makeTempDir();
    const store = new HubStateStore({ dataDir, watch: false });
    try {
      expect(store.getState().workbuddy.edition).toBe('cn');
      store.setWorkbuddyConfig({ edition: 'intl' });
      expect(store.getState().workbuddy.edition).toBe('intl');
      const persisted = JSON.parse(
        fs.readFileSync(path.join(dataDir, 'hub', 'hub-state.json'), 'utf8'),
      );
      expect(persisted.workbuddy.edition).toBe('intl');
    } finally {
      store.dispose();
    }

    const reloaded = new HubStateStore({ dataDir, watch: false });
    try {
      expect(reloaded.getState().workbuddy.edition).toBe('intl');
      reloaded.setWorkbuddyConfig({ edition: 'bogus' as any });
      expect(reloaded.getState().workbuddy.edition).toBe('cn');
    } finally {
      reloaded.dispose();
    }
  });

  it('hub:open-provider-login routes to the selected edition URL when CLI is missing', async () => {
    let edition: 'cn' | 'intl' = 'cn';
    const hub = {
      store: {
        getState: () => ({ workbuddy: { edition } }),
      },
      quota: {
        oauthCredits: { resetCredentialHealth: vi.fn(), healCredentialHealth: vi.fn() },
      },
      broadcastState: vi.fn(),
    };
    const fixture = loadCustomIpc({ cliBin: { available: false }, hub });

    const cnRes = await fixture.invoke('hub:open-provider-login', 'workbuddy');
    expect(cnRes).toEqual({
      ok: true,
      mode: 'browser_fallback',
      edition: 'cn',
      url: 'https://www.codebuddy.cn/',
    });
    expect(fixture.openExternal).toHaveBeenLastCalledWith('https://www.codebuddy.cn/');

    edition = 'intl';
    const intlStateRes = await fixture.invoke('hub:open-provider-login', 'workbuddy');
    expect(intlStateRes).toEqual({
      ok: true,
      mode: 'browser_fallback',
      edition: 'intl',
      url: 'https://www.codebuddy.ai/',
    });
    expect(fixture.openExternal).toHaveBeenLastCalledWith('https://www.codebuddy.ai/');

    edition = 'cn';
    const intlArgRes = await fixture.invoke('hub:open-provider-login', 'workbuddy', {
      edition: 'intl',
    });
    expect(intlArgRes).toEqual({
      ok: true,
      mode: 'browser_fallback',
      edition: 'intl',
      url: 'https://www.codebuddy.ai/',
    });
    expect(fixture.openExternal).toHaveBeenLastCalledWith('https://www.codebuddy.ai/');
  });

  it('hub:open-provider-login runs silent background CLI login with CN internal env and INTL spawn env keys absent', async () => {
    const cliScript = 'C:\\Users\\Test\\AppData\\Roaming\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy';
    const setWorkbuddyConfig = vi.fn();
    const hub = {
      store: { getState: () => ({ workbuddy: { edition: 'cn' } }), setWorkbuddyConfig },
      reprobeCli: vi.fn(() => ({ available: true, source: 'npm_global' })),
      broadcastState: vi.fn(),
      quota: {
        oauthCredits: { resetCredentialHealth: vi.fn(), healCredentialHealth: vi.fn() },
      },
    };
    const fixture = loadCustomIpc({
      cliBin: {
        available: true,
        command: 'C:\\Program Files\\nodejs\\node.exe',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryJs: cliScript,
        source: 'npm_global',
      },
      hub,
    });

    const intl = await fixture.invoke('hub:open-provider-login', {
      providerId: 'workbuddy',
      edition: 'intl',
    });
    expect(intl).toMatchObject({ ok: true, mode: 'cli_silent', edition: 'intl', script: cliScript });
    expect(setWorkbuddyConfig).toHaveBeenCalledWith({ edition: 'intl' });
    expect(fixture.openExternal).not.toHaveBeenCalled();
    expect(fixture.spawn).toHaveBeenCalledTimes(1);
    const [intlCmd, intlArgs, intlOpts] = fixture.spawn.mock.calls[0] as [string, string[], Record<string, any>];
    expect(intlCmd).toBe('C:\\Program Files\\nodejs\\node.exe');
    expect(intlArgs).toEqual([cliScript, '--acp']);
    expect(intlOpts.windowsHide).toBe(true);
    expect(intlOpts.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlOpts.env?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlOpts.env).not.toHaveProperty('CODEBUDDY_INTERNET_ENVIRONMENT');
    expect(intlOpts.env).not.toHaveProperty('CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT');
    fixture.spawnedChildren[0].stdout.write('Login successful\n');
    fixture.spawnedChildren[0].emit('close', 0);
    expect(hub.reprobeCli).toHaveBeenCalledTimes(1);

    const cn = await fixture.invoke('hub:open-provider-login', {
      providerId: 'workbuddy',
      edition: 'cn',
    });
    expect(cn).toMatchObject({ ok: true, mode: 'cli_silent', edition: 'cn', script: cliScript });
    const [, cnArgs, cnOpts] = fixture.spawn.mock.calls[1] as [string, string[], Record<string, any>];
    expect(cnArgs).toEqual([cliScript, '--acp']);
    expect(cnOpts.windowsHide).toBe(true);
    expect(cnOpts.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(cnOpts.env?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
  });

  it('hub:install-workbuddy-cli opens an interactive npm install terminal and re-probes CLI', async () => {
    const hub = {
      reprobeCli: vi.fn(() => ({ available: true, source: 'npm_global' })),
      broadcastState: vi.fn(),
    };
    const fixture = loadCustomIpc({ hub });
    const result = await fixture.invoke('hub:install-workbuddy-cli');
    expect(result).toMatchObject({ ok: true, success: true, launched: true });
    expect(fixture.spawn).toHaveBeenCalledTimes(1);
    const [cmd, args] = fixture.spawn.mock.calls[0] as [string, string[]];
    expect(cmd).toBe('cmd.exe');
    expect(args.join(' ')).toContain('npm install -g @tencent-ai/codebuddy-code');
    expect(hub.reprobeCli).toHaveBeenCalledTimes(1);
    expect(hub.broadcastState).toHaveBeenCalledWith(true);
  });
});

function makeHubSnapshot(opts: {
  edition?: 'cn' | 'intl';
  cliReady?: boolean;
  quotaStatus?: string;
} = {}): HubPublicSnapshot {
  const cliReady = opts.cliReady ?? false;
  return {
    version: 1,
    cliReady,
    tiers: {},
    providers: [
      {
        id: 'workbuddy',
        label: 'WorkBuddy',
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
        edition: opts.edition ?? 'cn',
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['workbuddy-default'],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: opts.quotaStatus
        ? {
            workbuddy: {
              providerId: 'workbuddy',
              driver: 'oauth_credits',
              status: opts.quotaStatus as any,
              source: 'unconfigured',
            },
          }
        : {},
      tasks: [],
      ui: { pinnedSlots: ['workbuddy'] },
    },
  };
}

function makeWorkbuddyV2Snapshot(cliInstalled: boolean): WorkbuddyV2Snapshot {
  return {
    success: true,
    cliReady: cliInstalled,
    models: null,
    quad: {
      version: 2,
      expiringSoonWindowHours: 48,
      todayUsage: {
        date: '2026-12-14',
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        estimatedCreditsSpent: 0,
      },
      checkin: { mode: 'manual_link' },
      credentialHealth: { status: cliInstalled ? 'healthy' : 'unknown', cliInstalled, consecutiveFailures: 0 },
      totalRemaining: 0,
      expiringSoonCredits: null,
      billableTokens: 0,
      cacheHitRate: 0,
      actionAlerts: [],
    },
  };
}

describe('§2.3 WorkBuddy HUD card & controls', () => {
  it('renders Install CLI alongside Login when CLI is missing and keeps edition selection modal-only (v3.10)', () => {
    const html = renderCapabilityCard({
      stats: null,
      snapshot: makeHubSnapshot({ edition: 'cn', cliReady: false }),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
    });
    expect(html).not.toContain('data-agy-hub-control="wb-edition"');
    expect(html).toContain('data-agy-hub-control="wb-install-cli"');
    expect(html).toContain('Install CLI');
    expect(html).toContain('Login \u2197');

    const connHtml = html.slice(html.lastIndexOf('agy-hub-connection-card'));
    expect(connHtml).toContain('CLI Missing');
    expect(connHtml).not.toContain('CN 中国版');
    expect(connHtml).not.toContain('Intl 国际版');
    expect(connHtml).toContain('data-agy-hub-control="wb-install-cli"');
    expect(connHtml).toContain('data-agy-hub-control="open-login" data-agy-hub-value="workbuddy"');
  });

  it('shows Install CLI when cliInstalled === false or quota status === cli_missing', () => {
    const installedFalse = renderCapabilityCard({
      stats: null,
      snapshot: makeHubSnapshot({ cliReady: true }),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
      workbuddySnapshot: makeWorkbuddyV2Snapshot(false),
    });
    expect(installedFalse).toContain('data-agy-hub-control="wb-install-cli"');
    expect(installedFalse).toContain('CLI Missing');

    const cliMissingStatus = renderCapabilityCard({
      stats: null,
      snapshot: makeHubSnapshot({ cliReady: false, quotaStatus: 'cli_missing' }),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
    });
    expect(cliMissingStatus).toContain('data-agy-hub-control="wb-install-cli"');
  });

  it('hides Install CLI when CLI is ready and tracks the selected intl edition on Login button', () => {
    const html = renderCapabilityCard({
      stats: null,
      snapshot: makeHubSnapshot({ edition: 'intl', cliReady: true }),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'workbuddy',
      workbuddySnapshot: makeWorkbuddyV2Snapshot(true),
    });
    expect(html).not.toContain('data-agy-hub-control="wb-install-cli"');
    expect(html).not.toContain('Install CLI');
    expect(html).not.toContain('data-agy-hub-control="wb-edition"');
    expect(html).toContain('data-agy-hub-edition="intl"');
  });

  it('wires Install CLI and modal-only Login edition through floatingHub IPC', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
    });
    const win = dom.window as unknown as Window & typeof globalThis;
    if (!win.matchMedia) {
      win.matchMedia = (() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof win.matchMedia;
    }
    const baseSnap = makeHubSnapshot({ edition: 'cn', cliReady: false });
    const mockStats = {
      success: true,
      configured: true,
      balance: null,
      lastRequest: null,
      session: {
        inputTokens: 0,
        outputTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        requests: 0,
      },
      today: {
        inputTokens: 0,
        outputTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        requests: 0,
      },
      recent: [],
      sessionEffort: null,
    };
    const invoked: Array<{ channel: string; args: unknown[] }> = [];
    const ipc = {
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args });
        if (channel === 'hub:get-state') return baseSnap;
        if (channel === 'deepseek:get-stats') return mockStats;
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };

    const hub = createFloatingHub({ ipc, document: dom.window.document, window: win });
    hub.setStats(mockStats);
    hub.setSnapshot(baseSnap);

    const popover = hub.popover!;
    const wbDockBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy"]',
    );
    expect(wbDockBtn).toBeTruthy();
    wbDockBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    expect(popover.querySelector('[data-agy-hub-control="wb-edition"]')).toBeNull();

    const installBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="wb-install-cli"]',
    );
    expect(installBtn).toBeTruthy();
    installBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(invoked).toContainEqual({
      channel: 'hub:install-workbuddy-cli',
      args: [],
    });

    const loginBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]',
    );
    expect(loginBtn).toBeTruthy();
    loginBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    const cnRegionBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="wb-login-region"][data-agy-hub-value="cn"]',
    );
    expect(cnRegionBtn).toBeTruthy();
    cnRegionBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: 'workbuddy', edition: 'cn' }],
    });

    // Opening the region picker modal again and choosing intl passes edition: 'intl'.
    const loginIntlBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]',
    );
    expect(loginIntlBtn).toBeTruthy();
    loginIntlBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    const intlRegionBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="wb-login-region"][data-agy-hub-value="intl"]',
    );
    expect(intlRegionBtn).toBeTruthy();
    intlRegionBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: 'workbuddy', edition: 'intl' }],
    });

    hub.destroy();
    dom.window.close();
  });
});
