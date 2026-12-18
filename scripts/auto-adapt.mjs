#!/usr/bin/env node
// Automatic post-update orchestrator for the Antigravity runtime patch.
// Dependency-free ESM: Node builtins + the existing deploy.mjs exports only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resolveResources,
  stateDirectory,
  fingerprint,
  inspectArchive,
  readDeployState,
} from './deploy.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SCRIPT_PATH), '..');
const DEPLOY_SCRIPT = path.join(REPO, 'scripts', 'deploy.mjs');

export const TASK_NAME = 'SOQ_AutoAdapt';
export const CONFIG_NAME = 'auto-adapt.json';
export const LOG_NAME = 'auto-adapt.log';
export const LOCK_NAME = 'auto-adapt.lock';
export const MAX_LOG_BYTES = 256 * 1024;
export const STALE_LOCK_MS = 10 * 60 * 1000;
export const UNPACKED_WALK_LIMIT = 20000;
export const UNPACKED_DEPTH_LIMIT = 16;
export const EXIT_CODES = Object.freeze({
  OK: 0,
  USAGE: 1,
  WAIT: 10,
  FAILED: 11,
  BUSY: 12,
});

const EXIT = EXIT_CODES;

const HELP_TEXT = `Usage: node scripts/auto-adapt.mjs [mode] [options]

Modes:
  --apply            Patch after an Antigravity update (default mode)
  --check            Read-only quick check; exit 0 when patched, 10 when patching is needed
  --status           Show detailed auto-adapt status
  --install          Register SOQ_AutoAdapt scheduled task and wrap Antigravity shortcuts
  --uninstall        Remove SOQ_AutoAdapt task and restore our wrapped shortcuts

Options:
  --resources PATH   Antigravity resources directory (app.asar location)
  --wait-exit N      When --apply and Antigravity is running, wait up to N seconds
  --quiet            Suppress stdout output (fatal errors still go to stderr)
  --no-build          Do not run npm run build once on BUILD_MISSING
  --from-launcher    Invoked by launch-antigravity-hidden.vbs
  --scheduled        Invoked by the scheduled task
  --skip-hub-setup   Pass --skip-hub-setup through to scripts/deploy.mjs
  --patch-language-server  Force --patch-language-server for scripts/deploy.mjs
  --help, -h         Show this help

Exit codes: 0 ok/patched, 1 usage, 10 waiting for app exit, 11 apply failed, 12 busy.`;

// ---------------------------------------------------------------------------
// Small generic helpers
// ---------------------------------------------------------------------------

function usageError(message) {
  const error = new Error(message);
  error.code = 'USAGE';
  return error;
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function safeStat(filename) {
  try {
    return fs.statSync(filename);
  } catch {
    return null;
  }
}

function safeLstat(filename) {
  try {
    return fs.lstatSync(filename);
  } catch {
    return null;
  }
}

function errorMessage(error) {
  return error && error.message ? String(error.message) : String(error);
}

function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    const buffer = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buffer), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Last-resort fallback when Atomics.wait is unavailable.
    }
  }
}

function repoPaths(options = {}) {
  const repo = path.resolve(options.repo || REPO);
  return {
    repo,
    deployScript: path.join(repo, 'scripts', 'deploy.mjs'),
    hiddenScript: path.join(repo, 'scripts', 'auto-adapt-hidden.vbs'),
    launcherScript: path.join(repo, 'scripts', 'launch-antigravity-hidden.vbs'),
  };
}

function envOf(options = {}) {
  return options.env || process.env;
}

function platformOf(options = {}) {
  return options.platform || process.platform;
}

// ---------------------------------------------------------------------------
// Config, log and lock storage
// ---------------------------------------------------------------------------

function configPath(stateDir) {
  return path.join(stateDir, CONFIG_NAME);
}

function readConfig(stateDir) {
  try {
    const raw = fs.readFileSync(configPath(stateDir), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error && error.code === 'ENOENT') return {};
    return {};
  }
}

function saveConfig(stateDir, config) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = configPath(stateDir);
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n');
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function saveConfigSafe(stateDir, config) {
  try {
    saveConfig(stateDir, config);
    return true;
  } catch {
    return false;
  }
}

function appendLog(stateDir, message, options = {}) {
  if (!stateDir) return;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, LOG_NAME);
    const maxBytes = Number(options.maxLogBytes) > 0 ? Number(options.maxLogBytes) : MAX_LOG_BYTES;
    let text = `[${new Date().toISOString()}] ${String(message).replace(/\r\n/g, '\n')}`;
    if (!text.endsWith('\n')) text += '\n';
    let existingSize = 0;
    const current = safeStat(file);
    if (current && current.isFile()) existingSize = current.size;
    if (existingSize > 0 && existingSize + Buffer.byteLength(text, 'utf8') > maxBytes) {
      const rotated = `${file}.1`;
      try {
        if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
      } catch {
        // ignore rotation cleanup failure
      }
      try {
        fs.renameSync(file, rotated);
      } catch {
        // ignore rotation failure; truncation below still bounds growth
      }
    }
    let buffer = Buffer.from(text, 'utf8');
    if (buffer.length > maxBytes) buffer = buffer.subarray(0, Math.max(0, maxBytes));
    if (buffer.length > 0) fs.appendFileSync(file, buffer);
  } catch {
    // Logging must never break auto-adapt.
  }
}

function getAutoAdaptLockInfo(stateDir, options = {}) {
  const file = path.join(stateDir, LOCK_NAME);
  const stat = safeStat(file);
  if (!stat) return { active: false, stale: false, present: false, file };
  const staleMs = Number(options.staleLockMs) > 0 ? Number(options.staleLockMs) : STALE_LOCK_MS;
  const stale = Date.now() - stat.mtimeMs > staleMs;
  return { active: !stale, stale, present: true, file, mtimeMs: stat.mtimeMs };
}

