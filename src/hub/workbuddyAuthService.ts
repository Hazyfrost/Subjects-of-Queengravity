import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import { randomUUID } from 'node:crypto';

import {
  normalizeWorkbuddyEdition,
  type WorkbuddyAuthInfo,
  type WorkbuddyEdition,
  type WorkbuddySourceId,
  type WorkbuddySourceState,
} from './types';
import {
  buildWorkbuddyProfileEnv,
  getWorkbuddyProfileAuthDir,
  getWorkbuddyProfileDir,
  editionForSourceId,
  inspectWorkbuddyLocalAuth,
  normalizeWorkbuddyAuthInfo,
  normalizeWorkbuddySourceId,
  WORKBUDDY_CLI_AUTH_FILENAME,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
} from './workbuddyProfiles';
import {
  classifyCliError,
  resolveCliBinary,
  launchWorkbuddySilentLogin,
  type ResolvedCliBinary,
  type WorkbuddyLoginEdition,
  type WorkbuddySilentLoginOptions,
  type WorkbuddySilentLoginResult,
} from './drivers/cliSubagent';

/* -------------------------------------------------------------------------- */
/* Exported types                                                              */
/* -------------------------------------------------------------------------- */

export interface WorkbuddyAcpProbeModel {
  modelId: string;
  name?: string;
  description?: string;
  credits?: string;
  meta?: Record<string, unknown>;
}

export interface WorkbuddyAcpModels {
  currentModelId: string | null;
  availableModels: WorkbuddyAcpProbeModel[];
}

export type WorkbuddyProbeOutcome =
  | 'connected_verified'
  | 'auth_expired'
  | 'account_restricted'
  | 'timeout'
  | 'network_error'
  | 'cli_unavailable'
  | 'error';

export interface WorkbuddyProbeResult {
  ok: boolean;
  outcome: WorkbuddyProbeOutcome;
  timedOut: boolean;
  sessionId?: string;
  models?: WorkbuddyAcpModels;
  error?: string;
  errorCode?: string | number;
  durationMs: number;
  exitCode?: number | null;
}

export interface ProbeWorkbuddyAcpOptions {
  profileDir: string;
  edition: WorkbuddyEdition | string;
  binary?: ResolvedCliBinary;
  resolveBinary?: () => ResolvedCliBinary;
  spawnImpl?: typeof cp.spawn;
  killTreeImpl?: (pid?: number) => void;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface RunAcpLogoutBestEffortOptions {
  profileDir: string;
  edition: WorkbuddyEdition | string;
  binary?: ResolvedCliBinary;
  resolveBinary?: () => ResolvedCliBinary;
  spawnImpl?: typeof cp.spawn;
  killTreeImpl?: (pid?: number) => void;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/* -------------------------------------------------------------------------- */
/* Shared internal helpers (PART 2 will call these by name)                    */
/* -------------------------------------------------------------------------- */

/** Build the `--acp` spawn command/args/env from a resolved CLI binary. */
function buildAcpSpawnSpec(
  binary: ResolvedCliBinary,
): { command: string; args: string[]; extraEnv: Record<string, string> } | null {
  if (!binary || !binary.available) return null;
  const rawCommand = binary.command || binary.entryJs;
  if (!rawCommand) return null;

  let command: string;
  let args: string[];

  if (binary.entryJs) {
    command =
      binary.nodePath ||
      (/^node(?:\.exe)?$/i.test(path.basename(rawCommand))
        ? rawCommand
        : process.execPath);
    args = [binary.entryJs, '--acp'];
  } else if (/\.(?:cmd|bat)$/i.test(rawCommand)) {
    command = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    args = ['/d', '/s', '/c', rawCommand, '--acp'];
  } else {
    command = rawCommand;
    args = ['--acp'];
  }

  const extraEnv: Record<string, string> = { ...(binary.spawnEnv ?? {}) };
  return { command, args, extraEnv };
}

/** Build an isolated profile env, re-asserting edition isolation after spreads. */
function buildAcpSpawnEnv(
  profileDir: string,
  edition: WorkbuddyEdition | string,
  extraEnv?: Record<string, string>,
  baseEnv?: NodeJS.ProcessEnv,
  needsElectronNodeEnv = false,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...buildWorkbuddyProfileEnv(profileDir, edition, baseEnv ?? process.env),
    ...(extraEnv ?? {}),
  };
  if (normalizeWorkbuddyEdition(edition) === 'intl') {
    delete env.CODEBUDDY_INTERNET_ENVIRONMENT;
    delete env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT;
  } else {
    env.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal';
    env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT = 'internal';
  }
  if (needsElectronNodeEnv && !env.ELECTRON_RUN_AS_NODE) {
    const isElectronRuntime =
      Boolean(process.versions?.electron) ||
      !/^node(?:\.exe)?$/i.test(path.basename(process.execPath));
    if (isElectronRuntime) env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}

/** Best-effort kill of a child process tree, with an injectable killer. */
function killChildTreeBestEffort(
  child: { pid?: number; kill?: (sig?: string) => boolean } | null | undefined,
  killTreeImpl?: (pid?: number) => void,
): void {
  try {
    if (child?.pid != null) {
      if (killTreeImpl) {
        try {
          killTreeImpl(child.pid);
        } catch {
          /* ignore */
        }
      } else {
        try {
          cp.execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            timeout: 5000,
          });
        } catch {
          /* ignore */
        }
        try {
          child.kill?.('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    } else {
      try {
        child?.kill?.();
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/** Trim/strip ANSI/collapse whitespace/redact secrets, clamped to ~maxLen. */
function sanitizeAuthError(text: unknown, maxLen = 500): string {
  if (text == null) return '';
  let out = typeof text === 'string' ? text : String(text);
  out = out.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  out = out.replace(/\bBearer\s+\S+/gi, '[redacted]');
  out = out.replace(/eyJ[A-Za-z0-9._-]{22,}/g, '[redacted]');
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > maxLen) out = out.slice(0, maxLen);
  return out;
}

/** Map CLI failure text/code to a stable probe outcome. */
function classifyProbeFailureText(
  text: string,
  errorCode?: string | number,
): { outcome: WorkbuddyProbeOutcome; errorCode?: string | number } {
  if (String(errorCode) === '11140' || /\b11140\b/.test(text)) {
    return { outcome: 'account_restricted', errorCode: 11140 };
  }
  const cat = classifyCliError(undefined, text || '');
  if (cat === 'auth_expired') {
    return { outcome: 'auth_expired', errorCode };
  }
  if (cat === 'account_restricted') {
    return { outcome: 'account_restricted', errorCode: 11140 };
  }
  if (
    /authentication\s+required|use\s+\/login|401|unauthorized|invalid\s+token|token\s+expired|not\s+logged\s+in/i.test(
      text,
    )
  ) {
    return { outcome: 'auth_expired', errorCode };
  }
  if (
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch\s+failed|socket\s+hang\s+up|network\s+error|getaddrinfo/i.test(
      text,
    )
  ) {
    return { outcome: 'network_error', errorCode };
  }
  return { outcome: 'error' };
}

/** Remove the session's `.jsonl` transcript from every project dir. Never throws. */
function cleanupProbeSessionJsonl(profileDir: string, sessionId?: string): void {
  if (!profileDir || !sessionId || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return;
  const root = path.join(profileDir, '.codebuddy', 'projects');
  const target = `${sessionId}.jsonl`;
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isFile()) {
          if (entry.name === target) {
            try {
              fs.unlinkSync(full);
            } catch {
              /* ignore */
            }
          }
        } else if (entry.isDirectory()) {
          walk(full, depth + 1);
        }
      } catch {
        /* ignore */
      }
    }
  };
  try {
    walk(root, 0);
  } catch {
    /* ignore */
  }
}

/** Delete legacy auth artifacts from a profile's CLI auth dir. */
function clearAuthDirOldCredentials(profileDir: string): number {
  let deleted = 0;
  const authDir = getWorkbuddyProfileAuthDir(profileDir);
  try {
    if (fs.existsSync(authDir)) {
      for (const name of fs.readdirSync(authDir)) {
        if (
          /^Tencent-Cloud\.coding-copilot/i.test(name) ||
          /\.logout-origin\.json$/i.test(name) ||
          name === '.device-report'
        ) {
          try {
            fs.rmSync(path.join(authDir, name), { recursive: true, force: true });
            deleted += 1;
          } catch {
            /* ignore */
          }
        }
      }
    }
  } catch {
    /* ignore */
  }
  for (const extra of [
    path.join(profileDir, '.codebuddy', '.device-report'),
    path.join(profileDir, '.device-report'),
  ]) {
    try {
      if (fs.existsSync(extra)) {
        fs.rmSync(extra, { recursive: true, force: true });
        deleted += 1;
      }
    } catch {
      /* ignore */
    }
  }
  return deleted;
}

const AUTH_TOKEN_KEY_RE_LOCAL = /^(?:access_?token|refresh_?token)$/i;

/** Recursively delete token keys from a parsed JSON value. Returns true if changed. */
function mutateAuthTokensInParsed(value: unknown, depth = 0): boolean {
  if (depth > 20) return false;
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      if (mutateAuthTokensInParsed(item, depth + 1)) changed = true;
    }
    return changed;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    let changed = false;
    for (const key of Object.keys(obj)) {
      if (AUTH_TOKEN_KEY_RE_LOCAL.test(key)) {
        delete obj[key];
        changed = true;
      } else if (mutateAuthTokensInParsed(obj[key], depth + 1)) {
        changed = true;
      }
    }
    return changed;
  }
  return false;
}

function writeTextAtomic(file: string, content: string | Buffer): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.writeFileSync(file, content);
    } catch {
      /* ignore */
    }
  }
}

