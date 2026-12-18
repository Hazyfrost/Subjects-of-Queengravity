import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';
import {
  applyAutoAdapt,
  buildTaskXml,
  computeQuickSignature,
  ensureLaunchers,
  getAutoAdaptStatus,
  installAutoAdapt,
  parseAutoAdaptArgs,
  uninstallAutoAdapt,
  MAX_LOG_BYTES,
  TASK_NAME,
} from '../../scripts/auto-adapt.mjs';
import { fingerprint, stateDirectory } from '../../scripts/deploy.mjs';

vi.setConfig({ testTimeout: 30000 });

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'auto-adapt.mjs');
const roots: string[] = [];

function newRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-auto-adapt-test-'));
  roots.push(root);
  return root;
}

function put(filename: string, contents: string | Buffer) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, contents);
}

function sha(label: string) {
  return createHash('sha256').update(label).digest('hex');
}

function normKey(value: string) {
  return path.resolve(value).toLowerCase();
}

async function makeApp(root: string, version = '2.41.1') {
  const source = fs.mkdtempSync(path.join(root, 'vendor-'));
  put(path.join(source, 'package.json'), JSON.stringify({ version, main: 'dist/main.js' }));
  put(path.join(source, 'dist/main.js'), `// main ${version}\n`);
  put(path.join(source, 'dist/preload.js'), `// preload ${version}\n`);
  put(path.join(source, 'native/helper.dat'), `native ${version}\n`);
  const resources = path.join(root, `resources-${version}`);
  fs.mkdirSync(resources, { recursive: true });
  await asar.createPackageWithOptions(source, path.join(resources, 'app.asar'), { unpackDir: 'native' });
  put(path.join(resources, 'app.asar.unpacked/vendor-extra.dat'), `extra ${version}\n`);
  put(path.join(resources, 'bin/language_server.exe'), Buffer.from(`MZ\0vendor-language-server ${version}\0`));
  asar.uncache(path.join(resources, 'app.asar'));
  return resources;
}

function stateRecord(version: string, original: any, patched: any) {
  const slug =
    String(version)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 50) || 'unknown';
  const backupId = `v-${slug}-${createHash('sha256').update(JSON.stringify(original)).digest('hex').slice(0, 16)}`;
  return { schema: 2, version, backupId, original, patched };
}

function writeState(resources: string, stateHome: string, record: any) {
  const dir = stateDirectory(resources, { stateHome });
  fs.mkdirSync(dir, { recursive: true });
  put(path.join(dir, 'state.json'), JSON.stringify(record, null, 2));
  return dir;
}

function readAutoConfig(resources: string, stateHome: string) {
  const dir = stateDirectory(resources, { stateHome });
  return JSON.parse(fs.readFileSync(path.join(dir, 'auto-adapt.json'), 'utf8'));
}

