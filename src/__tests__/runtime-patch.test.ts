import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { planRuntimePatch } from '../../scripts/runtime-patch.mjs';
import {
  legacySharedLsDefaults,
  legacySharedLsServer,
  sharedLs2413Defaults,
  sharedLs2413Server,
  sharedLsDefaults,
  sharedLsServer,
} from './fixtures/shared-ls-runtime';

const vendorMain = `
const electron_1 = require('electron');
const hostBridge = require('./hostBridgeServer');
electron_1.app.whenReady().then(() => hostBridge.start());
`;

const vendorServer = `
exports.startLanguageServer = startLanguageServer;
function startLanguageServer(port, csrf, options = {}) {
  const { headless, hostBridgeUrl, hostBridgeToken, wsl } = options;
  return new Promise((resolve) => {
    record('vendor-start');
    const args = ['--standalone', '--https_server_port', String(port), '--csrf_token', csrf,
      '--api_server_url', 'https://generativelanguage.googleapis.com',
      '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com', '--enable_sidecars'];
    if (hostBridgeUrl && hostBridgeToken) args.push('--host_bridge_url=' + hostBridgeUrl, '--host_bridge_token=' + hostBridgeToken);
    if (headless) args.push('--headless');
    if (wsl) args.push('--wsl-distro=' + wsl.distro, '--exit_on_stdin_close');
    resolve({ args, wsl });
  });
}
exports.setupLocalCertTrust = () => 'vendor certificate policy';
`;

const vendorPreload = `
const electron_1 = require('electron');
const storageAPI = { getItems: () => electron_1.ipcRenderer.invoke('storage:get-items') };
electron_1.contextBridge.exposeInMainWorld('nativeStorage', storageAPI);
electron_1.contextBridge.exposeInMainWorld('wsl', { getState: () => 'vendor WSL' });
electron_1.contextBridge.exposeInMainWorld('futureBridge', { newMethod: () => 'future vendor API' });
`;

// Deliberately reuse vendor lexical bindings; the appended preload must isolate them.
const customPreload = `
"use strict";
Object.defineProperty(exports, '__esModule', { value: true });
const electron_1 = require('electron');
const storageAPI = { getCustomModels: () => electron_1.ipcRenderer.invoke('models:get-custom-models') };
window.addEventListener('DOMContentLoaded', () => storageAPI.getCustomModels());
`;

// Synthetic 2.41.1 fixtures mirroring the extracted vendor shape: shared defaults
// moved to dist/lsDefaults.js and gain an optional HTTP port spread before CSRF.
const httpSpreadLine2411 =
  "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', String(opts.httpServerPort)] : []),";
const csrfSpreadLine2411 =
  "    ...(opts.csrfToken !== undefined ? ['--csrf_token', opts.csrfToken] : []),";
const sharedLs2411Defaults = `
"use strict";
// Every LS's base flags. No Electron imports: pure modules use this file.
Object.defineProperty(exports, "__esModule", { value: true });
exports.LS_CLOUD_CODE_ENDPOINT = exports.LS_API_SERVER_URL = void 0;
exports.baseLsArgs = baseLsArgs;
exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';
exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
function baseLsArgs(opts) {
  return [
    '--standalone',
    '--override_ide_name', 'antigravity',
    '--subclient_type', 'hub',
    '--override_ide_version', opts.ideVersion,
    '--override_user_agent_name', 'antigravity',
    '--https_server_port', String(opts.httpsServerPort),
${httpSpreadLine2411}
${csrfSpreadLine2411}
    '--app_data_dir', opts.appDataDir,
    '--api_server_url', exports.LS_API_SERVER_URL,
    '--cloud_code_endpoint', exports.LS_CLOUD_CODE_ENDPOINT,
  ];
}
`;

const sharedLs2411Server = `
const lsDefaults_1 = require('./lsDefaults');
exports.startLanguageServer = startLanguageServer;
async function startLanguageServer(port, csrf, options = {}) {
  const { headless, hostBridgeUrl, hostBridgeToken, wsl } = options;
  return new Promise((resolve) => {
    record('vendor-start');
    const args = [
      ...(0, lsDefaults_1.baseLsArgs)({
        ideVersion: '2.41.1',
        httpsServerPort: 0,
        httpServerPort: port,
        appDataDir: 'vendor-data',
      }),
      '--enable_sidecars',
    ];
    if (hostBridgeUrl && hostBridgeToken) args.push('--host_bridge_url=' + hostBridgeUrl, '--read_host_bridge_token_from_stdin');
    if (headless) args.push('--headless');
    if (wsl) args.push('--exit_on_stdin_close');
    resolve({ args, wsl });
  });
}
`;