/** Strip auth token keys from all readable JSON files under a local-storage dir. */
function clearLocalStorageAuthTokens(localStorageDir: string): number {
  let changedFiles = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 10) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          let stat: fs.Stats;
          try {
            stat = fs.statSync(full);
          } catch {
            continue;
          }
          if (!stat.isFile() || stat.size > 4 * 1024 * 1024) continue;
          let text: string;
          try {
            text = fs.readFileSync(full, 'utf8');
          } catch {
            continue;
          }
          if (!text.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            continue;
          }
          if (mutateAuthTokensInParsed(parsed)) {
            writeTextAtomic(full, JSON.stringify(parsed));
            changedFiles += 1;
          }
        }
      } catch {
        /* ignore */
      }
    }
  };
  try {
    walk(localStorageDir, 0);
  } catch {
    /* ignore */
  }
  return changedFiles;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMergeJson(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > 20) return { ...base, ...overlay };
  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(overlay)) {
    const overlayValue = overlay[key];
    const baseValue = result[key];
    if (isPlainObject(overlayValue) && isPlainObject(baseValue)) {
      result[key] = deepMergeJson(baseValue, overlayValue, depth + 1);
    } else {
      result[key] = overlayValue;
    }
  }
  return result;
}

/** Merge staging local-storage over old (token keys stripped first). */
function mergeLocalStorageAuth(oldLocalDir: string, stagingLocalDir: string): void {
  try {
    clearLocalStorageAuthTokens(oldLocalDir);
  } catch {
    /* ignore */
  }
  let stagingExists = false;
  try {
    stagingExists = fs.existsSync(stagingLocalDir);
  } catch {
    return;
  }
  if (!stagingExists) return;

  const walk = (dir: string, relBase: string, depth: number): void => {
    if (depth > 10) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const src = path.join(dir, entry.name);
      const rel = relBase ? path.join(relBase, entry.name) : entry.name;
      try {
        if (entry.isDirectory()) {
          walk(src, rel, depth + 1);
        } else if (entry.isFile()) {
          const dest = path.join(oldLocalDir, rel);
          let stagingIsObject = false;
          let parsedStaging: unknown;
          try {
            parsedStaging = JSON.parse(fs.readFileSync(src, 'utf8'));
            stagingIsObject = isPlainObject(parsedStaging);
          } catch {
            /* not parseable */
          }
          let oldIsObject = false;
          let parsedOld: unknown;
          if (stagingIsObject) {
            try {
              if (fs.existsSync(dest)) {
                parsedOld = JSON.parse(fs.readFileSync(dest, 'utf8'));
                oldIsObject = isPlainObject(parsedOld);
              }
            } catch {
              /* not parseable */
            }
          }
          if (stagingIsObject && oldIsObject) {
            try {
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              const merged = deepMergeJson(
                parsedOld as Record<string, unknown>,
                parsedStaging as Record<string, unknown>,
              );
              writeTextAtomic(dest, JSON.stringify(merged));
            } catch {
              /* ignore */
            }
          } else {
            try {
              fs.mkdirSync(path.dirname(dest), { recursive: true });
            } catch {
              /* ignore */
            }
            try {
              writeTextAtomic(dest, fs.readFileSync(src));
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
  };
  try {
    walk(stagingLocalDir, '', 0);
  } catch {
    /* ignore */
  }
}

/** Copy staging CLI auth dir into an old profile, clearing legacy creds first. */
function copyAuthDirIntoProfile(
  stagingProfileDir: string,
  oldProfileDir: string,
): void {
  const srcAuth = getWorkbuddyProfileAuthDir(stagingProfileDir);
  const dstAuth = getWorkbuddyProfileAuthDir(oldProfileDir);
  try {
    clearAuthDirOldCredentials(oldProfileDir);
  } catch {
    /* ignore */
  }
  let srcExists = false;
  try {
    srcExists = fs.existsSync(srcAuth);
  } catch {
    return;
  }
  if (!srcExists) return;
  try {
    fs.mkdirSync(dstAuth, { recursive: true });
  } catch {
    /* ignore */
  }
  const walk = (dir: string, relBase: string, depth: number): void => {
    if (depth > 20) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const src = path.join(dir, entry.name);
      const rel = relBase ? path.join(relBase, entry.name) : entry.name;
      const dest = path.join(dstAuth, rel);
      try {
        if (entry.isDirectory()) {
          try {
            fs.mkdirSync(dest, { recursive: true });
          } catch {
            /* ignore */
          }
          walk(src, rel, depth + 1);
        } else if (entry.isFile()) {
          writeTextAtomic(dest, fs.readFileSync(src));
        }
      } catch {
        /* ignore */
      }
    }
  };
  try {
    walk(srcAuth, '', 0);
  } catch {
    /* ignore */
  }
}

/* -------------------------------------------------------------------------- */
/* ACP probe / logout                                                          */
/* -------------------------------------------------------------------------- */

function parseAcpModels(raw: unknown): WorkbuddyAcpModels {
  const empty: WorkbuddyAcpModels = { currentModelId: null, availableModels: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const obj = raw as Record<string, unknown>;
  const currentModelId =
    typeof obj.currentModelId === 'string'
      ? obj.currentModelId
      : typeof obj.current_model_id === 'string'
        ? obj.current_model_id
        : null;
  const rawModels = Array.isArray(obj.availableModels)
    ? obj.availableModels
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  const availableModels: WorkbuddyAcpProbeModel[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, any>;
    const modelId =
      typeof m.modelId === 'string'
        ? m.modelId
        : typeof m.id === 'string'
          ? m.id
          : '';
    if (!modelId) continue;
    const out: WorkbuddyAcpProbeModel = { modelId };
    if (typeof m.name === 'string') out.name = m.name;
    if (typeof m.description === 'string') out.description = m.description;
    const meta =
      m._meta && typeof m._meta === 'object' && !Array.isArray(m._meta)
        ? (m._meta as Record<string, unknown>)
        : undefined;
    const credits =
      meta && typeof meta.credits === 'string'
        ? meta.credits
        : typeof m.credits === 'string'
          ? m.credits
          : undefined;
    if (credits !== undefined) out.credits = credits;
    if (meta) out.meta = meta;
    availableModels.push(out);
  }
  return { currentModelId, availableModels };
}

/** Probe a WorkBuddy CLI over newline-delimited JSON-RPC to verify ACP auth. */
export async function probeWorkbuddyAcp(
  options: ProbeWorkbuddyAcpOptions,
): Promise<WorkbuddyProbeResult> {
  const nowFn = options.now ?? Date.now;
  const started = nowFn();
  const duration = (): number => Math.max(0, nowFn() - started);
  const timeoutMs = options.timeoutMs ?? 15000;
  const edition = options.edition;

  let binary: ResolvedCliBinary;
  try {
    binary = options.binary ?? options.resolveBinary?.() ?? resolveCliBinary();
  } catch {
    binary = null;
  }
  const spec = buildAcpSpawnSpec(binary);
  if (!spec) {
    return {
      ok: false,
      outcome: 'cli_unavailable',
      timedOut: false,
      error: 'WorkBuddy CLI 不可用',
      durationMs: duration(),
    };
  }

  const cwd = path.join(options.profileDir, '.probe-cwd');
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch {
    /* best effort: still attempt spawn */
  }

  const needsElectronNodeEnv = Boolean(binary.entryJs && !binary.nodePath);
  let env: NodeJS.ProcessEnv;
  try {
    env = buildAcpSpawnEnv(
      options.profileDir,
      edition,
      spec.extraEnv,
      options.env,
      needsElectronNodeEnv,
    );
  } catch {
    return {
      ok: false,
      outcome: 'error',
      timedOut: false,
      error: 'WorkBuddy 环境准备失败',
      durationMs: duration(),
    };
  }

  const spawnOptions = {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  };

  return await new Promise<WorkbuddyProbeResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let child: cp.ChildProcess | null = null;
    let sessionId: string | undefined;
    let stdoutTail = '';
    let stderrTail = '';

    const complete = (result: WorkbuddyProbeResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try {
          clearTimeout(timer);
        } catch {
          /* ignore */
        }
        timer = null;
      }
      try {
        killChildTreeBestEffort(child as any, options.killTreeImpl);
      } catch {
        /* ignore */
      }
      if (sessionId) {
        try {
          cleanupProbeSessionJsonl(options.profileDir, sessionId);
        } catch {
          /* ignore */
        }
      }
      resolve(result);
    };

    const send = (frame: unknown): void => {
      try {
        (child?.stdin as any)?.write?.(`${JSON.stringify(frame)}\n`);
      } catch {
        /* ignore */
      }
    };

    const handleLine = (line: string): void => {
      if (settled) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.id === 1) {
        if (msg.error) {
          const text = sanitizeAuthError(
            msg.error?.message ?? msg.error?.data ?? msg.error,
          );
          const classified = classifyProbeFailureText(text, msg.error?.code);
          complete({
            ok: false,
            outcome: classified.outcome,
            timedOut: false,
            durationMs: duration(),
            error: text || 'WorkBuddy 初始化失败',
            ...(classified.errorCode !== undefined
              ? { errorCode: classified.errorCode }
              : {}),
          });
          return;
        }
        send({
          jsonrpc: '2.0',
          id: 2,
          method: 'session/new',
          params: { cwd, mcpServers: [] },
        });
        return;
      }

      if (msg.id === 2) {
        if (msg.error) {
          const text = sanitizeAuthError(
            msg.error?.message ?? msg.error?.data ?? msg.error,
          );
          const classified = classifyProbeFailureText(text, msg.error?.code);
          complete({
            ok: false,
            outcome: classified.outcome,
            timedOut: false,
            durationMs: duration(),
            error: text || 'WorkBuddy 会话创建失败',
            ...(classified.errorCode !== undefined
              ? { errorCode: classified.errorCode }
              : {}),
          });
          return;
        }
        const result = msg.result ?? {};
        sessionId =
          typeof result.sessionId === 'string'
            ? result.sessionId
            : typeof result.session_id === 'string'
              ? result.session_id
              : undefined;
        complete({
          ok: true,
          outcome: 'connected_verified',
          timedOut: false,
          ...(sessionId ? { sessionId } : {}),
          models: parseAcpModels(result.models),
          durationMs: duration(),
        });
      }
    };

    const handleExit = (code: number | null): void => {
      if (settled) return;
      const combined = `${stderrTail}\n${stdoutTail}`.trim();
      if (!combined && code === 0) {
        complete({
          ok: false,
          outcome: 'error',
          timedOut: false,
          error: 'WorkBuddy CLI 未返回有效响应',
          durationMs: duration(),
          exitCode: code,
        });
        return;
      }
      const classified = classifyProbeFailureText(combined, code ?? undefined);
      complete({
        ok: false,
        outcome: classified.outcome,
        timedOut: false,
        durationMs: duration(),
        error: sanitizeAuthError(combined || `WorkBuddy CLI exited (${code ?? 'unknown'})`),
        ...(classified.errorCode !== undefined
          ? { errorCode: classified.errorCode }
          : {}),
        exitCode: code,
      });
    };

    try {
      child = (options.spawnImpl ?? cp.spawn)(
        spec.command,
        spec.args,
        spawnOptions as cp.SpawnOptions,
      );
    } catch (err: any) {
      complete({
        ok: false,
        outcome: 'cli_unavailable',
        timedOut: false,
        durationMs: duration(),
        error: sanitizeAuthError(err?.message ?? err),
      });
      return;
    }

    const stdout = (child as any)?.stdout;
    const stderr = (child as any)?.stderr;
    try {
      stdout?.setEncoding?.('utf8');
    } catch {
      /* ignore */
    }
    try {
      stderr?.setEncoding?.('utf8');
    } catch {
      /* ignore */
    }

    let stdoutBuffer = '';
    try {
      stdout?.on?.('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
        stdoutTail = `${stdoutTail}${text}`.slice(-2000);
        stdoutBuffer += text;
        let idx: number;
        while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
          const line = stdoutBuffer.slice(0, idx);
          stdoutBuffer = stdoutBuffer.slice(idx + 1);
          handleLine(line);
        }
      });
    } catch {
      /* ignore */
    }
    try {
      stderr?.on?.('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
        stderrTail = `${stderrTail}${text}`.slice(-2000);
      });
    } catch {
      /* ignore */
    }
    try {
      (child?.stdin as any)?.on?.('error', () => {});
    } catch {
      /* ignore */
    }

    try {
      (child as any)?.on?.('error', (err: any) => {
        if (settled) return;
        const code = err?.code as string | undefined;
        const outcome: WorkbuddyProbeOutcome =
          code === 'ENOENT'
            ? 'cli_unavailable'
            : classifyProbeFailureText(err?.message ?? '').outcome;
        complete({
          ok: false,
          outcome,
          timedOut: false,
          durationMs: duration(),
          error: sanitizeAuthError(err?.message ?? err ?? 'WorkBuddy CLI 启动失败'),
          ...(code ? { errorCode: code } : {}),
        });
      });
    } catch {
      /* ignore */
    }
    try {
      (child as any)?.on?.('close', (code: number | null) => handleExit(code));
    } catch {
      /* ignore */
    }
    try {
      (child as any)?.on?.('exit', (code: number | null) => {
        if (settled) return;
        setImmediate(() => handleExit(code));
      });
    } catch {
      /* ignore */
    }

    timer = setTimeout(() => {
      if (settled) return;
      complete({
        ok: false,
        outcome: 'timeout',
        timedOut: true,
        error: 'WorkBuddy 验证超时',
        durationMs: duration(),
      });
    }, timeoutMs);

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
  });
}