function baseEnv(root: string) {
  return {
    ...process.env,
    APPDATA: path.join(root, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
    USERPROFILE: path.join(root, 'UserProfile'),
    USERNAME: 'AutoAdaptTester',
    USERDOMAIN: 'TESTDOMAIN',
    SystemRoot: 'C:\\Windows',
  };
}

type RunnerCall = { command: string; args: string[]; options: any };

function makeRunner(handler?: (command: string, args: string[], options: any, calls: RunnerCall[]) => any) {
  const calls: RunnerCall[] = [];
  const runner = (command: string, args: string[] = [], options: any = {}) => {
    calls.push({ command, args, options });
    const lower = String(command).toLowerCase();
    if (lower === 'tasklist' || lower === 'tasklist.exe') {
      return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\n', stderr: '' };
    }
    if (handler) return handler(command, args, options, calls);
    return { status: 0, stdout: '', stderr: '' };
  };
  return { runner, calls };
}

afterEach(() => {
  asar.uncacheAll();
  for (const root of roots.splice(0)) {
    const resolved = path.resolve(root);
    expect(path.dirname(resolved)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(resolved)).toMatch(/^antigravity-auto-adapt-test-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

describe('auto-adapt status and quick signature', () => {
  it('fast-path reports patched from quick signature without hashing or deploying', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.38.0');
    const stateHome = path.join(root, 'state-home');
    const original = { archive: sha('orig-archive'), unpacked: sha('orig-unpacked'), binary: sha('orig-binary') };
    const patched = { archive: sha('patched-archive'), unpacked: sha('patched-unpacked'), binary: sha('patched-binary') };
    const stateDir = writeState(resources, stateHome, stateRecord('2.38.0', original, patched));
    put(
      path.join(stateDir, 'auto-adapt.json'),
      JSON.stringify({ patchedVersion: '2.38.0', quickSignature: computeQuickSignature(resources) }),
    );
    const { runner, calls } = makeRunner((command) => {
      throw new Error(`unexpected command in fast path: ${command}`);
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const status = getAutoAdaptStatus(options);
    expect(status.status).toBe('patched');
    expect(status.condition).toBe('patched');
    expect(status.quickSignatureMatched).toBe(true);
    expect(status.version).toBe('2.38.0');

    const code = applyAutoAdapt({ ...options, quiet: true });
    expect(code).toBe(0);
    expect(calls.some((call) => call.command === process.execPath)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'auto-adapt.lock'))).toBe(false);
  });

  it('classifies same-version drift as changed and original restore as unpatched', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    const currentFingerprint = fingerprint(resources);
    const { runner } = makeRunner();
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };

    writeState(
      resources,
      stateHome,
      stateRecord(
        '2.41.1',
        { archive: sha('some-original'), unpacked: sha('some-original-unpacked'), binary: sha('some-binary') },
        { archive: sha('some-other'), unpacked: sha('some-other-unpacked'), binary: sha('some-binary') },
      ),
    );
    const changed = getAutoAdaptStatus(options);
    expect(changed.status).toBe('needs-adapt');
    expect(changed.condition).toBe('changed');
    expect(changed.reason).toContain('without a version change');

    writeState(resources, stateHome, stateRecord('2.41.1', currentFingerprint, { ...currentFingerprint, archive: sha('patched') }));
    const unpatched = getAutoAdaptStatus(options);
    expect(unpatched.status).toBe('needs-adapt');
    expect(unpatched.condition).toBe('unpatched');
  });

  it('detects an update, preserves --patch-language-server and persists quickSignature after success', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    const stateDir = writeState(
      resources,
      stateHome,
      stateRecord(
        '2.38.0',
        { archive: sha('238-orig-archive'), unpacked: sha('238-orig-unpacked'), binary: sha('238-orig-binary') },
        { archive: sha('238-patched-archive'), unpacked: sha('238-patched-unpacked'), binary: sha('238-patched-binary') },
      ),
    );
    put(
      path.join(stateDir, 'auto-adapt.json'),
      JSON.stringify({
        patchedVersion: '2.38.0',
        quickSignature: { archive: null, binary: null, unpacked: { present: false, digest: null, entries: 0, truncated: false } },
        patchLanguageServer: false,
      }),
    );
    const { runner, calls } = makeRunner((command) => {
      if (command === process.execPath) {
        const current = fingerprint(resources);
        writeState(resources, stateHome, stateRecord('2.41.1', current, current));
        return { status: 0, stdout: 'PATCH INSTALLED: standalone 2.41.1', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const status = getAutoAdaptStatus(options);
    expect(status.status).toBe('needs-adapt');
    expect(status.condition).toBe('update-detected');
    expect(status.installedVersion).toBe('2.41.1');
    expect(status.patchedVersion).toBe('2.38.0');

    const code = applyAutoAdapt({ ...options, quiet: true });
    expect(code).toBe(0);
    const deployCalls = calls.filter((call) => call.command === process.execPath);
    expect(deployCalls).toHaveLength(1);
    const deploy = deployCalls[0];
    expect(deploy.options.cwd).toBe(REPO);
    expect(deploy.options.encoding).toBe('utf8');
    expect(deploy.options.timeout).toBe(180000);
    expect(deploy.args.some((arg) => String(arg).endsWith(path.join('scripts', 'deploy.mjs')))).toBe(true);
    expect(deploy.args).toContain('--resources');
    expect(deploy.args).toContain(resources);
    expect(deploy.args).toContain('--patch-language-server');
    expect(deploy.args).not.toContain('--restore');
    expect(deploy.args).not.toContain('--skip-hub-setup');

    const config = readAutoConfig(resources, stateHome);
    expect(config.patchedVersion).toBe('2.41.1');
    expect(config.patchLanguageServer).toBe(true);
    expect(config.quickSignature).toEqual(computeQuickSignature(resources));
    expect(config.lastResult.status).toBe('patched');
    expect(config.lastError).toBeUndefined();
    expect(fs.existsSync(path.join(stateDir, 'auto-adapt.log'))).toBe(true);

    const after = getAutoAdaptStatus(options);
    expect(after.status).toBe('patched');
    expect(after.quickSignatureMatched).toBe(true);
  });
  it('re-patches a 2.41.3 update from a 2.41.1 patched state and keeps the language-server patch', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.3');
    const stateHome = path.join(root, 'state-home');
    const stateDir = writeState(
      resources,
      stateHome,
      stateRecord(
        '2.41.1',
        { archive: sha('2411-orig-archive'), unpacked: sha('2411-orig-unpacked'), binary: sha('2411-orig-binary') },
        { archive: sha('2411-patched-archive'), unpacked: sha('2411-patched-unpacked'), binary: sha('2411-patched-binary') },
      ),
    );
    put(
      path.join(stateDir, 'auto-adapt.json'),
      JSON.stringify({
        patchedVersion: '2.41.1',
        quickSignature: { archive: null, binary: null, unpacked: { present: false, digest: null, entries: 0, truncated: false } },
        patchLanguageServer: true,
      }),
    );
    const { runner, calls } = makeRunner((command) => {
      if (command === process.execPath) {
        const current = fingerprint(resources);
        writeState(resources, stateHome, stateRecord('2.41.3', current, current));
        return { status: 0, stdout: 'PATCH INSTALLED: standalone 2.41.3', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const status = getAutoAdaptStatus(options);
    expect(status.status).toBe('needs-adapt');
    expect(status.condition).toBe('update-detected');
    expect(status.installedVersion).toBe('2.41.3');
    expect(status.patchedVersion).toBe('2.41.1');

    const code = applyAutoAdapt({ ...options, quiet: true });
    expect(code).toBe(0);
    const deployCalls = calls.filter((call) => call.command === process.execPath);
    expect(deployCalls).toHaveLength(1);
    expect(deployCalls[0].args).toContain('--patch-language-server');
    expect(deployCalls[0].args).not.toContain('--restore');

    const config = readAutoConfig(resources, stateHome);
    expect(config.patchedVersion).toBe('2.41.3');
    expect(config.patchLanguageServer).toBe(true);
    expect(config.quickSignature).toEqual(computeQuickSignature(resources));
    expect(config.lastResult.status).toBe('patched');

    const after = getAutoAdaptStatus(options);
    expect(after.status).toBe('patched');
    expect(after.quickSignatureMatched).toBe(true);
  });
});

describe('auto-adapt apply behavior', () => {
  it('exits 10 without deploying when Antigravity is running and no wait-exit is given', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    let deployCalls = 0;
    const runner = (command: string, args: string[] = []) => {
      if (String(command).toLowerCase() === 'tasklist') {
        const filter = args.join(' ');
        const image = /language_server\.exe/i.test(filter) ? 'language_server.exe' : 'Antigravity.exe';
        return { status: 0, stdout: `${image} 4242 Console 1 123,456 K\n`, stderr: '' };
      }
      if (command === process.execPath) {
        deployCalls += 1;
        return { status: 0, stdout: 'PATCH INSTALLED', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const status = getAutoAdaptStatus(options);
    expect(status.status).toBe('app-running');
    expect(status.appRunning).toBe(true);
    expect(status.antigravityRunning).toBe(true);
    expect(status.condition).toBe('update-detected');

    const code = applyAutoAdapt({ ...options, quiet: true });
    expect(code).toBe(10);
    expect(deployCalls).toBe(0);
    const stateDir = stateDirectory(resources, { stateHome });
    expect(fs.existsSync(path.join(stateDir, 'auto-adapt.lock'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'auto-adapt.json'))).toBe(false);
    expect(fs.readFileSync(path.join(stateDir, 'auto-adapt.log'), 'utf8')).toContain('waiting-app-exit');
  });

  it('exits 10 on wait-exit timeout without deploying', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    let deployCalls = 0;
    const runner = (command: string, args: string[] = []) => {
      if (String(command).toLowerCase() === 'tasklist') {
        const image = /language_server\.exe/i.test(args.join(' ')) ? 'language_server.exe' : 'Antigravity.exe';
        return { status: 0, stdout: `${image} 777 Console 1 10,000 K\n`, stderr: '' };
      }
      if (command === process.execPath) deployCalls += 1;
      return { status: 0, stdout: '', stderr: '' };
    };
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const code = applyAutoAdapt({ ...options, quiet: true, waitExit: 0.05, pollIntervalMs: 5 });
    expect(code).toBe(10);
    expect(deployCalls).toBe(0);
    const stateDir = stateDirectory(resources, { stateHome });
    const log = fs.readFileSync(path.join(stateDir, 'auto-adapt.log'), 'utf8');
    expect(log).toContain('waiting-app-exit');
    expect(log).toContain('timeout');
    expect(fs.existsSync(path.join(stateDir, 'auto-adapt.lock'))).toBe(false);
  });

  it('patches after waiting for the app process to exit', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    let tasklistCalls = 0;
    let deployCalls = 0;
    const { runner, calls } = makeRunner((command, args) => {
      if (String(command).toLowerCase() === 'tasklist') {
        tasklistCalls += 1;
        if (tasklistCalls <= 3) {
          const image = /language_server\.exe/i.test(args.join(' ')) ? 'language_server.exe' : 'Antigravity.exe';
          return { status: 0, stdout: `${image} 555 Console 1 50,000 K\n`, stderr: '' };
        }
        return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\n', stderr: '' };
      }
      if (command === process.execPath) {
        deployCalls += 1;
        return { status: 0, stdout: 'PATCH INSTALLED: standalone 2.41.1', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const code = applyAutoAdapt({ ...options, quiet: true, waitExit: 1, pollIntervalMs: 5 });
    expect(code).toBe(0);
    expect(deployCalls).toBe(1);
    expect(calls.filter((call) => call.command === process.execPath)).toHaveLength(1);
  });

  it('exits 11, logs output and never marks patched when deploy fails', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    const stateDir = writeState(
      resources,
      stateHome,
      stateRecord(
        '2.38.0',
        { archive: sha('old-orig'), unpacked: sha('old-orig-u'), binary: sha('old-orig-b') },
        { archive: sha('old-patch'), unpacked: sha('old-patch-u'), binary: sha('old-patch-b') },
      ),
    );
    put(path.join(stateDir, 'auto-adapt.json'), JSON.stringify({ patchedVersion: '2.38.0', patchLanguageServer: true }));
    const { runner, calls } = makeRunner((command) => {
      if (command === process.execPath) {
        return {
          status: 1,
          stdout: '',
          stderr: 'UNSUPPORTED_RUNTIME: dist/lsDefaults.js: unrecognized spread in baseLsArgs\n',
        };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const code = applyAutoAdapt({ ...options, quiet: true });
    expect(code).toBe(11);
    expect(calls.some((call) => ['npm.cmd', 'npm'].includes(String(call.command).toLowerCase()))).toBe(false);

    const config = readAutoConfig(resources, stateHome);
    expect(config.patchedVersion).toBe('2.38.0');
    expect(config.quickSignature).toBeUndefined();
    expect(config.lastError.code).toBe('UNSUPPORTED_RUNTIME');
    expect(config.lastError.message).toContain('unrecognized spread in baseLsArgs');
    expect(config.lastResult.status).toBe('failed');
    const persistedState = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
    expect(persistedState.version).toBe('2.38.0');
    const log = fs.readFileSync(path.join(stateDir, 'auto-adapt.log'), 'utf8');
    expect(log).toContain('UNSUPPORTED_RUNTIME');
    expect(log).toContain('deploy exit=1');
    expect(log).toMatch(/\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(fs.existsSync(path.join(stateDir, 'auto-adapt.lock'))).toBe(false);
  });

  it('runs npm run build once and retries deploy once on BUILD_MISSING', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    let deployCalls = 0;
    const buildCalls: RunnerCall[] = [];
    const { runner } = makeRunner((command, args, options) => {
      if (command === process.execPath) {
        deployCalls += 1;
        if (deployCalls === 1) {
          return {
            status: 1,
            stdout: 'BUILD_MISSING: Missing compiled patch dist/desktop.js. Run npm ci and npm run build first.\n',
            stderr: '',
          };
        }
        const current = fingerprint(resources);
        writeState(resources, stateHome, stateRecord('2.41.1', current, current));
        return { status: 0, stdout: 'PATCH INSTALLED: standalone 2.41.1', stderr: '' };
      }
      if (['npm.cmd', 'npm'].includes(String(command).toLowerCase())) {
        buildCalls.push({ command, args, options });
        return { status: 0, stdout: 'build complete', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const code = applyAutoAdapt({ ...options, quiet: true });
    expect(code).toBe(0);
    expect(deployCalls).toBe(2);
    expect(buildCalls).toHaveLength(1);
    expect(buildCalls[0].args).toEqual(['run', 'build']);
    expect(buildCalls[0].options.cwd).toBe(REPO);
    const config = readAutoConfig(resources, stateHome);
    expect(config.patchedVersion).toBe('2.41.1');
    expect(config.quickSignature).toEqual(computeQuickSignature(resources));
    expect(config.lastResult.buildAttempted).toBe(true);
    const log = fs.readFileSync(path.join(stateDirectory(resources, { stateHome }), 'auto-adapt.log'), 'utf8');
    expect(log).toContain('deploy exit=1');
    expect(log).toContain('build exit=0');
    expect(log).toContain('deploy retry exit=0');
  });

  it('does not build on BUILD_MISSING when noBuild is set', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    let deployCalls = 0;
    const { runner, calls } = makeRunner((command) => {
      if (command === process.execPath) {
        deployCalls += 1;
        return { status: 1, stdout: '', stderr: 'BUILD_MISSING: Missing compiled patch\n' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    const code = applyAutoAdapt({ ...options, quiet: true, noBuild: true });
    expect(code).toBe(11);
    expect(deployCalls).toBe(1);
    expect(calls.some((call) => String(call.command).toLowerCase().startsWith('npm'))).toBe(false);
    const config = readAutoConfig(resources, stateHome);
    expect(config.lastError.code).toBe('BUILD_MISSING');
    expect(config.patchedVersion).toBeUndefined();
  });

  it('uses a single-flight lock, returns 12 when busy and removes stale locks', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    const stateDir = stateDirectory(resources, { stateHome });
    fs.mkdirSync(stateDir, { recursive: true });
    const lockPath = path.join(stateDir, 'auto-adapt.lock');
    fs.writeFileSync(lockPath, 'pid=999999\n');
    let deployCalls = 0;
    const { runner } = makeRunner((command) => {
      if (command === process.execPath) {
        deployCalls += 1;
        const current = fingerprint(resources);
        writeState(resources, stateHome, stateRecord('2.41.1', current, current));
        return { status: 0, stdout: 'PATCH INSTALLED: standalone 2.41.1', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };

    const busy = getAutoAdaptStatus(options);
    expect(busy.status).toBe('busy');
    expect(busy.busy).toBe(true);
    expect(applyAutoAdapt({ ...options, quiet: true })).toBe(12);
    expect(deployCalls).toBe(0);

    const stale = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(lockPath, stale, stale);
    const afterStale = getAutoAdaptStatus(options);
    expect(afterStale.status).toBe('needs-adapt');
    expect(afterStale.busy).toBe(false);
    expect(applyAutoAdapt({ ...options, quiet: true })).toBe(0);
    expect(deployCalls).toBe(1);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('keeps auto-adapt.log bounded and rotated when deploy output is huge', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    const huge = 'x'.repeat(MAX_LOG_BYTES + 4096);
    const { runner } = makeRunner((command) => {
      if (command === process.execPath) {
        return { status: 1, stdout: huge, stderr: 'UNSUPPORTED_RUNTIME: too big\n' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    const options = { resources, stateHome, runner, platform: 'win32', env: baseEnv(root) };
    expect(applyAutoAdapt({ ...options, quiet: true })).toBe(11);
    const stateDir = stateDirectory(resources, { stateHome });
    for (const name of ['auto-adapt.log', 'auto-adapt.log.1']) {
      const file = path.join(stateDir, name);
      if (fs.existsSync(file)) expect(fs.statSync(file).size).toBeLessThanOrEqual(MAX_LOG_BYTES);
    }
  });
});

describe('auto-adapt Windows triggers and install', () => {
  type Shortcut = {
    TargetPath: string;
    Arguments: string;
    IconLocation: string;
    WorkingDirectory: string;
    Description: string;
  };

  function setupShortcuts(root: string) {
    const env = baseEnv(root);
    const startMenu = path.join(
      env.APPDATA,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Antigravity.lnk',
    );
    const desktop = path.join(env.USERPROFILE, 'Desktop', 'Antigravity.lnk');
    put(startMenu, '');
    put(desktop, '');
    const exe = path.join(env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe');
    const state = new Map<string, Shortcut>([
      [
        normKey(startMenu),
        {
          TargetPath: exe,
          Arguments: '--profile "Work Profile" --flag',
          IconLocation: `${exe},0`,
          WorkingDirectory: 'C:\\Users\\tester',
          Description: 'Antigravity',
        },
      ],
      [
        normKey(desktop),
        {
          TargetPath: exe,
          Arguments: '',
          IconLocation: `${exe},0`,
          WorkingDirectory: 'C:\\Users\\tester',
          Description: 'Antigravity Desktop',
        },
      ],
    ]);
    return { env, startMenu, desktop, exe, state };
  }

  function setupInstallRunner(ctx: ReturnType<typeof setupShortcuts>) {
    const calls: RunnerCall[] = [];
    const xmls: string[] = [];
    let taskExists = false;
    let writeCount = 0;
    const runner = (command: string, args: string[] = [], options: any = {}) => {
      calls.push({ command, args, options });
      const lower = String(command).toLowerCase();
      if (lower === 'tasklist' || lower === 'tasklist.exe') {
        return { status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\n', stderr: '' };
      }
      if (lower === 'schtasks.exe' || lower === 'schtasks') {
        if (args.includes('/Create')) {
          const xmlPath = args[args.indexOf('/XML') + 1];
          const buffer = fs.readFileSync(xmlPath);
          const text =
            buffer[0] === 0xff && buffer[1] === 0xfe
              ? buffer.subarray(2).toString('utf16le')
              : buffer.toString('utf8');
          xmls.push(text);
          taskExists = true;
          return { status: 0, stdout: 'SUCCESS: The scheduled task was created.\n', stderr: '' };
        }
        if (args.includes('/Delete')) {
          if (!taskExists) {
            return { status: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.\n' };
          }
          taskExists = false;
          return { status: 0, stdout: 'SUCCESS: The scheduled task was deleted.\n', stderr: '' };
        }
      }
      if (lower === 'powershell.exe' || lower === 'powershell') {
        const script = args[args.length - 1] || '';
        const shortcutPath = options.env && options.env.SOQ_SHORTCUT;
        const key = normKey(shortcutPath || '');
        if (script.includes('$s.Save()')) {
          writeCount += 1;
          ctx.state.set(key, {
            TargetPath: options.env.SOQ_TARGET || '',
            Arguments: options.env.SOQ_ARGS || '',
            IconLocation: options.env.SOQ_ICON || '',
            WorkingDirectory: options.env.SOQ_WORKDIR || '',
            Description: options.env.SOQ_DESCRIPTION || '',
          });
          return { status: 0, stdout: '', stderr: '' };
        }
        const current = ctx.state.get(key);
        if (!current) return { status: 1, stdout: '', stderr: 'shortcut not found' };
        return { status: 0, stdout: JSON.stringify(current), stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    return {
      runner,
      calls,
      xmls,
      getWriteCount: () => writeCount,
      getTaskExists: () => taskExists,
    };
  }

  it('ships robust hidden VBS triggers without secrets', () => {
    const hidden = fs.readFileSync(path.join(REPO, 'scripts', 'auto-adapt-hidden.vbs'), 'utf8');
    const launcher = fs.readFileSync(path.join(REPO, 'scripts', 'launch-antigravity-hidden.vbs'), 'utf8');

    expect(hidden).toContain('WScript.ScriptFullName');
    expect(hidden).toContain('%ProgramFiles%');
    expect(hidden).toContain('node.exe');
    expect(hidden).toContain('auto-adapt.mjs');
    expect(hidden).toContain('--apply --quiet --scheduled');
    expect(hidden).toMatch(/shell\.Run\s+command,\s*0,\s*True/i);
    expect(hidden).toContain('QuoteArg');
    expect(hidden).toContain('Chr(34)');

    expect(launcher).toContain('WScript.ScriptFullName');
    expect(launcher).toContain('%ProgramFiles%');
    expect(launcher).toContain('--apply --quiet --from-launcher');
    expect(launcher).toContain('WScript.Arguments');
    expect(launcher).toContain('Antigravity.exe');
    expect(launcher).toMatch(/shell\.Run\s+launchCommand,\s*1,\s*False/i);
    expect(launcher).toContain('QuoteArg');

    for (const content of [hidden, launcher]) {
      expect(content).not.toMatch(/api[_-]?key\s*[:=]|secret\s*[:=]|password\s*[:=]|bearer\s+[a-z0-9]|sk-[a-zA-Z0-9]{8}/i);
    }
  });

  it('--install registers SOQ_AutoAdapt with Task XML, wraps shortcuts idempotently and uninstall restores only ours', async () => {
    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    writeState(
      resources,
      stateHome,
      stateRecord(
        '2.38.0',
        { archive: sha('i-orig-a'), unpacked: sha('i-orig-u'), binary: sha('i-orig-b') },
        { archive: sha('i-patch-a'), unpacked: sha('i-patch-u'), binary: sha('i-patch-b') },
      ),
    );
    const sc = setupShortcuts(root);
    const ctx = setupInstallRunner(sc);
    const base = {
      resources,
      stateHome,
      env: sc.env,
      runner: ctx.runner,
      platform: 'win32',
      quiet: true,
      tmpDir: path.join(root, 'tmp'),
    };

    expect(installAutoAdapt(base)).toBe(0);
    const createCall = ctx.calls.find(
      (call) => call.command === 'schtasks.exe' && call.args.includes('/Create'),
    );
    expect(createCall).toBeDefined();
    expect(createCall!.args.slice(0, 4)).toEqual(['/Create', '/TN', TASK_NAME, '/XML']);
    expect(createCall!.args[5]).toBe('/F');
    const xmlPath = createCall!.args[4];
    expect(fs.existsSync(xmlPath)).toBe(false);

    const xml = ctx.xmls[0];
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain('<Interval>PT2M</Interval>');
    expect(xml).not.toContain('<Duration>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<StartWhenAvailable>true</StartWhenAvailable>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    expect(xml).toContain('<ExecutionTimeLimit>PT1M</ExecutionTimeLimit>');
    expect(xml).toContain('<Command>wscript.exe</Command>');
    expect(xml).toContain('//B //Nologo');
    expect(xml).toContain('auto-adapt-hidden.vbs');
    expect(xml).toContain(`<WorkingDirectory>${REPO}</WorkingDirectory>`);
    expect(xml).toContain('TESTDOMAIN\\AutoAdaptTester');
    expect(buildTaskXml({ userId: 'TEST\\custom', env: sc.env })).toContain('<UserId>TEST\\custom</UserId>');

    const wrapperScript = path.join(REPO, 'scripts', 'launch-antigravity-hidden.vbs');
    const wscript = 'C:\\Windows\\System32\\wscript.exe'.toLowerCase();
    const startWrapped = sc.state.get(normKey(sc.startMenu))!;
    expect(startWrapped.TargetPath.toLowerCase()).toBe(wscript);
    expect(startWrapped.Arguments).toBe(`//B //Nologo "${wrapperScript}" --profile "Work Profile" --flag`);
    expect(startWrapped.IconLocation).toBe(`${sc.exe},0`);
    expect(startWrapped.WorkingDirectory).toBe('C:\\Users\\tester');
    expect(startWrapped.Description).toBe('Antigravity');
    const desktopWrapped = sc.state.get(normKey(sc.desktop))!;
    expect(desktopWrapped.TargetPath.toLowerCase()).toBe(wscript);
    expect(desktopWrapped.Arguments).toBe(`//B //Nologo "${wrapperScript}"`);

    const config = readAutoConfig(resources, stateHome);
    expect(config.launchers).toBe(true);
    expect(config.patchLanguageServer).toBe(true);
    expect(config.wrappedShortcuts).toHaveLength(2);
    const savedStart = config.wrappedShortcuts.find((item: any) => normKey(item.path) === normKey(sc.startMenu));
    expect(savedStart.targetPath).toBe(sc.exe);
    expect(savedStart.arguments).toBe('--profile "Work Profile" --flag');
    expect(ctx.getWriteCount()).toBe(2);

    // Idempotent second install: no shortcut rewrites, originals preserved.
    expect(installAutoAdapt(base)).toBe(0);
    expect(ctx.getWriteCount()).toBe(2);
    const configSecond = readAutoConfig(resources, stateHome);
    expect(configSecond.wrappedShortcuts).toHaveLength(2);
    expect(
      configSecond.wrappedShortcuts.find((item: any) => normKey(item.path) === normKey(sc.startMenu)).arguments,
    ).toBe('--profile "Work Profile" --flag');

    // ensureLaunchers updates the repo path in the wrapper args while preserving originals.
    const movedRepo = path.join(root, "Moved Repo's Copy");
    const ensured = ensureLaunchers({ ...base, repo: movedRepo });
    expect(ensured.launchers).toBe(true);
    expect(ensured.errors).toEqual([]);
    expect(ctx.getWriteCount()).toBe(4);
    const movedStart = sc.state.get(normKey(sc.startMenu))!;
    expect(movedStart.Arguments).toBe(
      `//B //Nologo "${path.join(movedRepo, 'scripts', 'launch-antigravity-hidden.vbs')}" --profile "Work Profile" --flag`,
    );
    const configMoved = readAutoConfig(resources, stateHome);
    expect(
      configMoved.wrappedShortcuts.find((item: any) => normKey(item.path) === normKey(sc.startMenu)).arguments,
    ).toBe('--profile "Work Profile" --flag');

    // Someone replaced the desktop shortcut with an unrelated target: uninstall must leave it alone.
    sc.state.set(normKey(sc.desktop), {
      TargetPath: 'C:\\Other\\notepad.exe',
      Arguments: '--keep',
      IconLocation: '',
      WorkingDirectory: 'C:\\Temp',
      Description: 'changed',
    });
    expect(uninstallAutoAdapt(base)).toBe(0);
    expect(ctx.getTaskExists()).toBe(false);
    const restoredStart = sc.state.get(normKey(sc.startMenu))!;
    expect(restoredStart.TargetPath).toBe(sc.exe);
    expect(restoredStart.Arguments).toBe('--profile "Work Profile" --flag');
    expect(restoredStart.IconLocation).toBe(`${sc.exe},0`);
    expect(restoredStart.WorkingDirectory).toBe('C:\\Users\\tester');
    const untouchedDesktop = sc.state.get(normKey(sc.desktop))!;
    expect(untouchedDesktop.TargetPath).toBe('C:\\Other\\notepad.exe');
    expect(untouchedDesktop.Arguments).toBe('--keep');
    const configAfter = readAutoConfig(resources, stateHome);
    expect(configAfter.launchers).toBe(false);
    expect(configAfter.wrappedShortcuts).toEqual([]);
    const stateDir = stateDirectory(resources, { stateHome });
    expect(fs.existsSync(path.join(stateDir, 'auto-adapt.log'))).toBe(true);

    // Absent task on uninstall is ignored.
    expect(uninstallAutoAdapt(base)).toBe(0);
  });
});

describe('auto-adapt CLI', () => {
  it('parses modes/options and rejects unknown arguments with usage exit code 1', () => {
    expect(parseAutoAdaptArgs([]).mode).toBe('apply');
    expect(parseAutoAdaptArgs(['--status', '--quiet', '--resources', 'C:\\x'])).toMatchObject({
      mode: 'status',
      quiet: true,
      resources: 'C:\\x',
    });
    expect(parseAutoAdaptArgs(['--apply', '--wait-exit', '30', '--no-build'])).toMatchObject({
      mode: 'apply',
      waitExit: 30,
      noBuild: true,
    });
    expect(parseAutoAdaptArgs(['--apply', '--skip-hub-setup', '--patch-language-server'])).toMatchObject({
      mode: 'apply',
      skipHubSetup: true,
      patchLanguageServer: true,
    });
    expect(() => parseAutoAdaptArgs(['--bogus'])).toThrow(/Unknown argument/);
    expect(() => parseAutoAdaptArgs(['--status', '--install'])).toThrow(/Conflicting modes/);
    expect(() => parseAutoAdaptArgs(['--wait-exit', 'abc'])).toThrow(/non-negative number/);
    const bad = spawnSync(process.execPath, [SCRIPT, '--bogus'], { cwd: REPO, encoding: 'utf8', timeout: 30000 });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Unknown argument');
  });

  it('--help and --status work without requiring a build', async () => {
    const help = spawnSync(process.execPath, [SCRIPT, '--help'], { cwd: REPO, encoding: 'utf8', timeout: 30000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: node scripts/auto-adapt.mjs');

    const root = newRoot();
    const resources = await makeApp(root, '2.41.1');
    const stateHome = path.join(root, 'state-home');
    const statusRun = spawnSync(process.execPath, [SCRIPT, '--status', '--resources', resources], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, ANTIGRAVITY_ADDON_STATE_DIR: stateHome },
    });
    expect([0, 10]).toContain(statusRun.status);
    expect(statusRun.stdout).toContain('auto-adapt status:');
    expect(`${statusRun.stdout}\n${statusRun.stderr}`).not.toContain('BUILD_MISSING');
  });
});