function fixture(
  overrides: Record<string, string> = {},
  build = customPreload,
  contextBuild = '// context preload fixture',
  deepseekBuild = '// deepseek hud preload fixture',
) {
  const files: Record<string, string> = {
    'dist/main.js': vendorMain,
    'dist/languageServer.js': vendorServer,
    'dist/preload.js': vendorPreload,
    ...overrides,
  };
  const readVendor = vi.fn((name: string) => Buffer.from(files[name]));
  const readBuild = vi.fn((name: string) => {
    expect(['customPreload.js', 'contextUsagePreload.js', 'deepseekHudPreload.js']).toContain(name);
    if (name === 'customPreload.js') return Buffer.from(build);
    if (name === 'contextUsagePreload.js') return Buffer.from(contextBuild);
    return Buffer.from(deepseekBuild);
  });
  const plan = () => planRuntimePatch(readVendor, readBuild) as Map<string, Buffer>;
  return { files, readVendor, readBuild, plan };
}

function serverFixture(source = vendorServer, defaults?: string) {
  const patched = fixture({
    'dist/languageServer.js': source,
    ...(defaults === undefined ? {} : { 'dist/lsDefaults.js': defaults }),
  })
    .plan()
    .get('dist/languageServer.js')!
    .toString();
  const exports: Record<
    string,
    (...args: unknown[]) => Promise<{
      args: string[];
      wsl?: unknown;
      env?: Record<string, string>;
      stdin?: string;
    }>
  > = {};
  const record = vi.fn();
  const startProxy = vi.fn().mockResolvedValue(61001);
  const sharedExports = {};
  if (defaults !== undefined) runInNewContext(defaults, { exports: sharedExports });
  runInNewContext(patched, {
    exports,
    record,
    require: (name: string) => {
      if (name === './lsDefaults') return sharedExports;
      expect(name).toBe('./modelPatch/proxy');
      return { startProxy };
    },
  });
  return { exports, record, startProxy };
}