/** Best-effort ACP logout; always resolves boolean, never throws. */
export async function runAcpLogoutBestEffort(
  options: RunAcpLogoutBestEffortOptions,
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 5000;

  let binary: ResolvedCliBinary;
  try {
    binary = options.binary ?? options.resolveBinary?.() ?? resolveCliBinary();
  } catch {
    return false;
  }
  const spec = buildAcpSpawnSpec(binary);
  if (!spec) return false;

  const cwd = path.join(options.profileDir, '.probe-cwd');
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch {
    /* best effort */
  }

  const needsElectronNodeEnv = Boolean(binary.entryJs && !binary.nodePath);
  let env: NodeJS.ProcessEnv;
  try {
    env = buildAcpSpawnEnv(
      options.profileDir,
      options.edition,
      spec.extraEnv,
      options.env,
      needsElectronNodeEnv,
    );
  } catch {
    return false;
  }

  const spawnOptions = {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  };

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let child: cp.ChildProcess | null = null;
    let buffer = '';

    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try {
          clearTimeout(timer);
        } catch {
          /* ignore */
        }
        timer = null;
      }
      try {
        killChildTreeBestEffort(child as any, options.killTreeImpl);
      } catch {
        /* ignore */
      }
      resolve(value);
    };

    const send = (frame: unknown): void => {
      try {
        (child?.stdin as any)?.write?.(`${JSON.stringify(frame)}\n`);
      } catch {
        /* ignore */
      }
    };

    const handleLine = (line: string): void => {
      if (settled) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id === 1) {
        send({ jsonrpc: '2.0', id: 2, method: 'logout', params: {} });
        return;
      }
      if (msg.id === 2) {
        finish(!msg.error);
      }
    };

    try {
      child = (options.spawnImpl ?? cp.spawn)(
        spec.command,
        spec.args,
        spawnOptions as cp.SpawnOptions,
      );
    } catch {
      finish(false);
      return;
    }

    const stdout = (child as any)?.stdout;
    try {
      stdout?.setEncoding?.('utf8');
    } catch {
      /* ignore */
    }
    try {
      stdout?.on?.('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
        buffer += text;
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          handleLine(line);
        }
      });
    } catch {
      /* ignore */
    }
    try {
      (child?.stdin as any)?.on?.('error', () => {});
    } catch {
      /* ignore */
    }
    try {
      (child as any)?.on?.('error', () => finish(false));
    } catch {
      /* ignore */
    }
    try {
      (child as any)?.on?.('close', () => finish(false));
    } catch {
      /* ignore */
    }
    try {
      (child as any)?.on?.('exit', () => {
        if (settled) return;
        setImmediate(() => finish(false));
      });
    } catch {
      /* ignore */
    }

    timer = setTimeout(() => finish(false), timeoutMs);

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
  });
}