function acquireAutoAdaptLock(stateDir, options = {}) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
  } catch (error) {
    return { ok: false, exitCode: EXIT.FAILED, error };
  }
  const file = path.join(stateDir, LOCK_NAME);
  const staleMs = Number(options.staleLockMs) > 0 ? Number(options.staleLockMs) : STALE_LOCK_MS;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, `pid=${process.pid}\nstarted=${new Date().toISOString()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, file };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        return { ok: false, exitCode: EXIT.FAILED, error };
      }
      const stat = safeStat(file);
      if (!stat) continue;
      if (Date.now() - stat.mtimeMs > staleMs) {
        try {
          fs.unlinkSync(file);
        } catch (unlinkError) {
          if (!unlinkError || unlinkError.code !== 'ENOENT') {
            return { ok: false, exitCode: EXIT.BUSY, error: unlinkError };
          }
        }
        continue;
      }
      return { ok: false, exitCode: EXIT.BUSY, error: new Error(`Another auto-adapt run holds ${file}`) };
    }
  }
  return { ok: false, exitCode: EXIT.BUSY, error: new Error(`Another auto-adapt run holds ${file}`) };
}

function releaseAutoAdaptLock(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // ignore; lock may have been removed already
  }
}

// ---------------------------------------------------------------------------
// Quick signature (bounded, avoids hashing the ~230MB app.asar on the fast path)
// ---------------------------------------------------------------------------

function statSignature(filename) {
  const stat = safeStat(filename);
  if (!stat || !stat.isFile()) return null;
  return { size: stat.size, mtimeMs: stat.mtimeMs };
}

function digestUnpacked(root) {
  const rootStat = safeLstat(root);
  if (!rootStat) return { present: false, digest: null, entries: 0, truncated: false };
  const hash = createHash('sha256');
  if (!rootStat.isDirectory()) {
    const kind = rootStat.isSymbolicLink() ? 'l' : rootStat.isFile() ? 'f' : 'o';
    hash.update(`${kind}\0${rootStat.size}\0${rootStat.mtimeMs}\n`);
    return { present: true, digest: hash.digest('hex'), entries: 1, truncated: false };
  }
  hash.update(`root\0${rootStat.size}\0${rootStat.mtimeMs}\n`);
  let entries = 0;
  let truncated = false;
  const walk = (directory, relative, depth) => {
    if (entries >= UNPACKED_WALK_LIMIT) {
      truncated = true;
      return;
    }
    let names;
    try {
      names = fs.readdirSync(directory).sort();
    } catch {
      truncated = true;
      return;
    }
    for (const name of names) {
      if (entries >= UNPACKED_WALK_LIMIT) {
        truncated = true;
        return;
      }
      const full = path.join(directory, name);
      const relName = relative ? `${relative}/${name}` : name;
      const stat = safeLstat(full);
      if (!stat) {
        truncated = true;
        continue;
      }
      entries += 1;
      const kind = stat.isDirectory() ? 'd' : stat.isFile() ? 'f' : stat.isSymbolicLink() ? 'l' : 'o';
      hash.update(`${kind}\0${relName}\0${stat.size}\0${stat.mtimeMs}\n`);
      if (kind === 'd') {
        if (depth >= UNPACKED_DEPTH_LIMIT) truncated = true;
        else walk(full, relName, depth + 1);
      }
    }
  };
  walk(root, '', 0);
  return { present: true, digest: hash.digest('hex'), entries, truncated };
}

export function computeQuickSignature(resources) {
  const archive = path.join(resources, 'app.asar');
  const binary = path.join(resources, 'bin', 'language_server.exe');
  const unpacked = path.join(resources, 'app.asar.unpacked');
  return {
    archive: statSignature(archive),
    binary: statSignature(binary),
    unpacked: digestUnpacked(unpacked),
  };
}

function safeComputeQuickSignature(resources) {
  try {
    return computeQuickSignature(resources);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Injectable process runner + running-process detection
// ---------------------------------------------------------------------------

function callRunner(runner, command, args, options) {
  if (!runner) return spawnSync(command, args, options);
  if (typeof runner === 'function') return runner(command, args, options);
  if (typeof runner === 'object' && typeof runner.spawnSync === 'function') {
    return runner.spawnSync(command, args, options);
  }
  throw new Error('Invalid runner: expected a function or an object with spawnSync()');
}

function normalizeResult(result) {
  if (!result || typeof result !== 'object') {
    return { status: 1, stdout: '', stderr: 'runner returned no result', error: new Error('runner returned no result') };
  }
  const status = typeof result.status === 'number' ? result.status : result.error ? 1 : result.status === null ? null : 0;
  return {
    status,
    stdout: result.stdout == null ? '' : String(result.stdout),
    stderr: result.stderr == null ? '' : String(result.stderr),
    error: result.error || null,
  };
}

function callRunnerSafe(runner, command, args, options) {
  try {
    return normalizeResult(callRunner(runner, command, args, options));
  } catch (error) {
    return { status: 1, stdout: '', stderr: errorMessage(error), error };
  }
}

function tasklistHasImage(image, options = {}) {
  const result = callRunnerSafe(options.runner, 'tasklist', ['/FI', `IMAGENAME eq ${image}`, '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    env: envOf(options),
  });
  const text = `${result.stdout}\n${result.stderr}`;
  if (!text.trim()) return false;
  const escaped = image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(`^${escaped}(?:\\s|$)`, 'i');
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed || /^INFO:/i.test(trimmed)) return false;
    return matcher.test(trimmed);
  });
}

export function detectRunningProcesses(options = {}) {
  const platform = platformOf(options);
  const result = { antigravity: false, languageServer: false, checked: false, method: 'none' };
  try {
    if (platform === 'win32') {
      result.antigravity = tasklistHasImage('Antigravity.exe', options);
      result.languageServer = tasklistHasImage('language_server.exe', options);
      result.checked = true;
      result.method = 'tasklist';
    } else {
      const psResult = callRunnerSafe(options.runner, 'ps', ['-A', '-o', 'comm='], {
        encoding: 'utf8',
        timeout: 10000,
        env: envOf(options),
      });
      if (psResult.status === 0 && !psResult.error) {
        const names = psResult.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        result.antigravity = names.some((name) => /(?:^|[\\/])antigravity(?:\.app)?$/i.test(name) || /(?:^|[\\/])antigravity(?:\s|$)/i.test(name));
        result.languageServer = names.some((name) => /(?:^|[\\/])language_server(?:\.exe)?$/i.test(name));
        result.checked = true;
        result.method = 'ps';
      }
    }
  } catch {
    // Assume nothing is running if process inspection is unavailable.
  }
  return result;
}

// ---------------------------------------------------------------------------
// Status model
// ---------------------------------------------------------------------------

function statusError(error, extra = {}) {
  const code = (error && error.code) || 'ERROR';
  const message = errorMessage(error);
  return {
    status: 'error',
    condition: 'error',
    reason: message,
    code,
    error: { code, message },
    needsAdapt: true,
    appRunning: false,
    antigravityRunning: false,
    languageServerRunning: false,
    deployLocked: false,
    busy: false,
    running: { antigravity: false, languageServer: false, deployLock: false },
    installedVersion: null,
    version: null,
    patchedVersion: null,
    quickSignature: null,
    quickSignatureMatched: false,
    ...extra,
  };
}

export function getAutoAdaptStatus(options = {}) {
  const platform = platformOf(options);
  const env = envOf(options);
  let resources;
  try {
    resources = resolveResources(options.resources, platform, env);
  } catch (error) {
    return statusError(error);
  }
  let stateDir;
  try {
    stateDir = stateDirectory(resources, options);
  } catch (error) {
    return statusError(error, { resources });
  }
  const config = readConfig(stateDir);
  const lockInfo = getAutoAdaptLockInfo(stateDir, options);
  const busy = !options.ignoreAutoAdaptLock && lockInfo.active;
  const running = detectRunningProcesses({ ...options, platform, env });
  const deployLocked = fs.existsSync(path.join(stateDir, 'deploy.lock'));
  const appRunning = Boolean(running.antigravity || running.languageServer || deployLocked);
  const flags = {
    resources,
    stateDirectory: stateDir,
    config,
    state: null,
    appRunning,
    antigravityRunning: running.antigravity,
    languageServerRunning: running.languageServer,
    deployLocked,
    running: { antigravity: running.antigravity, languageServer: running.languageServer, deployLock: deployLocked },
    busy,
  };

  if (busy) {
    return {
      ...flags,
      status: 'busy',
      condition: 'busy',
      reason: `Another auto-adapt run holds ${path.join(stateDir, LOCK_NAME)}.`,
      needsAdapt: true,
      installedVersion: null,
      version: null,
      patchedVersion: null,
      quickSignature: null,
      quickSignatureMatched: false,
    };
  }

  let state = null;
  try {
    state = readDeployState(resources, options) || null;
  } catch (error) {
    return statusError(error, { ...flags, state: null });
  }
  flags.state = state;

  const quickSignature = safeComputeQuickSignature(resources);

  // Fast path: stat/quick-signature match + patched state -> avoid the full 230MB hash.
  if (state && config.patchedVersion === state.version && quickSignature && sameJson(quickSignature, config.quickSignature)) {
    return {
      ...flags,
      status: 'patched',
      condition: 'patched',
      reason: `Quick signature and deployment state match patched version ${state.version}.`,
      needsAdapt: false,
      installedVersion: state.version,
      version: state.version,
      patchedVersion: state.version,
      quickSignature,
      quickSignatureMatched: true,
    };
  }

  // Full path: inspect archive version + full fingerprint.
  let info;
  let currentFingerprint;
  try {
    info = inspectArchive(path.join(resources, 'app.asar'));
    currentFingerprint = fingerprint(resources);
  } catch (error) {
    return statusError(error, { ...flags, quickSignature });
  }
  const installedVersion = String((info && info.version) || 'unknown');
  const currentQuick = quickSignature || safeComputeQuickSignature(resources);
  const patchedMatch = Boolean(state && sameJson(currentFingerprint, state.patched));

  if (patchedMatch) {
    let nextConfig = config;
    if (currentQuick) {
      nextConfig = { ...config, patchedVersion: state.version, quickSignature: currentQuick };
      saveConfigSafe(stateDir, nextConfig);
    }
    return {
      ...flags,
      config: nextConfig,
      status: 'patched',
      condition: 'patched',
      reason: `Fingerprint matches deployment state for ${state.version}.`,
      needsAdapt: false,
      installedVersion,
      version: installedVersion,
      patchedVersion: state.version,
      quickSignature: currentQuick,
      quickSignatureMatched: false,
      quickSignatureRefreshed: true,
    };
  }

  let condition;
  let reason;
  if (!state) {
    condition = 'update-detected';
    reason = `No previous deployment state for installed ${installedVersion}; patch has not been applied.`;
  } else if (installedVersion !== state.version) {
    condition = 'update-detected';
    reason = `Installed version ${installedVersion} differs from patched state ${state.version}.`;
  } else if (state.original && sameJson(currentFingerprint, state.original)) {
    condition = 'unpatched';
    reason = `Installed files match the original unpatched backup for ${installedVersion}.`;
  } else {
    condition = 'changed';
    reason = `Installed files changed since patching without a version change (${installedVersion}).`;
  }

  return {
    ...flags,
    status: appRunning ? 'app-running' : 'needs-adapt',
    condition,
    reason,
    needsAdapt: true,
    installedVersion,
    version: installedVersion,
    patchedVersion: state ? state.version : null,
    quickSignature: currentQuick,
    quickSignatureMatched: false,
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function deployCommandOptions(options) {
  return {
    cwd: repoPaths(options).repo,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
    env: envOf(options),
  };
}

function runDeployCommand(options, deployArgs) {
  return callRunnerSafe(options.runner, process.execPath, deployArgs, deployCommandOptions(options));
}

function appendDeployLog(stateDir, label, result, deployArgs, options) {
  const lines = [
    `${label} command: ${process.execPath} ${deployArgs.join(' ')}`,
    `${label} exit=${result.status}`,
    result.error ? `${label} spawn error=${errorMessage(result.error)}` : null,
    `stdout:\n${result.stdout.trimEnd() || '(empty)'}`,
    `stderr:\n${result.stderr.trimEnd() || '(empty)'}`,
  ].filter((line) => line !== null);
  appendLog(stateDir, lines.join('\n'), options);
}

function describeDeployFailure(result) {
  const text = `${result.stderr}\n${result.stdout}\n${result.error ? errorMessage(result.error) : ''}`;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const known =
    /^(?:UNSUPPORTED_RUNTIME|BUILD_MISSING|UNSUPPORTED_LAYOUT|UNSUPPORTED_ARCHIVE|UNSAFE_ARCHIVE|UNSAFE_BUILD|APP_CHANGED|BACKUP_INVALID|PACK_INVALID|INVALID_STATE|RESTORE_REFUSED|DEPLOY_LOCKED|APP_NOT_FOUND|USAGE):/;
  const line =
    lines.find((entry) => known.test(entry)) ||
    lines.find((entry) => /^[A-Z][A-Z0-9_]{2,}\s*:/.test(entry)) ||
    lines[0] ||
    'deploy failed';
  const codeMatch = line.match(/^([A-Z][A-Z0-9_]{2,})\s*:/);
  const fallbackCodeMatch = line.match(/\b(UNSUPPORTED_RUNTIME|BUILD_MISSING|UNSUPPORTED_LAYOUT|APP_CHANGED|PACK_INVALID|INVALID_STATE|RESTORE_REFUSED|DEPLOY_LOCKED|BACKUP_INVALID|APP_NOT_FOUND)\b/);
  const code = (codeMatch && codeMatch[1]) || (fallbackCodeMatch && fallbackCodeMatch[1]) || `DEPLOY_EXIT_${result.status}`;
  return { code, line: line.slice(0, 1000) };
}

function failApply(stateDir, status, code, message, extra = {}, options = {}) {
  const latestConfig = readConfig(stateDir);
  const lastError = {
    code,
    message,
    exitCode: EXIT.FAILED,
    version: status.installedVersion || status.version || null,
    at: new Date().toISOString(),
    ...extra,
  };
  const failedConfig = {
    ...latestConfig,
    lastError,
    lastResult: {
      status: 'failed',
      version: status.installedVersion || status.version || null,
      at: new Date().toISOString(),
      exitCode: EXIT.FAILED,
      ...extra,
    },
  };
  // Never mark patched: leave any previous patchedVersion/quickSignature untouched.
  saveConfigSafe(stateDir, failedConfig);
  appendLog(stateDir, `failure code=${code}: ${message}`, options);
  const detail = String(message).startsWith(code) ? message : `${code}: ${message}`;
  console.error(`auto-adapt: ${detail}`);
  return EXIT.FAILED;
}

function runCliDeployAndRecord(stateDir, status, options) {
  const resources = status.resources;
  const currentConfig = readConfig(stateDir);
  const previousState = status.state;
  const inferredBinaryPatched = Boolean(
    previousState &&
      previousState.original &&
      previousState.patched &&
      previousState.original.binary !== previousState.patched.binary,
  );
  const patchLanguageServer =
    options.patchLanguageServer !== undefined
      ? Boolean(options.patchLanguageServer)
      : inferredBinaryPatched || currentConfig.patchLanguageServer === true;

  const deployArgs = [repoPaths(options).deployScript, '--resources', resources];
  if (patchLanguageServer) deployArgs.push('--patch-language-server');
  if (options.skipHubSetup) deployArgs.push('--skip-hub-setup');

  const trigger = options.fromLauncher ? 'from-launcher' : options.scheduled ? 'scheduled' : 'manual';
  appendLog(
    stateDir,
    `apply start trigger=${trigger} version=${status.installedVersion || status.version || 'unknown'} patchLanguageServer=${patchLanguageServer}`,
    options,
  );

  let deployResult = runDeployCommand(options, deployArgs);
  appendDeployLog(stateDir, 'deploy', deployResult, deployArgs, options);
  let buildAttempted = false;

  const combined = `${deployResult.stdout}\n${deployResult.stderr}\n${deployResult.error ? errorMessage(deployResult.error) : ''}`;
  if (deployResult.status !== 0 && /BUILD_MISSING/.test(combined) && !options.noBuild) {
    const platform = platformOf(options);
    const npmCommand = platform === 'win32' ? 'npm.cmd' : 'npm';
    const buildResult = callRunnerSafe(options.runner, npmCommand, ['run', 'build'], {
      cwd: repoPaths(options).repo,
      encoding: 'utf8',
      timeout: 180000,
      windowsHide: true,
      shell: platform === 'win32',
      env: envOf(options),
    });
    buildAttempted = true;
    appendLog(
      stateDir,
      `build exit=${buildResult.status}\nstdout:\n${buildResult.stdout.trimEnd() || '(empty)'}\nstderr:\n${buildResult.stderr.trimEnd() || '(empty)'}`,
      options,
    );
    deployResult = runDeployCommand(options, deployArgs);
    appendDeployLog(stateDir, 'deploy retry', deployResult, deployArgs, options);
  }

  if (deployResult.status !== 0) {
    const failure = describeDeployFailure(deployResult);
    return failApply(
      stateDir,
      status,
      failure.code,
      failure.line,
      { deployExit: deployResult.status, buildAttempted, trigger },
      options,
    );
  }

  let installedVersion = status.installedVersion || status.version || 'unknown';
  let currentFingerprint = null;
  try {
    installedVersion = String(inspectArchive(path.join(resources, 'app.asar')).version || installedVersion);
    currentFingerprint = fingerprint(resources);
  } catch (error) {
    appendLog(stateDir, `warning: post-deploy re-inspection failed: ${errorMessage(error)}`, options);
  }
  const quickSignature = safeComputeQuickSignature(resources);
  const latestConfig = readConfig(stateDir);
  const nextConfig = {
    ...latestConfig,
    patchedVersion: installedVersion,
    quickSignature,
    patchLanguageServer,
    launchers: Boolean(latestConfig.launchers),
    lastResult: {
      status: 'patched',
      version: installedVersion,
      at: new Date().toISOString(),
      exitCode: EXIT.OK,
      buildAttempted,
      trigger,
      fingerprint: currentFingerprint ? currentFingerprint.archive : null,
    },
  };
  delete nextConfig.lastError;
  const saved = saveConfigSafe(stateDir, nextConfig);
  if (!saved) appendLog(stateDir, 'warning: could not persist auto-adapt.json after patch', options);
  appendLog(
    stateDir,
    `patched version=${installedVersion} deploy exit=0 quickSignature=${quickSignature ? 'saved' : 'unavailable'}`,
    options,
  );

  if (latestConfig.launchers) {
    try {
      const result = ensureLaunchers({ ...options, resources });
      if (result && Array.isArray(result.errors) && result.errors.length) {
        appendLog(stateDir, `ensureLaunchers warnings: ${result.errors.join('; ')}`, options);
      }
    } catch (error) {
      appendLog(stateDir, `ensureLaunchers warning: ${errorMessage(error)}`, options);
    }
  }

  if (!options.quiet) console.log(`auto-adapt: patched ${installedVersion}${buildAttempted ? ' (after build)' : ''}`);
  return EXIT.OK;
}

export function applyAutoAdapt(options = {}) {
  const quiet = Boolean(options.quiet);
  const waitSeconds = Number(options.waitExit ?? options.waitExitSeconds ?? 0);
  let status = getAutoAdaptStatus(options);

  if (status.status === 'error') {
    if (status.stateDirectory) {
      appendLog(status.stateDirectory, `status error ${status.code || 'ERROR'}: ${status.reason}`, options);
      try {
        const config = readConfig(status.stateDirectory);
        saveConfigSafe(status.stateDirectory, {
          ...config,
          lastError: {
            code: status.code || 'ERROR',
            message: status.reason,
            exitCode: EXIT.FAILED,
            at: new Date().toISOString(),
          },
          lastResult: { status: 'error', at: new Date().toISOString(), exitCode: EXIT.FAILED },
        });
      } catch {
        // ignore config write issues while handling a status error
      }
    }
    console.error(`auto-adapt: ${status.code || 'ERROR'}: ${status.reason}`);
    return EXIT.FAILED;
  }

  if (status.status === 'busy') {
    if (!quiet) console.log(`auto-adapt: busy (${status.reason || 'lock held'}); not touching files`);
    return EXIT.BUSY;
  }

  if (status.status === 'patched') {
    if (!quiet) console.log(`auto-adapt: already patched ${status.version || status.patchedVersion || ''} (no-op)`);
    return EXIT.OK;
  }

  const stateDir = status.stateDirectory;
  let lockFile = null;
  let lockHeld = false;
  try {
    if (status.appRunning) {
      appendLog(stateDir, `waiting-app-exit: ${status.reason}${status.deployLocked ? ' (deploy.lock present)' : ''}`, options);
      if (!quiet) console.log('auto-adapt: waiting-app-exit (close Antigravity to apply the patch)');
      if (!Number.isFinite(waitSeconds) || waitSeconds <= 0) {
        return EXIT.WAIT;
      }
      const acquired = acquireAutoAdaptLock(stateDir, options);
      if (!acquired.ok) {
        if (!quiet && acquired.exitCode === EXIT.BUSY) console.log('auto-adapt: busy (another auto-adapt run is active)');
        else if (acquired.exitCode !== EXIT.BUSY) console.error(`auto-adapt: lock error: ${errorMessage(acquired.error)}`);
        return acquired.exitCode;
      }
      lockFile = acquired.file;
      lockHeld = true;
      const deadline = Date.now() + waitSeconds * 1000;
      const pollMs = Math.max(1, Number(options.pollIntervalMs ?? 1000));
      let current = getAutoAdaptStatus({ ...options, ignoreAutoAdaptLock: true });
      while (current.appRunning && Date.now() < deadline) {
        sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())));
        current = getAutoAdaptStatus({ ...options, ignoreAutoAdaptLock: true });
      }
      if (current.appRunning) {
        appendLog(stateDir, `waiting-app-exit timeout after ${waitSeconds}s`, options);
        if (!quiet) console.log(`auto-adapt: timed out after ${waitSeconds}s waiting for Antigravity exit`);
        return EXIT.WAIT;
      }
      if (current.status === 'patched') {
        if (!quiet) console.log(`auto-adapt: already patched ${current.version || current.patchedVersion || ''} (no-op)`);
        return EXIT.OK;
      }
      if (current.status === 'error') {
        return failApply(stateDir, current, current.code || 'ERROR', current.reason, {}, options);
      }
      status = current;
    } else {
      const acquired = acquireAutoAdaptLock(stateDir, options);
      if (!acquired.ok) {
        if (!quiet && acquired.exitCode === EXIT.BUSY) console.log('auto-adapt: busy (another auto-adapt run is active)');
        else if (acquired.exitCode !== EXIT.BUSY) console.error(`auto-adapt: lock error: ${errorMessage(acquired.error)}`);
        return acquired.exitCode;
      }
      lockFile = acquired.file;
      lockHeld = true;
      const refreshed = getAutoAdaptStatus({ ...options, ignoreAutoAdaptLock: true });
      if (refreshed.status === 'patched') {
        if (!quiet) console.log(`auto-adapt: already patched ${refreshed.version || refreshed.patchedVersion || ''} (no-op)`);
        return EXIT.OK;
      }
      if (refreshed.status === 'error') {
        return failApply(stateDir, refreshed, refreshed.code || 'ERROR', refreshed.reason, {}, options);
      }
      if (refreshed.status === 'busy') {
        if (!quiet) console.log('auto-adapt: busy (another auto-adapt run is active)');
        return EXIT.BUSY;
      }
      if (refreshed.appRunning) {
        appendLog(stateDir, `waiting-app-exit: ${refreshed.reason}`, options);
        if (!quiet) console.log('auto-adapt: waiting-app-exit (close Antigravity to apply the patch)');
        return EXIT.WAIT;
      }
      status = refreshed;
    }

    return runCliDeployAndRecord(stateDir, status, options);
  } finally {
    if (lockHeld) {
      releaseAutoAdaptLock(lockFile);
      lockFile = null;
      lockHeld = false;
    }
  }
}

// ---------------------------------------------------------------------------
// Windows shortcuts
// ---------------------------------------------------------------------------

const PS_READ_SHORTCUT = `
$ErrorActionPreference = 'Stop'
$p = $env:SOQ_SHORTCUT
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($p)
$out = [pscustomobject]@{
  TargetPath = [string]$s.TargetPath
  Arguments = [string]$s.Arguments
  IconLocation = [string]$s.IconLocation
  WorkingDirectory = [string]$s.WorkingDirectory
  Description = [string]$s.Description
}
$out | ConvertTo-Json -Compress
`.trim();

const PS_WRITE_SHORTCUT = `
$ErrorActionPreference = 'Stop'
$p = $env:SOQ_SHORTCUT
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($p)
$target = $env:SOQ_TARGET
if ($null -eq $target) { $target = '' }
$argText = $env:SOQ_ARGS
if ($null -eq $argText) { $argText = '' }
$icon = $env:SOQ_ICON
if ($null -eq $icon) { $icon = '' }
$workdir = $env:SOQ_WORKDIR
if ($null -eq $workdir) { $workdir = '' }
$description = $env:SOQ_DESCRIPTION
if ($null -eq $description) { $description = '' }
$s.TargetPath = [string]$target
$s.Arguments = [string]$argText
$s.IconLocation = [string]$icon
$s.WorkingDirectory = [string]$workdir
$s.Description = [string]$description
$s.Save()
`.trim();

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function normalizePathForCompare(value) {
  return String(value || '')
    .trim()
    .replace(/^"|"$/g, '')
    .replace(/\//g, '\\')
    .toLowerCase();
}

function samePath(a, b) {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function systemRoot(options = {}) {
  const env = envOf(options);
  return env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
}

function defaultAntigravityExe(options = {}) {
  const env = envOf(options);
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe');
}

function shortcutLocations(options = {}) {
  const env = envOf(options);
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const userProfile = env.USERPROFILE || os.homedir();
  return [
    { key: 'startMenu', path: path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Antigravity.lnk') },
    { key: 'desktop', path: path.join(userProfile, 'Desktop', 'Antigravity.lnk') },
  ];
}

function readShortcut(lnkPath, options = {}) {
  try {
    if (!fs.existsSync(lnkPath)) return null;
    const result = callRunnerSafe(
      options.runner,
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_READ_SHORTCUT],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
        env: { ...envOf(options), SOQ_SHORTCUT: lnkPath },
      },
    );
    if (result.status !== 0) {
      return { error: new Error(result.stderr.trim() || `PowerShell read failed with exit ${result.status}`) };
    }
    const text = stripBom(result.stdout).trim();
    if (!text) return { error: new Error('PowerShell returned no shortcut data') };
    const data = JSON.parse(text);
    return {
      TargetPath: String((data && data.TargetPath) || ''),
      Arguments: String((data && data.Arguments) || ''),
      IconLocation: String((data && data.IconLocation) || ''),
      WorkingDirectory: String((data && data.WorkingDirectory) || ''),
      Description: String((data && data.Description) || ''),
    };
  } catch (error) {
    return { error };
  }
}

function writeShortcut(lnkPath, props, options = {}) {
  const result = callRunnerSafe(
    options.runner,
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_WRITE_SHORTCUT],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: {
        ...envOf(options),
        SOQ_SHORTCUT: lnkPath,
        SOQ_TARGET: String(props.targetPath || ''),
        SOQ_ARGS: String(props.arguments || ''),
        SOQ_ICON: String(props.iconLocation || ''),
        SOQ_WORKDIR: String(props.workingDirectory || ''),
        SOQ_DESCRIPTION: String(props.description || ''),
      },
    },
  );
  if (result.status !== 0) {
    return { error: new Error(result.stderr.trim() || `PowerShell write failed with exit ${result.status}`) };
  }
  return { ok: true };
}

function isAntigravityTarget(targetPath) {
  const cleaned = String(targetPath || '')
    .trim()
    .replace(/^"|"$/g, '');
  if (!cleaned) return false;
  return path.basename(cleaned.replace(/\//g, '\\')).toLowerCase() === 'antigravity.exe';
}

function isOurWrapper(targetPath, args, options = {}) {
  const { launcherScript } = repoPaths(options);
  const cleaned = String(targetPath || '')
    .trim()
    .replace(/^"|"$/g, '');
  if (!cleaned) return false;
  const base = path.basename(cleaned.replace(/\//g, '\\')).toLowerCase();
  if (base !== 'wscript.exe') return false;
  return String(args || '').toLowerCase().includes(path.basename(launcherScript).toLowerCase());
}

function buildWrapperArguments(launcherScript, originalArguments = '') {
  const base = `//B //Nologo "${launcherScript}"`;
  const suffix = String(originalArguments || '').trim();
  return suffix ? `${base} ${suffix}` : base;
}