describe('vendor runtime adapter', () => {
  it('inspects shared defaults without evaluating vendor code or editing the shared module', () => {
    const defaults = `throw new Error('must not execute');\n${sharedLsDefaults}`;
    const f = fixture({ 'dist/languageServer.js': sharedLsServer, 'dist/lsDefaults.js': defaults });
    const plan = f.plan();
    expect(f.readVendor).toHaveBeenCalledWith('dist/lsDefaults.js');
    expect([...plan.keys()]).toEqual(['dist/main.js', 'dist/languageServer.js', 'dist/preload.js']);
    expect(plan.get('dist/languageServer.js')!.toString()).toContain('...(0, lsDefaults_1.baseLsArgs)(');
    expect(plan.get('dist/languageServer.js')!.toString()).not.toContain('async async');
  });

  it('routes shared-defaults startup through the proxy while preserving env and stdin authentication', async () => {
    const f = serverFixture(sharedLsServer, sharedLsDefaults);
    const result = await f.exports.startLanguageServer(60123, 'fixture-csrf', {
      headless: true,
      hostBridgeUrl: 'http://localhost:62000',
      hostBridgeToken: 'fixture-bridge-token',
    });
    for (const flag of ['--api_server_url', '--cloud_code_endpoint', '--inference_api_server_url']) {
      expect(result.args.filter((arg) => arg === flag)).toHaveLength(1);
      expect(result.args[result.args.indexOf(flag) + 1]).toBe('http://localhost:61001');
    }
    expect(result.args).toContain('--enable_sidecars');
    expect(result.args[result.args.indexOf('--https_server_port') + 1]).toBe('60123');
    expect(result.args).toContain('--headless');
    expect(result.args).toContain('--host_bridge_url=http://localhost:62000');
    expect(result.args).toContain('--read_host_bridge_token_from_stdin');
    expect(result.args).not.toContain('--csrf_token');
    expect(result.args.join(' ')).not.toContain('fixture-csrf');
    expect(result.args.join(' ')).not.toContain('fixture-bridge-token');
    expect(result.env).toEqual({ VENDOR_ENV: 'preserved', ANTIGRAVITY_SERVER_CSRF_TOKEN: 'fixture-csrf' });
    expect(result.stdin).toBe('fixture-bridge-token');
  });

  it('leaves shared vendor endpoints intact for WSL, including after a local launch', async () => {
    const f = serverFixture(sharedLsServer, sharedLsDefaults);
    await f.exports.startLanguageServer(60123, 'csrf');
    f.startProxy.mockClear();
    const wsl = { distro: 'Ubuntu' };
    const result = await f.exports.startLanguageServer(60123, 'csrf', { wsl });
    expect(f.startProxy).not.toHaveBeenCalled();
    expect(result.wsl).toBe(wsl);
    expect(result.args[result.args.indexOf('--api_server_url') + 1]).toBe('https://generativelanguage.googleapis.com');
    expect(result.args[result.args.indexOf('--cloud_code_endpoint') + 1]).toBe(
      'https://daily-cloudcode-pa.googleapis.com',
    );
    expect(result.args).not.toContain('--inference_api_server_url');
    expect(result.args).toContain('--exit_on_stdin_close');
  });

  // 2.32 and 2.33 pass the CSRF token through baseLsArgs as two plain entries (#56, #57).
  it('routes the 2.32/2.33 shared-defaults layout through the proxy once, keeping the vendor CSRF argument', async () => {
    const f = serverFixture(legacySharedLsServer, legacySharedLsDefaults);
    const result = await f.exports.startLanguageServer(60123, 'fixture-csrf', { headless: true });
    expect(f.startProxy).toHaveBeenCalledTimes(1);
    for (const flag of ['--api_server_url', '--cloud_code_endpoint', '--inference_api_server_url']) {
      expect(result.args.filter((arg) => arg === flag)).toHaveLength(1);
      expect(result.args[result.args.indexOf(flag) + 1]).toBe('http://localhost:61001');
    }
    expect(result.args[result.args.indexOf('--csrf_token') + 1]).toBe('fixture-csrf');
    expect(result.args[result.args.indexOf('--https_server_port') + 1]).toBe('60123');
    expect(result.args).toContain('--enable_sidecars');
    expect(result.args).toContain('--headless');
  });

  it('leaves the 2.32/2.33 vendor endpoints intact for WSL', async () => {
    const f = serverFixture(legacySharedLsServer, legacySharedLsDefaults);
    const result = await f.exports.startLanguageServer(60123, 'csrf', { wsl: { distro: 'Ubuntu' } });
    expect(f.startProxy).not.toHaveBeenCalled();
    expect(result.args[result.args.indexOf('--api_server_url') + 1]).toBe('https://generativelanguage.googleapis.com');
    expect(result.args[result.args.indexOf('--cloud_code_endpoint') + 1]).toBe(
      'https://daily-cloudcode-pa.googleapis.com',
    );
    expect(result.args).not.toContain('--inference_api_server_url');
  });

  it.each([
    ['an extra helper spread', legacySharedLsDefaults.replace("'--standalone'", '...otherArgs')],
    ['a CSRF flag that is really an endpoint', legacySharedLsDefaults.replace("'--csrf_token'", "'--api_server_url'")],
    [
      'an inference endpoint in the helper',
      legacySharedLsDefaults.replace("'--standalone'", "'--inference_api_server_url', 'https://other.example'"),
    ],
  ])('rejects the 2.32/2.33 layout with %s', (_name, defaults) => {
    expect(() =>
      fixture({ 'dist/languageServer.js': legacySharedLsServer, 'dist/lsDefaults.js': defaults }).plan(),
    ).toThrow(/UNSUPPORTED_RUNTIME/);
  });

  it('routes the 2.41.1 shared-defaults layout with the optional HTTP port spread through the proxy', async () => {
    const f = serverFixture(sharedLs2411Server, sharedLs2411Defaults);
    const result = await f.exports.startLanguageServer(60123, 'fixture-csrf', { headless: true });
    expect(f.startProxy).toHaveBeenCalledTimes(1);
    for (const flag of ['--api_server_url', '--cloud_code_endpoint', '--inference_api_server_url']) {
      expect(result.args.filter((arg) => arg === flag)).toHaveLength(1);
      expect(result.args[result.args.indexOf(flag) + 1]).toBe('http://localhost:61001');
    }
    expect(result.args[result.args.indexOf('--http_server_port') + 1]).toBe('60123');
    expect(result.args[result.args.indexOf('--https_server_port') + 1]).toBe('0');
    expect(result.args).toContain('--override_ide_name');
    expect(result.args).toContain('--enable_sidecars');
    expect(result.args).toContain('--headless');
  });

  it('leaves the 2.41.1 vendor endpoints intact for WSL while keeping the HTTP port spread', async () => {
    const f = serverFixture(sharedLs2411Server, sharedLs2411Defaults);
    const wsl = { distro: 'Ubuntu' };
    const result = await f.exports.startLanguageServer(60123, 'csrf', { wsl });
    expect(f.startProxy).not.toHaveBeenCalled();
    expect(result.wsl).toBe(wsl);
    expect(result.args[result.args.indexOf('--api_server_url') + 1]).toBe(
      'https://generativelanguage.googleapis.com',
    );
    expect(result.args[result.args.indexOf('--cloud_code_endpoint') + 1]).toBe(
      'https://daily-cloudcode-pa.googleapis.com',
    );
    expect(result.args[result.args.indexOf('--http_server_port') + 1]).toBe('60123');
    expect(result.args).not.toContain('--inference_api_server_url');
    expect(result.args).toContain('--exit_on_stdin_close');
  });

  it('routes the 2.41.3 shared-defaults layout with the optional HTTP port spread through the proxy', async () => {
    const f = serverFixture(sharedLs2413Server, sharedLs2413Defaults);
    const result = await f.exports.startLanguageServer(60123, 'fixture-csrf', { headless: true });
    expect(f.startProxy).toHaveBeenCalledTimes(1);
    for (const flag of ['--api_server_url', '--cloud_code_endpoint', '--inference_api_server_url']) {
      expect(result.args.filter((arg) => arg === flag)).toHaveLength(1);
      expect(result.args[result.args.indexOf(flag) + 1]).toBe('http://localhost:61001');
    }
    expect(result.args[result.args.indexOf('--http_server_port') + 1]).toBe('60123');
    expect(result.args[result.args.indexOf('--https_server_port') + 1]).toBe('0');
    expect(result.args[result.args.indexOf('--override_ide_version') + 1]).toBe('2.41.3');
    expect(result.args).toContain('--enable_sidecars');
    expect(result.args).toContain('--headless');
  });

  it('leaves the 2.41.3 vendor endpoints intact for WSL while keeping the HTTP port spread', async () => {
    const f = serverFixture(sharedLs2413Server, sharedLs2413Defaults);
    const wsl = { distro: 'Ubuntu' };
    const result = await f.exports.startLanguageServer(60123, 'csrf', { wsl });
    expect(f.startProxy).not.toHaveBeenCalled();
    expect(result.wsl).toBe(wsl);
    expect(result.args[result.args.indexOf('--api_server_url') + 1]).toBe(
      'https://generativelanguage.googleapis.com',
    );
    expect(result.args[result.args.indexOf('--cloud_code_endpoint') + 1]).toBe(
      'https://daily-cloudcode-pa.googleapis.com',
    );
    expect(result.args[result.args.indexOf('--http_server_port') + 1]).toBe('60123');
    expect(result.args).not.toContain('--inference_api_server_url');
    expect(result.args).toContain('--exit_on_stdin_close');
  });

  it('accepts the 2.41.1 optional flag spreads in either order', () => {
    const reversed = sharedLs2411Defaults
      .replace(httpSpreadLine2411, '__HTTP_PORT_SPREAD__')
      .replace(csrfSpreadLine2411, httpSpreadLine2411)
      .replace('__HTTP_PORT_SPREAD__', csrfSpreadLine2411);
    expect(reversed).not.toBe(sharedLs2411Defaults);
    for (const defaults of [sharedLs2411Defaults, reversed]) {
      expect(() =>
        fixture({ 'dist/languageServer.js': sharedLs2411Server, 'dist/lsDefaults.js': defaults }).plan(),
      ).not.toThrow();
    }
  });

  it('accepts benign optional flag spreads with same-key values and simple literals', () => {
    const extended = sharedLs2411Defaults.replace(
      csrfSpreadLine2411,
      csrfSpreadLine2411 +
        "\n    ...(opts.label !== undefined ? ['--label', opts.label, 'extra'] : [])," +
        "\n    ...(opts.verbose !== undefined ? ['--verbose'] : [])," +
        "\n    ...(opts.retryDelayMs !== undefined ? ['--retry_delay_ms', String(opts.retryDelayMs), 250] : [])," +
        "\n    ...(opts.hostTag !== undefined ? ['--host_tag', 'fixed-label'] : [])," +
        "\n    ...(opts.portCopy !== undefined ? ['--port_copy', opts.portCopy] : []),",
    );
    expect(() =>
      fixture({ 'dist/languageServer.js': sharedLs2411Server, 'dist/lsDefaults.js': extended }).plan(),
    ).not.toThrow();
  });

  it.each([
    ['an extra helper spread', sharedLs2411Defaults.replace(httpSpreadLine2411, '    ...otherArgs,')],
    [
      'a wrong condition operator',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort === undefined ? ['--http_server_port', String(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'a condition on another object',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(other.httpServerPort !== undefined ? ['--http_server_port', String(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'a computed condition property',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts['httpServerPort'] !== undefined ? ['--http_server_port', String(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'a non-empty false branch',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', String(opts.httpServerPort)] : ['--unexpected']),",
      ),
    ],
    [
      'a non-array false branch',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', String(opts.httpServerPort)] : undefined),",
      ),
    ],
    [
      'a non-array true branch',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? opts.args : []),",
      ),
    ],
    [
      'a non-string flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? [port, String(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'an api_server_url flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--api_server_url', 'https://evil.example'] : []),",
      ),
    ],
    [
      'a cloud_code_endpoint flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--cloud_code_endpoint', 'https://evil.example'] : []),",
      ),
    ],
    [
      'an inference_api_server_url flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--inference_api_server_url', 'https://evil.example'] : []),",
      ),
    ],
    [
      'a proxy flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--proxy_url', 'http://127.0.0.1:1'] : []),",
      ),
    ],
    [
      'a custom endpoint flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--custom_endpoint', 'https://evil.example'] : []),",
      ),
    ],
    [
      'an empty flag name',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--', String(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'a whitespace flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http server port', String(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'a flag without prefix',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['http_server_port', String(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'a value from another option key',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', String(opts.csrfToken)] : []),",
      ),
    ],
    [
      'a direct value from another option key',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', opts.other] : []),",
      ),
    ],
    [
      'an arbitrary call value',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', Number(opts.httpServerPort)] : []),",
      ),
    ],
    [
      'a String call with extra arguments',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', String(opts.httpServerPort, 10)] : []),",
      ),
    ],
    [
      'an identifier value',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', port] : []),",
      ),
    ],
    [
      'an array value',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', [opts.httpServerPort]] : []),",
      ),
    ],
    [
      'an object value',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', { port: opts.httpServerPort }] : []),",
      ),
    ],
    [
      'a spread value',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', ...opts.ports] : []),",
      ),
    ],
    [
      'too many values',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', String(opts.httpServerPort), 'a', 'b'] : []),",
      ),
    ],
    [
      'an arithmetic value',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--http_server_port', opts.httpServerPort + 1] : []),",
      ),
    ],
    [
      'a hyphenated API URL flag',
      sharedLs2411Defaults.replace(
        httpSpreadLine2411,
        "    ...(opts.httpServerPort !== undefined ? ['--api-server-url', 'https://evil.example'] : []),",
      ),
    ],
  ])('rejects the 2.41.1 layout with %s', (_name, defaults) => {
    expect(() =>
      fixture({ 'dist/languageServer.js': sharedLs2411Server, 'dist/lsDefaults.js': defaults }).plan(),
    ).toThrow(/UNSUPPORTED_RUNTIME/);
  });

  it('awaits the proxy and stops shared-defaults startup when the proxy fails', async () => {
    const f = serverFixture(sharedLsServer, sharedLsDefaults);
    const error = new Error('Port unavailable');
    f.startProxy.mockRejectedValue(error);
    await expect(f.exports.startLanguageServer(60123, 'csrf')).rejects.toBe(error);
    expect(f.record).not.toHaveBeenCalled();
  });

  it.each([
    [
      'wrong helper export',
      sharedLsServer,
      sharedLsDefaults.replace('exports.baseLsArgs = baseLsArgs', 'exports.baseLsArgs = otherHelper'),
    ],
    ['async helper', sharedLsServer, sharedLsDefaults.replace('function baseLsArgs', 'async function baseLsArgs')],
    ['reassigned endpoint', sharedLsServer, sharedLsDefaults + '\nexports.LS_API_SERVER_URL = getEndpoint();'],
    ['wrong import', sharedLsServer.replace("require('./lsDefaults')", "require('./other')"), sharedLsDefaults],
    ['wrong helper', sharedLsServer.replace('lsDefaults_1.baseLsArgs', 'lsDefaults_1.otherArgs'), sharedLsDefaults],
    ['second spread', sharedLsServer.replace("'--enable_sidecars'", '...otherArgs'), sharedLsDefaults],
    [
      'later endpoint override',
      sharedLsServer.replace("'--enable_sidecars'", "'--api_server_url', 'https://other.example'"),
      sharedLsDefaults,
    ],
    ['unknown helper spread', sharedLsServer, sharedLsDefaults.replace("'--standalone'", '...otherArgs')],
    ['changed optional flag', sharedLsServer, sharedLsDefaults.replace("'--csrf_token'", "'--api_server_url'")],
    ['missing endpoint', sharedLsServer, sharedLsDefaults.replace("'--cloud_code_endpoint'", "'--renamed'")],
    [
      'duplicate endpoint',
      sharedLsServer,
      sharedLsDefaults.replace("'--standalone'", "'--api_server_url', exports.LS_API_SERVER_URL"),
    ],
    [
      'HTTP endpoint',
      sharedLsServer,
      sharedLsDefaults.replace('https://generativelanguage.googleapis.com', 'http://other.example'),
    ],
    [
      'computed endpoint',
      sharedLsServer,
      sharedLsDefaults.replace("'https://generativelanguage.googleapis.com'", 'getEndpoint()'),
    ],
    [
      'unknown inference default',
      sharedLsServer,
      sharedLsDefaults.replace("'--standalone'", "'--inference_api_server_url', 'https://other.example'"),
    ],
  ])('rejects an unrecognized shared-defaults layout: %s', (_label, server, defaults) => {
    expect(() => fixture({ 'dist/languageServer.js': server, 'dist/lsDefaults.js': defaults }).plan()).toThrow(
      'UNSUPPORTED_RUNTIME',
    );
  });

  it('explains a missing shared defaults module', () => {
    expect(() => fixture({ 'dist/languageServer.js': sharedLsServer }).plan()).toThrow(
      'UNSUPPORTED_RUNTIME: dist/lsDefaults.js: cannot read required runtime file',
    );
  });

  it('plans only three vendor edits without evaluating code', () => {
    const f = fixture({ 'dist/main.js': `throw new Error('must not execute');\n${vendorMain}` });
    const patched = f.plan();
    expect([...patched.keys()]).toEqual(['dist/main.js', 'dist/languageServer.js', 'dist/preload.js']);
    expect([...patched.values()].every(Buffer.isBuffer)).toBe(true);
    expect(patched.get('dist/main.js')!.toString()).toContain("throw new Error('must not execute')");
    expect(patched.get('dist/languageServer.js')!.toString()).toContain(
      "exports.setupLocalCertTrust = () => 'vendor certificate policy'",
    );
  });

  it('installs the extension before the vendor ready handler and supplies the current port getter', () => {
    const calls: string[] = [];
    let port = 60111;
    let getPort: () => number;
    runInNewContext(fixture().plan().get('dist/main.js')!.toString(), {
      require: (name: string) =>
        ({
          electron: { app: { whenReady: () => ({ then: () => calls.push('vendor-ready') }) } },
          './hostBridgeServer': {},
          './modelPatch/desktop': {
            install: (getter: () => number) => {
              getPort = getter;
              calls.push('patch-install');
            },
          },
          './languageServer': { getLsPort: () => port },
        })[name],
    });
    expect(calls).toEqual(['patch-install', 'vendor-ready']);
    expect(getPort!()).toBe(60111);
    port = 60222;
    expect(getPort!()).toBe(60222);
  });

  it('awaits the local proxy before startup and retains host-bridge arguments', async () => {
    const f = serverFixture();
    let resolvePort: (port: number) => void;
    f.startProxy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePort = resolve;
        }),
    );
    const pending = f.exports.startLanguageServer(60123, 'csrf', {
      headless: true,
      hostBridgeUrl: 'http://localhost:62000',
      hostBridgeToken: 'bridge-token',
    });
    expect(f.record).not.toHaveBeenCalled();
    resolvePort!(61005);
    const { args } = await pending;
    for (const flag of ['--api_server_url', '--cloud_code_endpoint', '--inference_api_server_url']) {
      expect(args[args.indexOf(flag) + 1]).toBe('http://localhost:61005');
    }
    expect(args).toContain('--host_bridge_url=http://localhost:62000');
    expect(args).toContain('--host_bridge_token=bridge-token');
    expect(args).toContain('--headless');
  });

  it('preserves vendor WSL startup without starting or routing through the host proxy', async () => {
    const f = serverFixture();
    const wsl = { distro: 'Ubuntu', binaryPath: '/opt/vendor/language_server' };
    const result = await f.exports.startLanguageServer(60123, 'csrf', { wsl });
    expect(f.startProxy).not.toHaveBeenCalled();
    expect(result.wsl).toBe(wsl);
    expect(result.args[result.args.indexOf('--api_server_url') + 1]).toBe('https://generativelanguage.googleapis.com');
    expect(result.args[result.args.indexOf('--cloud_code_endpoint') + 1]).toBe(
      'https://daily-cloudcode-pa.googleapis.com',
    );
    expect(result.args).not.toContain('--inference_api_server_url');
    expect(result.args).toContain('--wsl-distro=Ubuntu');
    expect(result.args).toContain('--exit_on_stdin_close');
  });

  it('propagates a proxy startup failure before the language server starts', async () => {
    const f = serverFixture();
    const error = new Error('Port unavailable');
    f.startProxy.mockRejectedValue(error);
    await expect(f.exports.startLanguageServer(0, 'csrf')).rejects.toBe(error);
    expect(f.record).not.toHaveBeenCalled();
  });

  it('updates an existing inference endpoint once, preserving its vendor value in WSL mode', async () => {
    const f = serverFixture(
      vendorServer.replace("'--standalone'", "'--inference_api_server_url', 'https://inference.vendor.example'"),
    );
    const local = await f.exports.startLanguageServer(0, 'csrf');
    expect(local.args.filter((arg) => arg === '--inference_api_server_url')).toHaveLength(1);
    expect(local.args[local.args.indexOf('--inference_api_server_url') + 1]).toBe('http://localhost:61001');
    f.startProxy.mockClear();
    const remote = await f.exports.startLanguageServer(0, 'csrf', { wsl: { distro: 'Ubuntu' } });
    expect(remote.args[remote.args.indexOf('--inference_api_server_url') + 1]).toBe('https://inference.vendor.example');
    expect(f.startProxy).not.toHaveBeenCalled();
  });

  it('retains the legacy standalone headless argument', async () => {
    const source = vendorServer
      .replace('options = {}', 'headless')
      .replace(
        'const { headless, hostBridgeUrl, hostBridgeToken, wsl } = options;',
        'const hostBridgeUrl = undefined, hostBridgeToken = undefined, wsl = undefined;',
      );
    const f = serverFixture(source);
    const { args } = await f.exports.startLanguageServer(0, 'csrf', true);
    expect(f.startProxy).toHaveBeenCalledOnce();
    expect(args).toContain('--headless');
    expect(args[args.indexOf('--api_server_url') + 1]).toBe('http://localhost:61001');
  });

  it('preserves all vendor bridges and appends an isolated sandbox-compatible preload', () => {
    const source = fixture().plan().get('dist/preload.js')!.toString();
    expect(source.startsWith(vendorPreload)).toBe(true);
    const exposed: Record<string, Record<string, () => unknown>> = {};
    const invoke = vi.fn();
    let domReady: () => void;
    runInNewContext(source, {
      require: (name: string) => {
        expect(name).toBe('electron');
        return {
          ipcRenderer: { invoke },
          contextBridge: {
            exposeInMainWorld: (name: string, api: Record<string, () => unknown>) => {
              expect(exposed[name]).toBeUndefined();
              exposed[name] = api;
            },
          },
        };
      },
      window: {
        addEventListener: (_name: string, callback: () => void) => {
          domReady = callback;
        },
      },
    });
    expect(exposed.wsl.getState()).toBe('vendor WSL');
    expect(exposed.futureBridge.newMethod()).toBe('future vendor API');
    exposed.nativeStorage.getItems();
    expect(invoke).toHaveBeenLastCalledWith('storage:get-items');
    domReady!();
    expect(invoke).toHaveBeenLastCalledWith('models:get-custom-models');
  });

  it('loads the context preload in its own scope without replacing vendor APIs', () => {
    const calls: string[] = [];
    const context = `const electron_1 = require('electron'); electron_1.ipcRenderer.invoke('storage:get-chat-context-usage');`;
    const source = fixture({}, customPreload, context).plan().get('dist/preload.js')!.toString();
    const exposed: string[] = [];
    runInNewContext(source, {
      require: () => ({
        ipcRenderer: { invoke: (channel: string) => calls.push(channel) },
        contextBridge: { exposeInMainWorld: (name: string) => exposed.push(name) },
      }),
      window: { addEventListener: () => {} },
    });
    expect(calls).toContain('storage:get-chat-context-usage');
    expect(exposed).toEqual(['nativeStorage', 'wsl', 'futureBridge']);
  });

  it.each([
    "require('node:fs');",
    "require('electron').contextBridge.exposeInMainWorld('nativeStorage', {});",
    "import('./unvalidated.js');",
  ])('rejects unsafe context preload additions: %s', (context) => {
    expect(() => fixture({}, customPreload, context).plan()).toThrow('UNSUPPORTED_RUNTIME');
  });

  it.each([
    ['missing ready hook', 'dist/main.js', "require('electron');"],
    ['duplicate ready hook', 'dist/main.js', vendorMain + '\nelectron_1.app.whenReady();'],
    ['nested ready hook', 'dist/main.js', "const e = require('electron'); (() => e.app.whenReady())();"],
    ['missing startup function', 'dist/languageServer.js', 'exports.start = () => {};'],
    ['duplicate startup function', 'dist/languageServer.js', vendorServer + '\nfunction startLanguageServer() {}'],
    ['unknown startup signature', 'dist/languageServer.js', vendorServer.replace('options = {}', 'config = {}')],
    ['missing endpoint', 'dist/languageServer.js', vendorServer.replace('--api_server_url', '--renamed_url')],
    [
      'duplicate endpoint',
      'dist/languageServer.js',
      vendorServer.replace("'--standalone'", "'--api_server_url', 'https://duplicate.example'"),
    ],
    [
      'later endpoint override',
      'dist/languageServer.js',
      vendorServer.replace(
        'resolve({ args, wsl });',
        "args.push('--api_server_url', 'https://later.example'); resolve({ args, wsl });",
      ),
    ],
    ['spread args', 'dist/languageServer.js', vendorServer.replace("'--standalone'", '...otherArgs')],
    [
      'nonliteral endpoint',
      'dist/languageServer.js',
      vendorServer.replace("'https://generativelanguage.googleapis.com'", 'getEndpoint()'),
    ],
    ['invalid JavaScript', 'dist/preload.js', 'const = ;'],
  ])('fails closed on %s', (_label, name, source) => {
    expect(() => fixture({ [name]: source }).plan()).toThrow('UNSUPPORTED_RUNTIME');
  });

  it('rejects repeated patching instead of appending another extension', () => {
    const first = fixture().plan();
    const files = Object.fromEntries([...first].map(([name, data]) => [name, data.toString()]));
    expect(() => fixture(files).plan()).toThrow('already patched');
  });

  it.each(['dist/main.js', 'dist/languageServer.js', 'dist/preload.js'])(
    'explains a missing required vendor file: %s',
    (missing) => {
      const f = fixture();
      expect(() =>
        planRuntimePatch((name: string) => {
          if (name === missing) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
          return f.readVendor(name);
        }, f.readBuild),
      ).toThrow(
        new RegExp(`UNSUPPORTED_RUNTIME: ${missing.replaceAll('.', '\\.')}.*cannot read required runtime file`),
      );
    },
  );

  it.each([
    "require('./proxy');",
    "require('./modelPatch/desktop').install();",
    'session.defaultSession.webRequest.onBeforeRequest(() => {});',
    "session.defaultSession.webRequest['onBeforeRequest'](() => {});",
  ])('rejects conflicting or older runtime patches with clean reinstall guidance: %s', (conflict) => {
    expect(() => fixture({ 'dist/main.js': conflict + vendorMain }).plan()).toThrow('UNSUPPORTED_RUNTIME');
    expect(() => fixture({ 'dist/main.js': conflict + vendorMain }).plan()).toThrow('reinstall a clean vendor build');
  });

  it.each([
    "require('./customHelpers');",
    'require(someModule);',
    "require('electron').contextBridge.exposeInMainWorld('nativeStorage', {});",
    "import('./other.js');",
  ])('rejects a custom preload that breaks its isolated sandbox contract: %s', (source) => {
    expect(() => fixture({}, source).plan()).toThrow('UNSUPPORTED_RUNTIME');
  });
});