/* -------------------------------------------------------------------------- */
/* PART 2 — WorkbuddyAuthService (login / probe / logout)                     */
/* -------------------------------------------------------------------------- */

export interface WorkbuddyLoginOptions {
  forceReauth?: boolean;
  openExternal?: (url: string) => void | Promise<unknown>;
  binary?: ResolvedCliBinary;
}

export interface WorkbuddyLoginResult {
  ok: boolean;
  mode: 'already_connected' | 'cli_silent' | 'failed' | 'browser_fallback';
  sourceId?: WorkbuddySourceId;
  edition?: WorkbuddyEdition;
  loggedIn?: boolean;
  alreadyLoggedIn?: boolean;
  deduped?: boolean;
  message?: string;
  error?: string;
  auth?: WorkbuddyAuthInfo;
  models?: WorkbuddyAcpModels;
  stagingCleaned?: boolean;
}

export interface WorkbuddyLogoutResult {
  ok: boolean;
  sourceId?: WorkbuddySourceId;
  edition?: WorkbuddyEdition;
  auth?: WorkbuddyAuthInfo;
  error?: string;
  message?: string;
}

export interface WorkbuddyAuthServiceStore {
  getState: () => {
    workbuddySources?: Partial<Record<WorkbuddySourceId, WorkbuddySourceState>>;
    workbuddy?: WorkbuddySourceState;
  };
  setWorkbuddyConfig: (patch: Partial<WorkbuddySourceState>, sourceId?: string) => unknown;
}

