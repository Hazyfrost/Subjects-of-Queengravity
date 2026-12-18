import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createModelManager } from '../modelManagement';
import { createModelActions } from '../modelActions';
import * as path from 'node:path';
import * as deepseekMonitor from '../proxy/deepseekMonitor';
import { runInNewContext } from 'node:vm';
import { isWorkbuddyAuthLoggedIn, reconcileWorkbuddyAuthForProfile } from '../hub/workbuddyProfiles';
import ts from 'typescript';

const fixtureHomes: string[] = [];
afterEach(() => {
  for (const home of fixtureHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Handler = (...args: unknown[]) => unknown;

// Execute the production CommonJS addon modules with an explicit Electron boundary.
// No app, shell or network operation runs here; model files use isolated temporary homes.
const compiled = new Map(
  ['customIpc', 'customPreload', 'contextUsagePreload'].map((name) => [
    name,
    ts.transpileModule(readFileSync(path.resolve('src', `${name}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    }).outputText,
  ]),
);

function loadModule(name: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  const module = { exports: {} as Record<string, Handler> };
  runInNewContext(compiled.get(name)!, {
    module,
    exports: module.exports,
    require: (id: string) => {
      if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected dependency: ${id}`);
      return dependencies[id];
    },
    process,
    console,
    URL,
    ...globals,
  });
  return module.exports;
}

function createFixture() {
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Set<Handler>>();
  const exposed: Record<string, Record<string, Handler>> = {};
  const stat = vi.fn();
  const homePath = mkdtempSync(path.join(tmpdir(), 'antigravity-ipc-'));
  fixtureHomes.push(homePath);
  let savedModels = '{"models":[]}';
  const readFile = vi.fn(async () => savedModels);
  const writeFile = vi.fn(async (_filename: string, contents: string) => {
    savedModels = contents;
  });
  const mkdir = vi.fn();
  const showOpenDialog = vi.fn();
  const showItemInFolder = vi.fn();
  let responseStatus = 200;
  const request = vi.fn((_options: unknown, onResponse: (response: unknown) => void) => ({
    setTimeout: vi.fn(),
    on: vi.fn(),
    end: () => onResponse({ statusCode: responseStatus, resume: vi.fn() }),
  }));
  const idePath = path.resolve('fixture', 'Antigravity IDE');
  const send = vi.fn((channel: string, ...args: unknown[]) => {
    for (const callback of listeners.get(channel) || []) callback({}, ...args);
  });
  const electron = {
    app: { isPackaged: false, getPath: () => homePath },
    BrowserWindow: { getAllWindows: () => [{ webContents: { send } }] },
    dialog: { showOpenDialog },
    shell: { showItemInFolder, openExternal: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
      on: (channel: string, callback: Handler) => {
        if (!listeners.has(channel)) listeners.set(channel, new Set());
        listeners.get(channel)!.add(callback);
      },
    },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`No handler registered for ${channel}`);
        return handler({}, ...args);
      },
      on: (channel: string, callback: Handler) => {
        if (!listeners.has(channel)) listeners.set(channel, new Set());
        listeners.get(channel)!.add(callback);
      },
      removeListener: (channel: string, callback: Handler) => listeners.get(channel)?.delete(callback),
    },
    contextBridge: {
      exposeInMainWorld: (name: string, api: Record<string, Handler>) => {
        exposed[name] = api;
      },
    },
    webFrame: {},
  };
  const dependencies = {
    electron,
    path,
    'node:path': path,
    './modelManagement': { createModelManager },
    './modelActions': { createModelActions },
    child_process: {},
    'node:child_process': { spawn: vi.fn(() => ({ unref: vi.fn() })) },
    './hub/drivers/cliSubagent': {
      resolveCliBinary: () => ({ available: false }),
      resolveCodebuddyBinary: () => ({ available: false }),
    },
    './hub/workbuddyProfiles': {
      isWorkbuddyAuthLoggedIn,
      reconcileWorkbuddyAuthForProfile,
    },
    'electron-updater': { autoUpdater: {} },
    'electron-log/main': {},
    'fs/promises': { stat, readFile, writeFile, mkdir },
    http: { request },
    https: { request },
    './cryptoStore': {
      encryptString: (value: string) => `encrypted:${value}`,
      decryptString: (value: string) => value.replace(/^encrypted:/, ''),
    },
    './proxy/deepseekMonitor': deepseekMonitor,
    './hub/iconResolver': {
      createIconResolver: () => ({ resolve: async () => null, clearCache: () => {} }),
      getProviderLoginUrl: () => undefined,
    },
  };
  const customIpc = loadModule('customIpc', dependencies);
  customIpc.registerCustomModelHandlers();
  const globals = { window: { addEventListener: vi.fn() } };
  loadModule('customPreload', dependencies, globals);
  loadModule('contextUsagePreload', dependencies, globals);
  return {
    handlers,
    invoke: electron.ipcRenderer.invoke,
    readFile,
    writeFile,
    mkdir,
    homePath,
    exposed,
    stat,
    showOpenDialog,
    showItemInFolder,
    idePath,
    send,
    request,
    setResponseStatus: (status: number) => {
      responseStatus = status;
    },
  };
}

describe('standalone custom model addon', () => {
  it('registers only addon storage channels and exposes no replacement renderer APIs', () => {
    const fixture = createFixture();
    expect([...fixture.handlers.keys()]).toEqual([
      'storage:get-custom-models',
      'storage:save-custom-model',
      'storage:delete-custom-model',
      'storage:test-model-connection',
      'storage:test-model-generation',
      'storage:create-effort-variants',
      'storage:get-provider-presets',
      'storage:discover-models',
      'storage:discover-local',
      'storage:export-custom-models',
      'storage:import-custom-models',
      'storage:get-gateway',
      'storage:save-gateway',
      'storage:test-gateway',
      'storage:import-gateway-models',
      'storage:open-gateway-dashboard',
      'storage:google-login',
      'storage:google-login-cancel',
      'storage:google-test-account',
      'storage:google-account-prepare',
      'storage:google-pool-status',
      'storage:google-link-account',
      'storage:google-select-account',
      'storage:google-remove-account',
      'storage:get-diagnostics',
      'storage:clear-diagnostics',
      'storage:get-chat-context-usage',
      'deepseek:get-stats',
      'deepseek:refresh-balance',
      'deepseek:reset-session',
      'deepseek:set-effort',
      'deepseek:set-orchestrator-effort',
      'deepseek:set-subagent-effort',
      'deepseek:get-subagent-config',
      'deepseek:set-subagent-model',
      'hub:get-state',
      'hub:set-routing',
      'hub:set-workbuddy',
      'hub:set-provider-setting',
      'hub:set-pinned-slots',
      'hub:refresh-quota',
      'hub:reload-config',
      'hub:abort-task',
      'hub:get-analytics',
      'hub:abort-activity',
      'hub:recover-activity',
      'hub:set-active-subagent',
      'hub:set-subagent-override',
      'hub:get-icon',
      'hub:set-provider-disabled',
      'hub:set-provider-priority',
      'hub:update-provider-config',
      'hub:add-provider',
      'hub:open-provider-login',
      'hub:install-workbuddy-cli',
      'hub:reconcile-workbuddy-credits',
      'hub:workbuddy-snapshot',
      'hub:workbuddy-action',
    ]);
    expect(fixture.exposed).toEqual({});
  });

  it('registers the provider config update/add IPC channels', async () => {
    const fixture = createFixture();
    await expect(
      fixture.invoke('hub:update-provider-config', 'deepseek', { apiKey: 'test-credential' }),
    ).resolves.toMatchObject({ success: false, error: 'Hub runtime not initialized' });
    await expect(
      fixture.invoke('hub:add-provider', {
        label: 'Relay',
        kind: 'api',
        baseUrl: 'https://relay.example/v1',
      }),
    ).resolves.toMatchObject({ success: false, error: 'Hub runtime not initialized' });
  });

  it('persists, masks, edits and deletes models using the existing configuration location', async () => {
    const fixture = createFixture();
    const model = {
      name: 'models/my-model',
      displayName: 'My model',
      provider: 'openai',
      apiUrl: 'https://provider.example/v1',
      apiKey: 'secret-long-api-key',
      externalModelName: 'provider-model',
    };
    await expect(fixture.invoke('storage:save-custom-model', { ...model })).resolves.toEqual({ success: true });
    const filename = path.join(fixture.homePath, '.gemini', 'antigravity', 'custom_models.json');
    const persisted = JSON.parse(readFileSync(filename, 'utf8'));
    expect(persisted.models).toEqual([{ ...model, apiKey: 'encrypted:secret-long-api-key', encrypted: true }]);

    const models = (await fixture.invoke('storage:get-custom-models')) as Array<typeof model>;
    expect(models[0].apiKey).toBe('********');
    await fixture.invoke('storage:save-custom-model', { ...models[0], displayName: 'Renamed model' });
    const edited = JSON.parse(readFileSync(filename, 'utf8'));
    expect(edited.models).toHaveLength(1);
    expect(edited.models[0]).toMatchObject({
      displayName: 'Renamed model',
      apiKey: 'encrypted:secret-long-api-key',
      encrypted: true,
    });

    await expect(fixture.invoke('storage:delete-custom-model', model.name)).resolves.toEqual({ success: true });
    await expect(fixture.invoke('storage:get-custom-models')).resolves.toEqual([]);
  });

  it('keeps provider connectivity failures available through its own IPC handler', async () => {
    const fixture = createFixture();

    await expect(
      fixture.invoke('storage:test-model-connection', {
        apiUrl: 'file:///not-an-api',
        provider: 'openai',
      }),
    ).resolves.toMatchObject({ success: false, error: expect.stringContaining('HTTP(S)') });
  });
});