function parseWrapperOriginalArguments(args) {
  const text = String(args || '');
  const match = text.match(/launch-antigravity-hidden\.vbs"?\s*([\s\S]*)$/i);
  return match ? match[1].trim() : '';
}

function wrapperIcon(original, options = {}) {
  let exe = String(original && original.targetPath ? original.targetPath : '')
    .trim()
    .replace(/^"|"$/g, '');
  if (!exe) exe = defaultAntigravityExe(options);
  return `${exe},0`;
}

function wrapShortcutIfNeeded(entry, config, options = {}) {
  const lnkPath = entry.path;
  let wrapped = Array.isArray(config.wrappedShortcuts) ? config.wrappedShortcuts.map((item) => ({ ...item })) : [];
  const existingIndex = wrapped.findIndex((item) => item && samePath(item.path, lnkPath));
  const existing = existingIndex >= 0 ? wrapped[existingIndex] : null;
  if (!fs.existsSync(lnkPath)) return { action: 'skipped', reason: 'missing', wrappedShortcuts: wrapped };

  const current = readShortcut(lnkPath, options);
  if (!current) return { action: 'skipped', reason: 'unreadable', wrappedShortcuts: wrapped };
  if (current.error) return { action: 'error', error: current.error, reason: 'unreadable', wrappedShortcuts: wrapped };

  const { launcherScript } = repoPaths(options);
  const wscript = path.join(systemRoot(options), 'System32', 'wscript.exe');
  const target = String(current.TargetPath || '').trim();
  const args = String(current.Arguments || '');

  if (isAntigravityTarget(target)) {
    const original = {
      path: lnkPath,
      key: entry.key || (existing && existing.key) || 'shortcut',
      targetPath: target.replace(/^"|"$/g, ''),
      arguments: current.Arguments || '',
      iconLocation: current.IconLocation || '',
      workingDirectory: current.WorkingDirectory || '',
      description: current.Description || '',
      wrappedAt: new Date().toISOString(),
    };
    const write = writeShortcut(
      lnkPath,
      {
        targetPath: wscript,
        arguments: buildWrapperArguments(launcherScript, original.arguments),
        iconLocation: wrapperIcon(original, options),
        workingDirectory: original.workingDirectory,
        description: original.description,
      },
      options,
    );
    if (write.error) return { action: 'error', error: write.error, wrappedShortcuts: wrapped };
    if (existingIndex >= 0) wrapped[existingIndex] = original;
    else wrapped.push(original);
    return { action: 'wrapped', entry: original, wrappedShortcuts: wrapped };
  }

  if (isOurWrapper(target, args, options)) {
    let original = existing;
    if (!original) {
      const defaultExe = defaultAntigravityExe(options);
      original = {
        path: lnkPath,
        key: entry.key || 'shortcut',
        targetPath: defaultExe,
        arguments: parseWrapperOriginalArguments(args),
        iconLocation: current.IconLocation || `${defaultExe},0`,
        workingDirectory: current.WorkingDirectory || '',
        description: current.Description || '',
        wrappedAt: new Date().toISOString(),
      };
      wrapped.push(original);
    }
    const desiredTarget = wscript;
    const desiredArgs = buildWrapperArguments(launcherScript, original.arguments);
    const desiredIcon = wrapperIcon(original, options);
    const changed =
      normalizePathForCompare(current.TargetPath) !== normalizePathForCompare(desiredTarget) ||
      String(current.Arguments || '') !== desiredArgs ||
      String(current.IconLocation || '') !== desiredIcon;
    if (changed) {
      const write = writeShortcut(
        lnkPath,
        {
          targetPath: desiredTarget,
          arguments: desiredArgs,
          iconLocation: desiredIcon,
          workingDirectory: current.WorkingDirectory || original.workingDirectory || '',
          description: current.Description || original.description || '',
        },
        options,
      );
      if (write.error) return { action: 'error', error: write.error, wrappedShortcuts: wrapped };
      return { action: 'updated', entry: original, wrappedShortcuts: wrapped };
    }
    return { action: 'unchanged', entry: original, wrappedShortcuts: wrapped };
  }

  // Unrelated target: never touch it.
  return { action: 'skipped', reason: 'unrelated-target', wrappedShortcuts: wrapped };
}

function wrapShortcutsForConfig(config, options = {}) {
  let wrapped = Array.isArray(config.wrappedShortcuts) ? config.wrappedShortcuts.map((item) => ({ ...item })) : [];
  const locations = shortcutLocations(options);
  for (const saved of wrapped) {
    if (saved && saved.path && !locations.some((location) => samePath(location.path, saved.path))) {
      locations.push({ key: saved.key || 'saved', path: saved.path });
    }
  }
  const results = [];
  const errors = [];
  for (const entry of locations) {
    const result = wrapShortcutIfNeeded(entry, { wrappedShortcuts: wrapped }, options);
    if (result && Array.isArray(result.wrappedShortcuts)) wrapped = result.wrappedShortcuts;
    const action = result && result.action ? result.action : result && result.skipped ? 'skipped' : 'unknown';
    results.push({
      path: entry.path,
      action,
      reason: result && result.reason,
      error: result && result.error ? errorMessage(result.error) : undefined,
    });
    if (result && result.error) errors.push(`${entry.path}: ${errorMessage(result.error)}`);
  }
  return { wrappedShortcuts: wrapped, results, errors };
}

function restoreShortcutIfOurs(saved, options = {}) {
  if (!saved || !saved.path) return { action: 'skipped', reason: 'no-path' };
  if (!fs.existsSync(saved.path)) return { action: 'missing' };
  const current = readShortcut(saved.path, options);
  if (!current) return { action: 'missing' };
  if (current.error) return { action: 'error', error: current.error };
  if (!isOurWrapper(current.TargetPath, current.Arguments, options)) {
    return { action: 'leave', reason: 'not-our-wrapper' };
  }
  const write = writeShortcut(
    saved.path,
    {
      targetPath: saved.targetPath || '',
      arguments: saved.arguments || '',
      iconLocation: saved.iconLocation || '',
      workingDirectory: saved.workingDirectory || '',
      description: saved.description || '',
    },
    options,
  );
  if (write.error) return { action: 'error', error: write.error };
  return { action: 'restored' };
}

export function ensureLaunchers(options = {}) {
  let stateDir = options.stateDirectory || null;
  let resolvedResources = options.resources || null;
  if (!stateDir) {
    try {
      resolvedResources = resolveResources(options.resources, platformOf(options), envOf(options));
      stateDir = stateDirectory(resolvedResources, options);
    } catch (error) {
      return { launchers: false, wrappedShortcuts: [], results: [], errors: [errorMessage(error)], error };
    }
  }
  const config = readConfig(stateDir);
  if (!config.launchers && !options.force) {
    return {
      launchers: false,
      wrappedShortcuts: Array.isArray(config.wrappedShortcuts) ? config.wrappedShortcuts : [],
      results: [],
      errors: [],
    };
  }
  const wrap = wrapShortcutsForConfig(config, { ...options, resources: resolvedResources });
  const nextConfig = { ...config, wrappedShortcuts: wrap.wrappedShortcuts };
  const saved = saveConfigSafe(stateDir, nextConfig);
  if (!saved) wrap.errors.push('could not persist wrappedShortcuts in auto-adapt.json');
  return {
    launchers: Boolean(config.launchers),
    wrappedShortcuts: wrap.wrappedShortcuts,
    results: wrap.results,
    errors: wrap.errors,
  };
}

// ---------------------------------------------------------------------------
// Scheduled task + install/uninstall
// ---------------------------------------------------------------------------

function xmlText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function currentUserIdentity(options = {}) {
  if (options.userId) return String(options.userId);
  const env = envOf(options);
  let username = env.USERNAME || env.USER;
  if (!username) {
    try {
      username = os.userInfo().username;
    } catch {
      username = '';
    }
  }
  if (!username) return '';
  const domain = env.USERDOMAIN;
  return domain ? `${domain}\\${username}` : username;
}

export function buildTaskXml(options = {}) {
  const { repo, hiddenScript } = repoPaths(options);
  const userId = xmlText(currentUserIdentity(options));
  const argumentsText = xmlText(`//B //Nologo "${hiddenScript}"`);
  const workingDirectory = xmlText(repo);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>SOQ Auto-Adapt</Author>
    <Description>Automatically reapplies the Antigravity runtime patch after client updates.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <Repetition>
        <Interval>PT2M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <UserId>${userId}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${userId}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT1M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>${argumentsText}</Arguments>
      <WorkingDirectory>${workingDirectory}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

function registerAutoAdaptTask(options = {}) {
  const xml = buildTaskXml(options);
  const temporaryDirectory = options.tmpDir || os.tmpdir();
  let xmlPath;
  try {
    fs.mkdirSync(temporaryDirectory, { recursive: true });
    xmlPath = path.join(
      temporaryDirectory,
      `SOQ_AutoAdapt-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.xml`,
    );
    const body = Buffer.from(xml, 'utf16le');
    const bom = Buffer.from([0xff, 0xfe]);
    fs.writeFileSync(xmlPath, Buffer.concat([bom, body]));
    const result = callRunnerSafe(options.runner, 'schtasks.exe', ['/Create', '/TN', TASK_NAME, '/XML', xmlPath, '/F'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      env: envOf(options),
    });
    return { ok: result.status === 0, result, xmlPath, xml };
  } catch (error) {
    return {
      ok: false,
      result: { status: 1, stdout: '', stderr: errorMessage(error), error },
      xmlPath: xmlPath || null,
      xml,
    };
  } finally {
    if (xmlPath) {
      try {
        fs.unlinkSync(xmlPath);
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}

function unregisterAutoAdaptTask(options = {}) {
  const result = callRunnerSafe(options.runner, 'schtasks.exe', ['/Delete', '/TN', TASK_NAME, '/F'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    env: envOf(options),
  });
  if (result.status === 0) return { ok: true, removed: true, result };
  const text = `${result.stdout}\n${result.stderr}`;
  if (/cannot find|not exist|does not exist|not found|no such/i.test(text)) {
    return { ok: true, removed: false, result };
  }
  return { ok: false, removed: false, result };
}

export function installAutoAdapt(options = {}) {
  const quiet = Boolean(options.quiet);
  const platform = platformOf(options);
  if (platform !== 'win32') {
    console.error('auto-adapt: --install is supported on Windows only');
    return EXIT.USAGE;
  }
  let resources;
  let stateDir;
  try {
    resources = resolveResources(options.resources, platform, envOf(options));
    stateDir = stateDirectory(resources, options);
  } catch (error) {
    console.error(`auto-adapt: install failed: ${errorMessage(error)}`);
    return EXIT.FAILED;
  }
  const config = readConfig(stateDir);
  let previousState = null;
  try {
    previousState = readDeployState(resources, options) || null;
  } catch {
    // Invalid/missing state does not prevent installing the task/launchers.
  }
  const inferredBinaryPatched = Boolean(
    previousState &&
      previousState.original &&
      previousState.patched &&
      previousState.original.binary !== previousState.patched.binary,
  );
  const patchLanguageServer =
    options.patchLanguageServer !== undefined
      ? Boolean(options.patchLanguageServer)
      : inferredBinaryPatched || config.patchLanguageServer === true;

  const task = registerAutoAdaptTask(options);
  if (!task.ok) {
    const detail = stripBom(task.result.stderr || task.result.stdout || '').trim() || `exit ${task.result.status}`;
    appendLog(stateDir, `install: schtasks failed exit=${task.result.status}: ${detail}`, options);
    console.error(`auto-adapt: failed to register scheduled task ${TASK_NAME}: ${detail}`);
    return EXIT.FAILED;
  }

  const wrap = wrapShortcutsForConfig(config, { ...options, resources });
  const nextConfig = {
    ...config,
    launchers: true,
    wrappedShortcuts: wrap.wrappedShortcuts,
    patchLanguageServer,
    lastInstall: {
      at: new Date().toISOString(),
      task: TASK_NAME,
      wrappedShortcuts: wrap.wrappedShortcuts.map((item) => item.path),
      warnings: wrap.errors,
    },
  };
  saveConfigSafe(stateDir, nextConfig);
  appendLog(
    stateDir,
    `install: task=${TASK_NAME} registered; shortcuts wrapped=${wrap.wrappedShortcuts.length}${wrap.errors.length ? ` warnings=${wrap.errors.length}` : ''}`,
    options,
  );
  if (!quiet) {
    console.log(`auto-adapt: installed scheduled task ${TASK_NAME} (every 2 minutes)`);
    console.log(`auto-adapt: wrapped ${wrap.wrappedShortcuts.length} Antigravity shortcut(s); launchers enabled`);
    for (const warning of wrap.errors) console.warn(`auto-adapt: shortcut warning: ${warning}`);
  }
  return EXIT.OK;
}

export function uninstallAutoAdapt(options = {}) {
  const quiet = Boolean(options.quiet);
  const platform = platformOf(options);
  if (platform !== 'win32') {
    console.error('auto-adapt: --uninstall is supported on Windows only');
    return EXIT.USAGE;
  }
  let resources;
  let stateDir;
  try {
    resources = resolveResources(options.resources, platform, envOf(options));
    stateDir = stateDirectory(resources, options);
  } catch (error) {
    console.error(`auto-adapt: uninstall failed: ${errorMessage(error)}`);
    return EXIT.FAILED;
  }
  const config = readConfig(stateDir);
  const task = unregisterAutoAdaptTask(options);
  const wrapped = Array.isArray(config.wrappedShortcuts) ? config.wrappedShortcuts : [];
  const results = [];
  for (const saved of wrapped) {
    if (!saved || !saved.path) continue;
    const result = restoreShortcutIfOurs(saved, options);
    results.push({
      path: saved.path,
      action: result.action,
      reason: result.reason,
      error: result.error ? errorMessage(result.error) : undefined,
    });
  }
  const nextConfig = { ...config, launchers: false, wrappedShortcuts: [] };
  saveConfigSafe(stateDir, nextConfig);
  const restoredCount = results.filter((item) => item.action === 'restored').length;
  appendLog(
    stateDir,
    `uninstall: task=${task.removed ? 'removed' : task.ok ? 'absent' : 'error'}; shortcuts restored=${restoredCount} left=${results.filter((item) => item.action === 'leave').length}`,
    options,
  );
  if (!quiet) {
    console.log(`auto-adapt: ${task.removed ? 'removed' : task.ok ? 'task not present' : 'failed to remove'} ${TASK_NAME}`);
    console.log(`auto-adapt: shortcuts restored=${restoredCount}, left untouched=${results.filter((item) => item.action === 'leave').length}`);
    for (const item of results) {
      if (item.error) console.warn(`auto-adapt: shortcut warning: ${item.path}: ${item.error}`);
    }
  }
  if (!task.ok) {
    const detail = stripBom(task.result.stderr || task.result.stdout || '').trim() || `exit ${task.result.status}`;
    console.error(`auto-adapt: failed to remove scheduled task ${TASK_NAME}: ${detail}`);
    return EXIT.FAILED;
  }
  return EXIT.OK;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseAutoAdaptArgs(argv = []) {
  const options = { mode: null };
  const setMode = (mode) => {
    if (options.mode && options.mode !== mode) {
      throw usageError(`Conflicting modes: --${options.mode} and --${mode}`);
    }
    options.mode = mode;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--check') setMode('check');
    else if (arg === '--apply') setMode('apply');
    else if (arg === '--status') setMode('status');
    else if (arg === '--install') setMode('install');
    else if (arg === '--uninstall') setMode('uninstall');
    else if (arg === '--quiet') options.quiet = true;
    else if (arg === '--no-build') options.noBuild = true;
    else if (arg === '--from-launcher') options.fromLauncher = true;
    else if (arg === '--scheduled') options.scheduled = true;
    else if (arg === '--skip-hub-setup') options.skipHubSetup = true;
    else if (arg === '--patch-language-server') options.patchLanguageServer = true;
    else if (arg === '--resources') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw usageError('--resources requires a path.');
      options.resources = value;
    } else if (arg === '--wait-exit') {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) throw usageError('--wait-exit requires a number of seconds.');
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds < 0) throw usageError('--wait-exit requires a non-negative number of seconds.');
      options.waitExit = seconds;
    } else {
      throw usageError(`Unknown argument: ${arg}`);
    }
  }
  if (!options.mode) options.mode = 'apply';
  return options;
}

function statusExitCode(status) {
  if (!status) return EXIT.FAILED;
  switch (status.status) {
    case 'patched':
      return EXIT.OK;
    case 'needs-adapt':
    case 'app-running':
      return EXIT.WAIT;
    case 'busy':
      return EXIT.BUSY;
    default:
      return EXIT.FAILED;
  }
}

function printStatus(status, quiet) {
  if (quiet) return;
  if (status.status === 'error') {
    console.error(`auto-adapt: error ${status.code || 'ERROR'}: ${status.reason}`);
    return;
  }
  console.log(`auto-adapt status: ${status.status}`);
  if (status.condition && status.condition !== status.status) console.log(`  condition: ${status.condition}`);
  if (status.reason) console.log(`  reason: ${status.reason}`);
  if (status.resources) console.log(`  resources: ${status.resources}`);
  if (status.stateDirectory) console.log(`  state: ${status.stateDirectory}`);
  if (status.version) console.log(`  version: ${status.version}`);
  if (status.patchedVersion) console.log(`  patchedVersion: ${status.patchedVersion}`);
  console.log(
    `  appRunning: ${status.appRunning} (antigravity=${status.antigravityRunning}, languageServer=${status.languageServerRunning}, deployLock=${status.deployLocked})`,
  );
  if (status.busy) console.log('  busy: auto-adapt lock active');
}

export function runCli(argv = process.argv.slice(2), cliOptions = {}) {
  let parsed;
  try {
    parsed = parseAutoAdaptArgs(argv);
  } catch (error) {
    console.error(`auto-adapt: ${errorMessage(error)}`);
    return EXIT.USAGE;
  }
  if (parsed.help) {
    if (!parsed.quiet) console.log(HELP_TEXT);
    return EXIT.OK;
  }
  const options = {
    ...cliOptions,
    resources: parsed.resources,
    quiet: parsed.quiet,
    noBuild: parsed.noBuild,
    waitExit: parsed.waitExit,
    fromLauncher: parsed.fromLauncher,
    scheduled: parsed.scheduled,
    skipHubSetup: parsed.skipHubSetup,
    patchLanguageServer: parsed.patchLanguageServer,
    env: cliOptions.env || process.env,
    platform: cliOptions.platform || process.platform,
  };
  if (parsed.mode === 'install') return installAutoAdapt(options);
  if (parsed.mode === 'uninstall') return uninstallAutoAdapt(options);
  if (parsed.mode === 'check' || parsed.mode === 'status') {
    const status = getAutoAdaptStatus(options);
    if (parsed.mode === 'status') {
      printStatus(status, parsed.quiet);
      if (status.status === 'error' && parsed.quiet) console.error(`auto-adapt: ${status.code || 'ERROR'}: ${status.reason}`);
    } else if (!parsed.quiet) {
      console.log(`${status.status}: ${status.reason}`);
    } else if (status.status === 'error') {
      console.error(`auto-adapt: ${status.code || 'ERROR'}: ${status.reason}`);
    }
    return statusExitCode(status);
  }
  return applyAutoAdapt(options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let code = EXIT.OK;
  try {
    code = runCli(process.argv.slice(2));
  } catch (error) {
    console.error(errorMessage(error));
    code = error && error.code === 'USAGE' ? EXIT.USAGE : EXIT.FAILED;
  }
  process.exitCode = code;
}