export interface WorkbuddyAuthServiceOptions {
  hubDir: string;
  store: WorkbuddyAuthServiceStore;
  quota?: unknown;
  resolveBinary?: () => ResolvedCliBinary;
  spawnImpl?: typeof cp.spawn;
  killTreeImpl?: (pid?: number) => void;
  launchSilentLogin?: (
    edition: WorkbuddyLoginEdition | string,
    options: WorkbuddySilentLoginOptions,
  ) => WorkbuddySilentLoginResult;
  openExternal?: (url: string) => void | Promise<unknown>;
  onBroadcast?: () => void;
  broadcastState?: () => void;
  now?: () => number;
  probeTimeoutMs?: number;
  loginTimeoutMs?: number;
  probeImpl?: typeof probeWorkbuddyAcp;
  /** Injectable knobs for staging-dir cleanup retries (tests drive this without real sleeps). */
  stagingCleanup?: WorkbuddyStagingCleanupOptions;
}

/* -------------------------------------------------------------------------- */
/* Staging cleanup resilience                                                  */
/* -------------------------------------------------------------------------- */

export interface WorkbuddyStagingCleanupOptions {
  /** Bounded number of rm attempts (default 4, clamped to 1..8). */
  attempts?: number;
  /** First backoff delay in ms (default 150). */
  baseDelayMs?: number;
  /** Upper bound for a single backoff delay in ms (default 800). */
  maxDelayMs?: number;
  /** Delay before the best-effort deferred retry fires (default 5000). */
  delayedRetryDelayMs?: number;
  /** Skip scheduling the deferred retry timer. */
  disableDelayedRetry?: boolean;
  /** Injected removal (defaults to async fs.promises.rm recursive+force). */
  rmImpl?: (target: string) => void | Promise<void>;
  /** Injected existence probe (defaults to fs.existsSync). */
  existsImpl?: (target: string) => boolean;
  /** Injected backoff sleep (defaults to setTimeout). */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Injected scheduler for the deferred retry (defaults to unref'd setTimeout). */
  scheduleImpl?: (fn: () => void, delayMs: number) => void;
}

export function getLoginStagingRoot(hubDir: string): string {
  return path.join(hubDir, 'profiles', '.login-staging');
}

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Strict guard: target must resolve strictly inside `<hubDir>/profiles/.login-staging`. */
function isPathUnderLoginStaging(hubDir: string, target: string): boolean {
  try {
    if (!hubDir || !target) return false;
    const root = normalizeForCompare(getLoginStagingRoot(hubDir));
    const resolved = normalizeForCompare(target);
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    return resolved !== root && resolved.startsWith(prefix);
  } catch {
    return false;
  }
}

function defaultStagingSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function defaultScheduleDeferred(fn: () => void, delayMs: number): void {
  const timer = setTimeout(() => {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }, delayMs) as unknown as { unref?: () => void };
  try {
    timer?.unref?.();
  } catch {
    /* ignore */
  }
}

async function runStagingRemovalAttempts(
  target: string,
  opts: WorkbuddyStagingCleanupOptions,
  attempts: number,
): Promise<boolean> {
  const rmImpl =
    opts.rmImpl ?? ((p: string) => fs.promises.rm(p, { recursive: true, force: true }));
  const existsImpl = opts.existsImpl ?? ((p: string) => fs.existsSync(p));
  const sleepImpl = opts.sleepImpl ?? defaultStagingSleep;
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? 150);
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 800);
  for (let i = 0; i < attempts; i++) {
    // EBUSY / EPERM / ENOTEMPTY (and any other transient lock) are tolerated: never throw.
    try {
      await rmImpl(target);
    } catch {
      /* ignore */
    }
    try {
      if (!existsImpl(target)) return true;
    } catch {
      /* ignore */
    }
    if (i < attempts - 1) {
      try {
        await sleepImpl(Math.min(maxDelayMs, baseDelayMs * 2 ** i));
      } catch {
        /* ignore */
      }
    }
  }
  try {
    return !existsImpl(target);
  } catch {
    return false;
  }
}

/**
 * Bounded async retry removal of a single staging dir.
 * Never throws; returns true only when the path no longer exists after the attempts.
 * On persistent failure a best-effort deferred retry is scheduled via an unref'd timer.
 */
export async function cleanupLoginStagingDir(
  hubDir: string,
  target: string,
  opts: WorkbuddyStagingCleanupOptions = {},
): Promise<boolean> {
  if (!isPathUnderLoginStaging(hubDir, target)) return false;
  const attempts = Math.min(8, Math.max(1, Math.floor(opts.attempts ?? 4)));
  let cleaned = false;
  try {
    cleaned = await runStagingRemovalAttempts(target, opts, attempts);
  } catch {
    cleaned = false;
  }
  if (cleaned) return true;
  if (opts.disableDelayedRetry) return false;
  const delayMs = Math.max(0, opts.delayedRetryDelayMs ?? 5000);
  const schedule = opts.scheduleImpl ?? defaultScheduleDeferred;
  try {
    schedule(() => {
      void runStagingRemovalAttempts(target, opts, attempts).catch(() => undefined);
    }, delayMs);
  } catch {
    /* ignore */
  }
  return false;
}

/**
 * Best-effort cleanup of stale staging dirs belonging to a single source.
 * Only `wb-cn-*` / `wb-intl-*` dirs of this source are touched; the active lease dir
 * and the other source's dirs are always preserved.
 */
export async function cleanupStaleLoginStagingDirs(
  hubDir: string,
  sourceId: string | WorkbuddySourceId,
  activeStagingDir?: string,
  opts: WorkbuddyStagingCleanupOptions = {},
): Promise<string[]> {
  const removed: string[] = [];
  const canonical = normalizeWorkbuddySourceId(sourceId);
  if (!canonical) return removed;
  const prefix = canonical === WORKBUDDY_SOURCE_INTL ? 'wb-intl-' : 'wb-cn-';
  const root = getLoginStagingRoot(hubDir);
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return removed;
  }
  const active = activeStagingDir ? normalizeForCompare(activeStagingDir) : '';
  const staleOpts: WorkbuddyStagingCleanupOptions = { ...opts, disableDelayedRetry: true };
  for (const entry of entries) {
    const name = entry.name;
    if (!name.startsWith(prefix)) continue;
    const full = path.join(root, name);
    let isDir = false;
    try {
      isDir = entry.isDirectory() || fs.statSync(full).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    if (!isPathUnderLoginStaging(hubDir, full)) continue;
    if (active && normalizeForCompare(full) === active) continue;
    const cleaned = await cleanupLoginStagingDir(hubDir, full, staleOpts);
    if (cleaned) removed.push(name);
  }
  return removed;
}

interface ActiveLoginLease {
  sourceId: WorkbuddySourceId;
  stagingDir: string;
  cancel?: () => void;
}

let activeLoginLease: ActiveLoginLease | null = null;
const activeLoginSources = new Set<WorkbuddySourceId>();
const activeLogoutSources = new Set<WorkbuddySourceId>();
let cancelActiveLoginWaiter: (() => void) | null = null;

export function cancelActiveWorkbuddyAuthLogin(): boolean {
  const lease = activeLoginLease;
  if (!lease) return false;
  try {
    lease.cancel?.();
  } catch {
    /* ignore */
  }
  try {
    cancelActiveLoginWaiter?.();
  } catch {
    /* ignore */
  }
  return true;
}

function authNowMs(options: WorkbuddyAuthServiceOptions): number {
  return (options.now ?? Date.now)();
}

function authBroadcast(options: WorkbuddyAuthServiceOptions): void {
  try {
    (options.onBroadcast ?? options.broadcastState)?.();
  } catch {
    /* ignore */
  }
}

function authGetForSource(
  options: WorkbuddyAuthServiceOptions,
  sourceId: string | WorkbuddySourceId,
): WorkbuddyAuthInfo | undefined {
  const canonical = normalizeWorkbuddySourceId(sourceId);
  if (!canonical) return undefined;
  try {
    const state = options.store.getState();
    const raw =
      state.workbuddySources?.[canonical]?.auth ??
      (canonical === WORKBUDDY_SOURCE_CN ? state.workbuddy?.auth : undefined);
    if (!raw) return undefined;
    return normalizeWorkbuddyAuthInfo(raw);
  } catch {
    return undefined;
  }
}

function authSet(
  options: WorkbuddyAuthServiceOptions,
  sourceId: WorkbuddySourceId,
  auth: WorkbuddyAuthInfo,
): WorkbuddyAuthInfo {
  const normalized = normalizeWorkbuddyAuthInfo(auth);
  try {
    options.store.setWorkbuddyConfig({ auth: normalized }, sourceId);
  } catch {
    /* ignore */
  }
  authBroadcast(options);
  return normalized;
}

async function authRunProbe(
  options: WorkbuddyAuthServiceOptions,
  profileDir: string,
  edition: WorkbuddyEdition,
  opts?: { timeoutMs?: number; binary?: ResolvedCliBinary },
): Promise<WorkbuddyProbeResult> {
  try {
    const timeoutMs = opts?.timeoutMs ?? options.probeTimeoutMs;
    const runner = options.probeImpl ?? probeWorkbuddyAcp;
    return await runner({
      profileDir,
      edition,
      ...(opts?.binary ? { binary: opts.binary } : {}),
      ...(options.resolveBinary ? { resolveBinary: options.resolveBinary } : {}),
      ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
      ...(options.killTreeImpl ? { killTreeImpl: options.killTreeImpl } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      outcome: 'error',
      timedOut: false,
      error: sanitizeAuthError(err),
      durationMs: 0,
    };
  }
}

async function authProbe(
  options: WorkbuddyAuthServiceOptions,
  sourceId: string | WorkbuddySourceId,
  opts?: { timeoutMs?: number; binary?: ResolvedCliBinary },
): Promise<WorkbuddyProbeResult> {
  const canonical = normalizeWorkbuddySourceId(sourceId);
  if (!canonical) {
    return { ok: false, outcome: 'error', timedOut: false, error: 'invalid_source', durationMs: 0 };
  }
  const profileDir = getWorkbuddyProfileDir(options.hubDir, canonical);
  const edition = editionForSourceId(canonical) as WorkbuddyEdition;
  const result = await authRunProbe(options, profileDir, edition, opts);
  const nowIso = new Date(authNowMs(options)).toISOString();
  if (result.ok && result.outcome === 'connected_verified') {
    authSet(options, canonical, { state: 'connected_verified', verifiedAt: nowIso });
  } else if (result.outcome === 'auth_expired') {
    authSet(options, canonical, {
      state: 'auth_expired',
      verifiedAt: null,
      lastAuthError: sanitizeAuthError(result.error || 'Authentication required'),
      ...(result.errorCode !== undefined ? { lastErrorCode: result.errorCode } : {}),
    });
  } else if (result.outcome === 'account_restricted') {
    authSet(options, canonical, {
      state: 'account_restricted',
      verifiedAt: null,
      lastAuthError: sanitizeAuthError(result.error || 'Account restricted (11140)'),
      lastErrorCode: result.errorCode !== undefined ? result.errorCode : 11140,
    });
  } else {
    const existing = authGetForSource(options, canonical);
    if (existing) {
      authSet(options, canonical, {
        ...existing,
        lastProbeError: sanitizeAuthError(result.error || result.outcome),
      });
    } else {
      authBroadcast(options);
    }
  }
  return result;
}

async function authRunStagingLogin(
  options: WorkbuddyAuthServiceOptions,
  edition: WorkbuddyEdition,
  sourceId: WorkbuddySourceId,
  stagingDir: string,
  lease: ActiveLoginLease,
  opts: WorkbuddyLoginOptions,
): Promise<{ ok: boolean; message?: string }> {
  const launcher = options.launchSilentLogin ?? launchWorkbuddySilentLogin;
  const timeoutMs = options.loginTimeoutMs ?? 120_000;
  return await new Promise<{ ok: boolean; message?: string }>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelFn: (() => void) | undefined;
    const finish = (ok: boolean, message?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      cancelActiveLoginWaiter = null;
      resolve(message !== undefined ? { ok, message } : { ok });
    };
    timer = setTimeout(() => {
      try {
        cancelFn?.();
      } catch {
        /* ignore */
      }
      finish(false, 'WorkBuddy 登录超时');
    }, timeoutMs);
    const effectiveOpenExternal = opts.openExternal ?? options.openExternal;
    let result: WorkbuddySilentLoginResult;
    try {
      result = launcher(edition as WorkbuddyLoginEdition, {
        sourceId,
        profileDir: stagingDir,
        forceReauth: true,
        timeoutMs,
        ...(opts.binary ? { binary: opts.binary } : {}),
        ...(options.resolveBinary ? { resolveBinary: options.resolveBinary } : {}),
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
        ...(effectiveOpenExternal ? { openExternal: effectiveOpenExternal } : {}),
        onStatus: (info) => {
          if (info.status === 'error') {
            finish(false, info.message || 'WorkBuddy 登录失败或已取消');
          }
        },
        onComplete: (info) => {
          if (info.loggedIn === false) finish(false, 'WorkBuddy 登录失败或已取消');
          else finish(true);
        },
      });
    } catch (err) {
      finish(false, sanitizeAuthError(err));
      return;
    }
    cancelFn = result?.cancel;
    lease.cancel = cancelFn;
    cancelActiveLoginWaiter = () => {
      try {
        cancelFn?.();
      } catch {
        /* ignore */
      }
      finish(false, 'WorkBuddy 登录已取消');
    };
    if (!settled) {
      if (
        result &&
        (result.ok === false ||
          result.alreadyLoggedIn ||
          result.deduped ||
          result.mode === 'browser_fallback')
      ) {
        finish(false, result.message || 'WorkBuddy 登录失败或已取消');
      }
    }
  });
}

async function authLogin(
  options: WorkbuddyAuthServiceOptions,
  sourceId: string | WorkbuddySourceId,
  opts: WorkbuddyLoginOptions = {},
): Promise<WorkbuddyLoginResult> {
  const canonical = normalizeWorkbuddySourceId(sourceId);
  if (!canonical) return { ok: false, mode: 'failed', error: 'invalid_source' };
  const edition = editionForSourceId(canonical) as WorkbuddyEdition;
  const profileDir = getWorkbuddyProfileDir(options.hubDir, canonical);
  if (activeLoginLease) {
    return {
      ok: true,
      mode: 'cli_silent',
      deduped: true,
      message: 'WorkBuddy 登录正在进行中',
      sourceId: canonical,
      edition,
    };
  }
  const lease: ActiveLoginLease = { sourceId: canonical, stagingDir: '' };
  activeLoginLease = lease;
  activeLoginSources.add(canonical);
  let stagingDir: string | undefined;
  let stagingSwapped = false;
  const cleanupOpts = options.stagingCleanup ?? {};
  const cleanupStaging = async (target: string | undefined): Promise<boolean> => {
    if (!target) return true;
    try {
      return await cleanupLoginStagingDir(options.hubDir, target, cleanupOpts);
    } catch {
      return false;
    }
  };
  try {
    if (!opts.forceReauth) {
      let localValid = false;
      try {
        localValid = inspectWorkbuddyLocalAuth(profileDir).valid;
      } catch {
        localValid = false;
      }
      if (localValid) {
        const probeRes = await authProbe(
          options,
          canonical,
          opts.binary ? { binary: opts.binary } : undefined,
        );
        if (probeRes.ok) {
          return {
            ok: true,
            mode: 'already_connected',
            loggedIn: true,
            alreadyLoggedIn: true,
            sourceId: canonical,
            edition,
            auth: authGetForSource(options, canonical),
            ...(probeRes.models ? { models: probeRes.models } : {}),
          };
        }
        if (probeRes.outcome === 'account_restricted') {
          return {
            ok: false,
            mode: 'failed',
            error: 'account_restricted',
            message: probeRes.error,
            sourceId: canonical,
            edition,
            auth: authGetForSource(options, canonical),
          };
        }
        if (probeRes.outcome !== 'auth_expired') {
          return {
            ok: false,
            mode: 'failed',
            error: probeRes.outcome,
            message: probeRes.error,
            sourceId: canonical,
            edition,
            auth: authGetForSource(options, canonical),
          };
        }
      }
    }
    try {
      await cleanupStaleLoginStagingDirs(options.hubDir, canonical, lease.stagingDir, cleanupOpts);
    } catch {
      /* best effort */
    }
    stagingDir = path.join(
      options.hubDir,
      'profiles',
      '.login-staging',
      `${canonical === WORKBUDDY_SOURCE_INTL ? 'wb-intl' : 'wb-cn'}-${randomUUID()}`,
    );
    fs.mkdirSync(stagingDir, { recursive: true });
    lease.stagingDir = stagingDir;
    const staged = await authRunStagingLogin(options, edition, canonical, stagingDir, lease, opts);
    if (!staged.ok) {
      await cleanupStaging(stagingDir);
      stagingDir = undefined;
      return {
        ok: false,
        mode: 'failed',
        error: staged.message || 'login_failed',
        message: staged.message,
        sourceId: canonical,
        edition,
      };
    }
    const stagingProbe = await authRunProbe(
      options,
      stagingDir,
      edition,
      opts.binary ? { binary: opts.binary } : undefined,
    );
    if (!stagingProbe.ok) {
      if (stagingProbe.outcome === 'auth_expired') {
        authSet(options, canonical, {
          state: 'auth_expired',
          verifiedAt: null,
          lastAuthError: sanitizeAuthError(stagingProbe.error || 'Authentication required'),
        });
      } else if (stagingProbe.outcome === 'account_restricted') {
        authSet(options, canonical, {
          state: 'account_restricted',
          verifiedAt: null,
          lastAuthError: sanitizeAuthError(stagingProbe.error || 'Account restricted (11140)'),
          lastErrorCode: 11140,
        });
      }
      await cleanupStaging(stagingDir);
      stagingDir = undefined;
      return {
        ok: false,
        mode: 'failed',
        error: stagingProbe.error || stagingProbe.outcome,
        sourceId: canonical,
        edition,
        auth: authGetForSource(options, canonical),
      };
    }
    const oldMainInfo = path.join(getWorkbuddyProfileAuthDir(profileDir), WORKBUDDY_CLI_AUTH_FILENAME);
    if (fs.existsSync(oldMainInfo)) {
      try {
        await runAcpLogoutBestEffort({
          profileDir,
          edition,
          ...(opts.binary ? { binary: opts.binary } : {}),
          ...(options.resolveBinary ? { resolveBinary: options.resolveBinary } : {}),
          ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
          ...(options.killTreeImpl ? { killTreeImpl: options.killTreeImpl } : {}),
          timeoutMs: 5000,
        });
      } catch {
        /* best effort */
      }
    }
    clearAuthDirOldCredentials(profileDir);
    copyAuthDirIntoProfile(stagingDir, profileDir);
    mergeLocalStorageAuth(
      path.join(profileDir, '.codebuddy', 'local_storage'),
      path.join(stagingDir, '.codebuddy', 'local_storage'),
    );
    await cleanupStaging(stagingDir);
    stagingSwapped = true;
    const stagingCleaned = !fs.existsSync(stagingDir);
    stagingDir = undefined;
    const auth = authSet(options, canonical, {
      state: 'connected_verified',
      verifiedAt: new Date(authNowMs(options)).toISOString(),
    });
    return {
      ok: true,
      mode: 'cli_silent',
      loggedIn: true,
      sourceId: canonical,
      edition,
      auth,
      ...(stagingProbe.models ? { models: stagingProbe.models } : {}),
      stagingCleaned,
    };
  } catch (err) {
    if (stagingDir && !stagingSwapped) {
      await cleanupStaging(stagingDir);
      stagingDir = undefined;
    }
    return {
      ok: false,
      mode: 'failed',
      error: sanitizeAuthError(err instanceof Error ? err.message : err),
      sourceId: canonical,
      edition,
    };
  } finally {
    if (stagingDir && !stagingSwapped) {
      await cleanupStaging(stagingDir);
    }
    if (activeLoginLease === lease) {
      activeLoginLease = null;
      activeLoginSources.delete(canonical);
    }
    cancelActiveLoginWaiter = null;
  }
}

async function authLogout(
  options: WorkbuddyAuthServiceOptions,
  sourceId: string | WorkbuddySourceId = WORKBUDDY_SOURCE_CN,
): Promise<WorkbuddyLogoutResult> {
  const canonical = normalizeWorkbuddySourceId(sourceId);
  if (!canonical) return { ok: false, error: 'invalid_source' };
  const edition = editionForSourceId(canonical) as WorkbuddyEdition;
  const profileDir = getWorkbuddyProfileDir(options.hubDir, canonical);
  if (
    (activeLoginLease && activeLoginLease.sourceId === canonical) ||
    activeLoginSources.has(canonical)
  ) {
    return {
      ok: false,
      sourceId: canonical,
      edition,
      error: 'login_in_progress',
      message: 'WorkBuddy 登录正在进行中',
    };
  }
  if (activeLogoutSources.has(canonical)) {
    return {
      ok: false,
      sourceId: canonical,
      edition,
      error: 'logout_in_progress',
      message: 'WorkBuddy 登出正在进行中',
    };
  }
  activeLogoutSources.add(canonical);
  try {
    const authDir = getWorkbuddyProfileAuthDir(profileDir);
    const mainInfo = path.join(authDir, WORKBUDDY_CLI_AUTH_FILENAME);
    if (fs.existsSync(mainInfo)) {
      try {
        await runAcpLogoutBestEffort({
          profileDir,
          edition,
          ...(options.resolveBinary ? { resolveBinary: options.resolveBinary } : {}),
          ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
          ...(options.killTreeImpl ? { killTreeImpl: options.killTreeImpl } : {}),
          timeoutMs: 5000,
        });
      } catch {
        /* best effort */
      }
    }
    clearAuthDirOldCredentials(profileDir);
    clearLocalStorageAuthTokens(path.join(profileDir, '.codebuddy', 'local_storage'));
    const auth = authSet(options, canonical, { state: 'disconnected', verifiedAt: null });
    return { ok: true, sourceId: canonical, edition, auth };
  } catch (err) {
    return {
      ok: false,
      sourceId: canonical,
      edition,
      error: sanitizeAuthError(err instanceof Error ? err.message : err),
    };
  } finally {
    activeLogoutSources.delete(canonical);
  }
}

export class WorkbuddyAuthService {
  private readonly options: WorkbuddyAuthServiceOptions;

  constructor(options: WorkbuddyAuthServiceOptions) {
    this.options = options;
  }

  getAuth(sourceId: string | WorkbuddySourceId): WorkbuddyAuthInfo | undefined {
    return authGetForSource(this.options, sourceId);
  }

  probe(
    sourceId: string | WorkbuddySourceId,
    opts?: { timeoutMs?: number; binary?: ResolvedCliBinary },
  ): Promise<WorkbuddyProbeResult> {
    return authProbe(this.options, sourceId, opts);
  }

  login(
    sourceId: string | WorkbuddySourceId,
    opts: WorkbuddyLoginOptions = {},
  ): Promise<WorkbuddyLoginResult> {
    return authLogin(this.options, sourceId, opts);
  }

  logout(
    sourceId: string | WorkbuddySourceId = WORKBUDDY_SOURCE_CN,
  ): Promise<WorkbuddyLogoutResult> {
    return authLogout(this.options, sourceId);
  }
}

export function createWorkbuddyAuthService(
  options: WorkbuddyAuthServiceOptions,
): WorkbuddyAuthService {
  return new WorkbuddyAuthService(options);
}
