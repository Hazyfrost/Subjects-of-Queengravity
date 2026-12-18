"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.WorkbuddyAuthService = void 0;
exports.probeWorkbuddyAcp = probeWorkbuddyAcp;
exports.runAcpLogoutBestEffort = runAcpLogoutBestEffort;
exports.getLoginStagingRoot = getLoginStagingRoot;
exports.cleanupLoginStagingDir = cleanupLoginStagingDir;
exports.cleanupStaleLoginStagingDirs = cleanupStaleLoginStagingDirs;
exports.cancelActiveWorkbuddyAuthLogin = cancelActiveWorkbuddyAuthLogin;
exports.createWorkbuddyAuthService = createWorkbuddyAuthService;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const cp = __importStar(require("node:child_process"));
const node_crypto_1 = require("node:crypto");
const types_1 = require("./types");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const cliSubagent_1 = require("./drivers/cliSubagent");
/* -------------------------------------------------------------------------- */
/* Shared internal helpers (PART 2 will call these by name)                    */
/* -------------------------------------------------------------------------- */
/** Build the `--acp` spawn command/args/env from a resolved CLI binary. */
function buildAcpSpawnSpec(binary) {
    if (!binary || !binary.available)
        return null;
    const rawCommand = binary.command || binary.entryJs;
    if (!rawCommand)
        return null;
    let command;
    let args;
    if (binary.entryJs) {
        command =
            binary.nodePath ||
                (/^node(?:\.exe)?$/i.test(path.basename(rawCommand))
                    ? rawCommand
                    : process.execPath);
        args = [binary.entryJs, '--acp'];
    }
    else if (/\.(?:cmd|bat)$/i.test(rawCommand)) {
        command = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
        args = ['/d', '/s', '/c', rawCommand, '--acp'];
    }
    else {
        command = rawCommand;
        args = ['--acp'];
    }
    const extraEnv = { ...(binary.spawnEnv ?? {}) };
    return { command, args, extraEnv };
}
/** Build an isolated profile env, re-asserting edition isolation after spreads. */
function buildAcpSpawnEnv(profileDir, edition, extraEnv, baseEnv, needsElectronNodeEnv = false) {
    const env = {
        ...(0, workbuddyProfiles_1.buildWorkbuddyProfileEnv)(profileDir, edition, baseEnv ?? process.env),
        ...(extraEnv ?? {}),
    };
    if ((0, types_1.normalizeWorkbuddyEdition)(edition) === 'intl') {
        delete env.CODEBUDDY_INTERNET_ENVIRONMENT;
        delete env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT;
    }
    else {
        env.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal';
        env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT = 'internal';
    }
    if (needsElectronNodeEnv && !env.ELECTRON_RUN_AS_NODE) {
        const isElectronRuntime = Boolean(process.versions?.electron) ||
            !/^node(?:\.exe)?$/i.test(path.basename(process.execPath));
        if (isElectronRuntime)
            env.ELECTRON_RUN_AS_NODE = '1';
    }
    return env;
}
/** Best-effort kill of a child process tree, with an injectable killer. */
function killChildTreeBestEffort(child, killTreeImpl) {
    try {
        if (child?.pid != null) {
            if (killTreeImpl) {
                try {
                    killTreeImpl(child.pid);
                }
                catch {
                    /* ignore */
                }
            }
            else {
                try {
                    cp.execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                        stdio: 'ignore',
                        timeout: 5000,
                    });
                }
                catch {
                    /* ignore */
                }
                try {
                    child.kill?.('SIGKILL');
                }
                catch {
                    /* ignore */
                }
            }
        }
        else {
            try {
                child?.kill?.();
            }
            catch {
                /* ignore */
            }
        }
    }
    catch {
        /* ignore */
    }
}
/** Trim/strip ANSI/collapse whitespace/redact secrets, clamped to ~maxLen. */
function sanitizeAuthError(text, maxLen = 500) {
    if (text == null)
        return '';
    let out = typeof text === 'string' ? text : String(text);
    out = out.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
    out = out.replace(/\bBearer\s+\S+/gi, '[redacted]');
    out = out.replace(/eyJ[A-Za-z0-9._-]{22,}/g, '[redacted]');
    out = out.replace(/\s+/g, ' ').trim();
    if (out.length > maxLen)
        out = out.slice(0, maxLen);
    return out;
}
/** Map CLI failure text/code to a stable probe outcome. */
function classifyProbeFailureText(text, errorCode) {
    if (String(errorCode) === '11140' || /\b11140\b/.test(text)) {
        return { outcome: 'account_restricted', errorCode: 11140 };
    }
    const cat = (0, cliSubagent_1.classifyCliError)(undefined, text || '');
    if (cat === 'auth_expired') {
        return { outcome: 'auth_expired', errorCode };
    }
    if (cat === 'account_restricted') {
        return { outcome: 'account_restricted', errorCode: 11140 };
    }
    if (/authentication\s+required|use\s+\/login|401|unauthorized|invalid\s+token|token\s+expired|not\s+logged\s+in/i.test(text)) {
        return { outcome: 'auth_expired', errorCode };
    }
    if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch\s+failed|socket\s+hang\s+up|network\s+error|getaddrinfo/i.test(text)) {
        return { outcome: 'network_error', errorCode };
    }
    return { outcome: 'error' };
}
/** Remove the session's `.jsonl` transcript from every project dir. Never throws. */
function cleanupProbeSessionJsonl(profileDir, sessionId) {
    if (!profileDir || !sessionId || !/^[A-Za-z0-9._-]+$/.test(sessionId))
        return;
    const root = path.join(profileDir, '.codebuddy', 'projects');
    const target = `${sessionId}.jsonl`;
    const walk = (dir, depth) => {
        if (depth > 4)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            try {
                if (entry.isFile()) {
                    if (entry.name === target) {
                        try {
                            fs.unlinkSync(full);
                        }
                        catch {
                            /* ignore */
                        }
                    }
                }
                else if (entry.isDirectory()) {
                    walk(full, depth + 1);
                }
            }
            catch {
                /* ignore */
            }
        }
    };
    try {
        walk(root, 0);
    }
    catch {
        /* ignore */
    }
}
/** Delete legacy auth artifacts from a profile's CLI auth dir. */
function clearAuthDirOldCredentials(profileDir) {
    let deleted = 0;
    const authDir = (0, workbuddyProfiles_1.getWorkbuddyProfileAuthDir)(profileDir);
    try {
        if (fs.existsSync(authDir)) {
            for (const name of fs.readdirSync(authDir)) {
                if (/^Tencent-Cloud\.coding-copilot/i.test(name) ||
                    /\.logout-origin\.json$/i.test(name) ||
                    name === '.device-report') {
                    try {
                        fs.rmSync(path.join(authDir, name), { recursive: true, force: true });
                        deleted += 1;
                    }
                    catch {
                        /* ignore */
                    }
                }
            }
        }
    }
    catch {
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
        }
        catch {
            /* ignore */
        }
    }
    return deleted;
}
const AUTH_TOKEN_KEY_RE_LOCAL = /^(?:access_?token|refresh_?token)$/i;
/** Recursively delete token keys from a parsed JSON value. Returns true if changed. */
function mutateAuthTokensInParsed(value, depth = 0) {
    if (depth > 20)
        return false;
    if (Array.isArray(value)) {
        let changed = false;
        for (const item of value) {
            if (mutateAuthTokensInParsed(item, depth + 1))
                changed = true;
        }
        return changed;
    }
    if (value && typeof value === 'object') {
        const obj = value;
        let changed = false;
        for (const key of Object.keys(obj)) {
            if (AUTH_TOKEN_KEY_RE_LOCAL.test(key)) {
                delete obj[key];
                changed = true;
            }
            else if (mutateAuthTokensInParsed(obj[key], depth + 1)) {
                changed = true;
            }
        }
        return changed;
    }
    return false;
}
function writeTextAtomic(file, content) {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}`;
    try {
        fs.writeFileSync(tmp, content);
        fs.renameSync(tmp, file);
    }
    catch {
        try {
            if (fs.existsSync(tmp))
                fs.rmSync(tmp, { force: true });
        }
        catch {
            /* ignore */
        }
        try {
            fs.writeFileSync(file, content);
        }
        catch {
            /* ignore */
        }
    }
}
/** Strip auth token keys from all readable JSON files under a local-storage dir. */
function clearLocalStorageAuthTokens(localStorageDir) {
    let changedFiles = 0;
    const walk = (dir, depth) => {
        if (depth > 10)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            try {
                if (entry.isDirectory()) {
                    walk(full, depth + 1);
                }
                else if (entry.isFile()) {
                    let stat;
                    try {
                        stat = fs.statSync(full);
                    }
                    catch {
                        continue;
                    }
                    if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
                        continue;
                    let text;
                    try {
                        text = fs.readFileSync(full, 'utf8');
                    }
                    catch {
                        continue;
                    }
                    if (!text.trim())
                        continue;
                    let parsed;
                    try {
                        parsed = JSON.parse(text);
                    }
                    catch {
                        continue;
                    }
                    if (mutateAuthTokensInParsed(parsed)) {
                        writeTextAtomic(full, JSON.stringify(parsed));
                        changedFiles += 1;
                    }
                }
            }
            catch {
                /* ignore */
            }
        }
    };
    try {
        walk(localStorageDir, 0);
    }
    catch {
        /* ignore */
    }
    return changedFiles;
}
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function deepMergeJson(base, overlay, depth = 0) {
    if (depth > 20)
        return { ...base, ...overlay };
    const result = { ...base };
    for (const key of Object.keys(overlay)) {
        const overlayValue = overlay[key];
        const baseValue = result[key];
        if (isPlainObject(overlayValue) && isPlainObject(baseValue)) {
            result[key] = deepMergeJson(baseValue, overlayValue, depth + 1);
        }
        else {
            result[key] = overlayValue;
        }
    }
    return result;
}
/** Merge staging local-storage over old (token keys stripped first). */
function mergeLocalStorageAuth(oldLocalDir, stagingLocalDir) {
    try {
        clearLocalStorageAuthTokens(oldLocalDir);
    }
    catch {
        /* ignore */
    }
    let stagingExists = false;
    try {
        stagingExists = fs.existsSync(stagingLocalDir);
    }
    catch {
        return;
    }
    if (!stagingExists)
        return;
    const walk = (dir, relBase, depth) => {
        if (depth > 10)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const src = path.join(dir, entry.name);
            const rel = relBase ? path.join(relBase, entry.name) : entry.name;
            try {
                if (entry.isDirectory()) {
                    walk(src, rel, depth + 1);
                }
                else if (entry.isFile()) {
                    const dest = path.join(oldLocalDir, rel);
                    let stagingIsObject = false;
                    let parsedStaging;
                    try {
                        parsedStaging = JSON.parse(fs.readFileSync(src, 'utf8'));
                        stagingIsObject = isPlainObject(parsedStaging);
                    }
                    catch {
                        /* not parseable */
                    }
                    let oldIsObject = false;
                    let parsedOld;
                    if (stagingIsObject) {
                        try {
                            if (fs.existsSync(dest)) {
                                parsedOld = JSON.parse(fs.readFileSync(dest, 'utf8'));
                                oldIsObject = isPlainObject(parsedOld);
                            }
                        }
                        catch {
                            /* not parseable */
                        }
                    }
                    if (stagingIsObject && oldIsObject) {
                        try {
                            fs.mkdirSync(path.dirname(dest), { recursive: true });
                            const merged = deepMergeJson(parsedOld, parsedStaging);
                            writeTextAtomic(dest, JSON.stringify(merged));
                        }
                        catch {
                            /* ignore */
                        }
                    }
                    else {
                        try {
                            fs.mkdirSync(path.dirname(dest), { recursive: true });
                        }
                        catch {
                            /* ignore */
                        }
                        try {
                            writeTextAtomic(dest, fs.readFileSync(src));
                        }
                        catch {
                            /* ignore */
                        }
                    }
                }
            }
            catch {
                /* ignore */
            }
        }
    };
    try {
        walk(stagingLocalDir, '', 0);
    }
    catch {
        /* ignore */
    }
}
/** Copy staging CLI auth dir into an old profile, clearing legacy creds first. */
function copyAuthDirIntoProfile(stagingProfileDir, oldProfileDir) {
    const srcAuth = (0, workbuddyProfiles_1.getWorkbuddyProfileAuthDir)(stagingProfileDir);
    const dstAuth = (0, workbuddyProfiles_1.getWorkbuddyProfileAuthDir)(oldProfileDir);
    try {
        clearAuthDirOldCredentials(oldProfileDir);
    }
    catch {
        /* ignore */
    }
    let srcExists = false;
    try {
        srcExists = fs.existsSync(srcAuth);
    }
    catch {
        return;
    }
    if (!srcExists)
        return;
    try {
        fs.mkdirSync(dstAuth, { recursive: true });
    }
    catch {
        /* ignore */
    }
    const walk = (dir, relBase, depth) => {
        if (depth > 20)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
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
                    }
                    catch {
                        /* ignore */
                    }
                    walk(src, rel, depth + 1);
                }
                else if (entry.isFile()) {
                    writeTextAtomic(dest, fs.readFileSync(src));
                }
            }
            catch {
                /* ignore */
            }
        }
    };
    try {
        walk(srcAuth, '', 0);
    }
    catch {
        /* ignore */
    }
}
/* -------------------------------------------------------------------------- */
/* ACP probe / logout                                                          */
/* -------------------------------------------------------------------------- */
function parseAcpModels(raw) {
    const empty = { currentModelId: null, availableModels: [] };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return empty;
    const obj = raw;
    const currentModelId = typeof obj.currentModelId === 'string'
        ? obj.currentModelId
        : typeof obj.current_model_id === 'string'
            ? obj.current_model_id
            : null;
    const rawModels = Array.isArray(obj.availableModels)
        ? obj.availableModels
        : Array.isArray(obj.models)
            ? obj.models
            : [];
    const availableModels = [];
    for (const item of rawModels) {
        if (!item || typeof item !== 'object')
            continue;
        const m = item;
        const modelId = typeof m.modelId === 'string'
            ? m.modelId
            : typeof m.id === 'string'
                ? m.id
                : '';
        if (!modelId)
            continue;
        const out = { modelId };
        if (typeof m.name === 'string')
            out.name = m.name;
        if (typeof m.description === 'string')
            out.description = m.description;
        const meta = m._meta && typeof m._meta === 'object' && !Array.isArray(m._meta)
            ? m._meta
            : undefined;
        const credits = meta && typeof meta.credits === 'string'
            ? meta.credits
            : typeof m.credits === 'string'
                ? m.credits
                : undefined;
        if (credits !== undefined)
            out.credits = credits;
        if (meta)
            out.meta = meta;
        availableModels.push(out);
    }
    return { currentModelId, availableModels };
}
/** Probe a WorkBuddy CLI over newline-delimited JSON-RPC to verify ACP auth. */
async function probeWorkbuddyAcp(options) {
    const nowFn = options.now ?? Date.now;
    const started = nowFn();
    const duration = () => Math.max(0, nowFn() - started);
    const timeoutMs = options.timeoutMs ?? 15000;
    const edition = options.edition;
    let binary;
    try {
        binary = options.binary ?? options.resolveBinary?.() ?? (0, cliSubagent_1.resolveCliBinary)();
    }
    catch {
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
    }
    catch {
        /* best effort: still attempt spawn */
    }
    const needsElectronNodeEnv = Boolean(binary.entryJs && !binary.nodePath);
    let env;
    try {
        env = buildAcpSpawnEnv(options.profileDir, edition, spec.extraEnv, options.env, needsElectronNodeEnv);
    }
    catch {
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
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    };
    return await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let child = null;
        let sessionId;
        let stdoutTail = '';
        let stderrTail = '';
        const complete = (result) => {
            if (settled)
                return;
            settled = true;
            if (timer !== null) {
                try {
                    clearTimeout(timer);
                }
                catch {
                    /* ignore */
                }
                timer = null;
            }
            try {
                killChildTreeBestEffort(child, options.killTreeImpl);
            }
            catch {
                /* ignore */
            }
            if (sessionId) {
                try {
                    cleanupProbeSessionJsonl(options.profileDir, sessionId);
                }
                catch {
                    /* ignore */
                }
            }
            resolve(result);
        };
        const send = (frame) => {
            try {
                child?.stdin?.write?.(`${JSON.stringify(frame)}\n`);
            }
            catch {
                /* ignore */
            }
        };
        const handleLine = (line) => {
            if (settled)
                return;
            const trimmed = line.trim();
            if (!trimmed)
                return;
            let msg;
            try {
                msg = JSON.parse(trimmed);
            }
            catch {
                return;
            }
            if (!msg || typeof msg !== 'object')
                return;
            if (msg.id === 1) {
                if (msg.error) {
                    const text = sanitizeAuthError(msg.error?.message ?? msg.error?.data ?? msg.error);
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
                    const text = sanitizeAuthError(msg.error?.message ?? msg.error?.data ?? msg.error);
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
        const handleExit = (code) => {
            if (settled)
                return;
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
            child = (options.spawnImpl ?? cp.spawn)(spec.command, spec.args, spawnOptions);
        }
        catch (err) {
            complete({
                ok: false,
                outcome: 'cli_unavailable',
                timedOut: false,
                durationMs: duration(),
                error: sanitizeAuthError(err?.message ?? err),
            });
            return;
        }
        const stdout = child?.stdout;
        const stderr = child?.stderr;
        try {
            stdout?.setEncoding?.('utf8');
        }
        catch {
            /* ignore */
        }
        try {
            stderr?.setEncoding?.('utf8');
        }
        catch {
            /* ignore */
        }
        let stdoutBuffer = '';
        try {
            stdout?.on?.('data', (chunk) => {
                const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
                stdoutTail = `${stdoutTail}${text}`.slice(-2000);
                stdoutBuffer += text;
                let idx;
                while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
                    const line = stdoutBuffer.slice(0, idx);
                    stdoutBuffer = stdoutBuffer.slice(idx + 1);
                    handleLine(line);
                }
            });
        }
        catch {
            /* ignore */
        }
        try {
            stderr?.on?.('data', (chunk) => {
                const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
                stderrTail = `${stderrTail}${text}`.slice(-2000);
            });
        }
        catch {
            /* ignore */
        }
        try {
            child?.stdin?.on?.('error', () => { });
        }
        catch {
            /* ignore */
        }
        try {
            child?.on?.('error', (err) => {
                if (settled)
                    return;
                const code = err?.code;
                const outcome = code === 'ENOENT'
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
        }
        catch {
            /* ignore */
        }
        try {
            child?.on?.('close', (code) => handleExit(code));
        }
        catch {
            /* ignore */
        }
        try {
            child?.on?.('exit', (code) => {
                if (settled)
                    return;
                setImmediate(() => handleExit(code));
            });
        }
        catch {
            /* ignore */
        }
        timer = setTimeout(() => {
            if (settled)
                return;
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
async function runAcpLogoutBestEffort(options) {
    const timeoutMs = options.timeoutMs ?? 5000;
    let binary;
    try {
        binary = options.binary ?? options.resolveBinary?.() ?? (0, cliSubagent_1.resolveCliBinary)();
    }
    catch {
        return false;
    }
    const spec = buildAcpSpawnSpec(binary);
    if (!spec)
        return false;
    const cwd = path.join(options.profileDir, '.probe-cwd');
    try {
        fs.mkdirSync(cwd, { recursive: true });
    }
    catch {
        /* best effort */
    }
    const needsElectronNodeEnv = Boolean(binary.entryJs && !binary.nodePath);
    let env;
    try {
        env = buildAcpSpawnEnv(options.profileDir, options.edition, spec.extraEnv, options.env, needsElectronNodeEnv);
    }
    catch {
        return false;
    }
    const spawnOptions = {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    };
    return await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let child = null;
        let buffer = '';
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            if (timer !== null) {
                try {
                    clearTimeout(timer);
                }
                catch {
                    /* ignore */
                }
                timer = null;
            }
            try {
                killChildTreeBestEffort(child, options.killTreeImpl);
            }
            catch {
                /* ignore */
            }
            resolve(value);
        };
        const send = (frame) => {
            try {
                child?.stdin?.write?.(`${JSON.stringify(frame)}\n`);
            }
            catch {
                /* ignore */
            }
        };
        const handleLine = (line) => {
            if (settled)
                return;
            const trimmed = line.trim();
            if (!trimmed)
                return;
            let msg;
            try {
                msg = JSON.parse(trimmed);
            }
            catch {
                return;
            }
            if (!msg || typeof msg !== 'object')
                return;
            if (msg.id === 1) {
                send({ jsonrpc: '2.0', id: 2, method: 'logout', params: {} });
                return;
            }
            if (msg.id === 2) {
                finish(!msg.error);
            }
        };
        try {
            child = (options.spawnImpl ?? cp.spawn)(spec.command, spec.args, spawnOptions);
        }
        catch {
            finish(false);
            return;
        }
        const stdout = child?.stdout;
        try {
            stdout?.setEncoding?.('utf8');
        }
        catch {
            /* ignore */
        }
        try {
            stdout?.on?.('data', (chunk) => {
                const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
                buffer += text;
                let idx;
                while ((idx = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, idx);
                    buffer = buffer.slice(idx + 1);
                    handleLine(line);
                }
            });
        }
        catch {
            /* ignore */
        }
        try {
            child?.stdin?.on?.('error', () => { });
        }
        catch {
            /* ignore */
        }
        try {
            child?.on?.('error', () => finish(false));
        }
        catch {
            /* ignore */
        }
        try {
            child?.on?.('close', () => finish(false));
        }
        catch {
            /* ignore */
        }
        try {
            child?.on?.('exit', () => {
                if (settled)
                    return;
                setImmediate(() => finish(false));
            });
        }
        catch {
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
function getLoginStagingRoot(hubDir) {
    return path.join(hubDir, 'profiles', '.login-staging');
}
function normalizeForCompare(target) {
    const resolved = path.resolve(target);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
/** Strict guard: target must resolve strictly inside `<hubDir>/profiles/.login-staging`. */
function isPathUnderLoginStaging(hubDir, target) {
    try {
        if (!hubDir || !target)
            return false;
        const root = normalizeForCompare(getLoginStagingRoot(hubDir));
        const resolved = normalizeForCompare(target);
        const prefix = root.endsWith(path.sep) ? root : root + path.sep;
        return resolved !== root && resolved.startsWith(prefix);
    }
    catch {
        return false;
    }
}
function defaultStagingSleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}
function defaultScheduleDeferred(fn, delayMs) {
    const timer = setTimeout(() => {
        try {
            fn();
        }
        catch {
            /* ignore */
        }
    }, delayMs);
    try {
        timer?.unref?.();
    }
    catch {
        /* ignore */
    }
}
async function runStagingRemovalAttempts(target, opts, attempts) {
    const rmImpl = opts.rmImpl ?? ((p) => fs.promises.rm(p, { recursive: true, force: true }));
    const existsImpl = opts.existsImpl ?? ((p) => fs.existsSync(p));
    const sleepImpl = opts.sleepImpl ?? defaultStagingSleep;
    const baseDelayMs = Math.max(0, opts.baseDelayMs ?? 150);
    const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 800);
    for (let i = 0; i < attempts; i++) {
        // EBUSY / EPERM / ENOTEMPTY (and any other transient lock) are tolerated: never throw.
        try {
            await rmImpl(target);
        }
        catch {
            /* ignore */
        }
        try {
            if (!existsImpl(target))
                return true;
        }
        catch {
            /* ignore */
        }
        if (i < attempts - 1) {
            try {
                await sleepImpl(Math.min(maxDelayMs, baseDelayMs * 2 ** i));
            }
            catch {
                /* ignore */
            }
        }
    }
    try {
        return !existsImpl(target);
    }
    catch {
        return false;
    }
}
/**
 * Bounded async retry removal of a single staging dir.
 * Never throws; returns true only when the path no longer exists after the attempts.
 * On persistent failure a best-effort deferred retry is scheduled via an unref'd timer.
 */
async function cleanupLoginStagingDir(hubDir, target, opts = {}) {
    if (!isPathUnderLoginStaging(hubDir, target))
        return false;
    const attempts = Math.min(8, Math.max(1, Math.floor(opts.attempts ?? 4)));
    let cleaned = false;
    try {
        cleaned = await runStagingRemovalAttempts(target, opts, attempts);
    }
    catch {
        cleaned = false;
    }
    if (cleaned)
        return true;
    if (opts.disableDelayedRetry)
        return false;
    const delayMs = Math.max(0, opts.delayedRetryDelayMs ?? 5000);
    const schedule = opts.scheduleImpl ?? defaultScheduleDeferred;
    try {
        schedule(() => {
            void runStagingRemovalAttempts(target, opts, attempts).catch(() => undefined);
        }, delayMs);
    }
    catch {
        /* ignore */
    }
    return false;
}
/**
 * Best-effort cleanup of stale staging dirs belonging to a single source.
 * Only `wb-cn-*` / `wb-intl-*` dirs of this source are touched; the active lease dir
 * and the other source's dirs are always preserved.
 */
async function cleanupStaleLoginStagingDirs(hubDir, sourceId, activeStagingDir, opts = {}) {
    const removed = [];
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId);
    if (!canonical)
        return removed;
    const prefix = canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL ? 'wb-intl-' : 'wb-cn-';
    const root = getLoginStagingRoot(hubDir);
    let entries = [];
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    }
    catch {
        return removed;
    }
    const active = activeStagingDir ? normalizeForCompare(activeStagingDir) : '';
    const staleOpts = { ...opts, disableDelayedRetry: true };
    for (const entry of entries) {
        const name = entry.name;
        if (!name.startsWith(prefix))
            continue;
        const full = path.join(root, name);
        let isDir = false;
        try {
            isDir = entry.isDirectory() || fs.statSync(full).isDirectory();
        }
        catch {
            isDir = false;
        }
        if (!isDir)
            continue;
        if (!isPathUnderLoginStaging(hubDir, full))
            continue;
        if (active && normalizeForCompare(full) === active)
            continue;
        const cleaned = await cleanupLoginStagingDir(hubDir, full, staleOpts);
        if (cleaned)
            removed.push(name);
    }
    return removed;
}
let activeLoginLease = null;
const activeLoginSources = new Set();
const activeLogoutSources = new Set();
let cancelActiveLoginWaiter = null;
function cancelActiveWorkbuddyAuthLogin() {
    const lease = activeLoginLease;
    if (!lease)
        return false;
    try {
        lease.cancel?.();
    }
    catch {
        /* ignore */
    }
    try {
        cancelActiveLoginWaiter?.();
    }
    catch {
        /* ignore */
    }
    return true;
}
function authNowMs(options) {
    return (options.now ?? Date.now)();
}
function authBroadcast(options) {
    try {
        (options.onBroadcast ?? options.broadcastState)?.();
    }
    catch {
        /* ignore */
    }
}
function authGetForSource(options, sourceId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId);
    if (!canonical)
        return undefined;
    try {
        const state = options.store.getState();
        const raw = state.workbuddySources?.[canonical]?.auth ??
            (canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ? state.workbuddy?.auth : undefined);
        if (!raw)
            return undefined;
        return (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(raw);
    }
    catch {
        return undefined;
    }
}
function authSet(options, sourceId, auth) {
    const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(auth);
    try {
        options.store.setWorkbuddyConfig({ auth: normalized }, sourceId);
    }
    catch {
        /* ignore */
    }
    authBroadcast(options);
    return normalized;
}
async function authRunProbe(options, profileDir, edition, opts) {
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
    }
    catch (err) {
        return {
            ok: false,
            outcome: 'error',
            timedOut: false,
            error: sanitizeAuthError(err),
            durationMs: 0,
        };
    }
}
async function authProbe(options, sourceId, opts) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId);
    if (!canonical) {
        return { ok: false, outcome: 'error', timedOut: false, error: 'invalid_source', durationMs: 0 };
    }
    const profileDir = (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(options.hubDir, canonical);
    const edition = (0, workbuddyProfiles_1.editionForSourceId)(canonical);
    const result = await authRunProbe(options, profileDir, edition, opts);
    const nowIso = new Date(authNowMs(options)).toISOString();
    if (result.ok && result.outcome === 'connected_verified') {
        authSet(options, canonical, { state: 'connected_verified', verifiedAt: nowIso });
    }
    else if (result.outcome === 'auth_expired') {
        authSet(options, canonical, {
            state: 'auth_expired',
            verifiedAt: null,
            lastAuthError: sanitizeAuthError(result.error || 'Authentication required'),
            ...(result.errorCode !== undefined ? { lastErrorCode: result.errorCode } : {}),
        });
    }
    else if (result.outcome === 'account_restricted') {
        authSet(options, canonical, {
            state: 'account_restricted',
            verifiedAt: null,
            lastAuthError: sanitizeAuthError(result.error || 'Account restricted (11140)'),
            lastErrorCode: result.errorCode !== undefined ? result.errorCode : 11140,
        });
    }
    else {
        const existing = authGetForSource(options, canonical);
        if (existing) {
            authSet(options, canonical, {
                ...existing,
                lastProbeError: sanitizeAuthError(result.error || result.outcome),
            });
        }
        else {
            authBroadcast(options);
        }
    }
    return result;
}
async function authRunStagingLogin(options, edition, sourceId, stagingDir, lease, opts) {
    const launcher = options.launchSilentLogin ?? cliSubagent_1.launchWorkbuddySilentLogin;
    const timeoutMs = options.loginTimeoutMs ?? 120000;
    return await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        let cancelFn;
        const finish = (ok, message) => {
            if (settled)
                return;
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
            }
            catch {
                /* ignore */
            }
            finish(false, 'WorkBuddy 登录超时');
        }, timeoutMs);
        const effectiveOpenExternal = opts.openExternal ?? options.openExternal;
        let result;
        try {
            result = launcher(edition, {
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
                    if (info.loggedIn === false)
                        finish(false, 'WorkBuddy 登录失败或已取消');
                    else
                        finish(true);
                },
            });
        }
        catch (err) {
            finish(false, sanitizeAuthError(err));
            return;
        }
        cancelFn = result?.cancel;
        lease.cancel = cancelFn;
        cancelActiveLoginWaiter = () => {
            try {
                cancelFn?.();
            }
            catch {
                /* ignore */
            }
            finish(false, 'WorkBuddy 登录已取消');
        };
        if (!settled) {
            if (result &&
                (result.ok === false ||
                    result.alreadyLoggedIn ||
                    result.deduped ||
                    result.mode === 'browser_fallback')) {
                finish(false, result.message || 'WorkBuddy 登录失败或已取消');
            }
        }
    });
}
async function authLogin(options, sourceId, opts = {}) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId);
    if (!canonical)
        return { ok: false, mode: 'failed', error: 'invalid_source' };
    const edition = (0, workbuddyProfiles_1.editionForSourceId)(canonical);
    const profileDir = (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(options.hubDir, canonical);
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
    const lease = { sourceId: canonical, stagingDir: '' };
    activeLoginLease = lease;
    activeLoginSources.add(canonical);
    let stagingDir;
    let stagingSwapped = false;
    const cleanupOpts = options.stagingCleanup ?? {};
    const cleanupStaging = async (target) => {
        if (!target)
            return true;
        try {
            return await cleanupLoginStagingDir(options.hubDir, target, cleanupOpts);
        }
        catch {
            return false;
        }
    };
    try {
        if (!opts.forceReauth) {
            let localValid = false;
            try {
                localValid = (0, workbuddyProfiles_1.inspectWorkbuddyLocalAuth)(profileDir).valid;
            }
            catch {
                localValid = false;
            }
            if (localValid) {
                const probeRes = await authProbe(options, canonical, opts.binary ? { binary: opts.binary } : undefined);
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
        }
        catch {
            /* best effort */
        }
        stagingDir = path.join(options.hubDir, 'profiles', '.login-staging', `${canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL ? 'wb-intl' : 'wb-cn'}-${(0, node_crypto_1.randomUUID)()}`);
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
        const stagingProbe = await authRunProbe(options, stagingDir, edition, opts.binary ? { binary: opts.binary } : undefined);
        if (!stagingProbe.ok) {
            if (stagingProbe.outcome === 'auth_expired') {
                authSet(options, canonical, {
                    state: 'auth_expired',
                    verifiedAt: null,
                    lastAuthError: sanitizeAuthError(stagingProbe.error || 'Authentication required'),
                });
            }
            else if (stagingProbe.outcome === 'account_restricted') {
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
        const oldMainInfo = path.join((0, workbuddyProfiles_1.getWorkbuddyProfileAuthDir)(profileDir), workbuddyProfiles_1.WORKBUDDY_CLI_AUTH_FILENAME);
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
            }
            catch {
                /* best effort */
            }
        }
        clearAuthDirOldCredentials(profileDir);
        copyAuthDirIntoProfile(stagingDir, profileDir);
        mergeLocalStorageAuth(path.join(profileDir, '.codebuddy', 'local_storage'), path.join(stagingDir, '.codebuddy', 'local_storage'));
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
    }
    catch (err) {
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
    }
    finally {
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
async function authLogout(options, sourceId = workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId);
    if (!canonical)
        return { ok: false, error: 'invalid_source' };
    const edition = (0, workbuddyProfiles_1.editionForSourceId)(canonical);
    const profileDir = (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(options.hubDir, canonical);
    if ((activeLoginLease && activeLoginLease.sourceId === canonical) ||
        activeLoginSources.has(canonical)) {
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
        const authDir = (0, workbuddyProfiles_1.getWorkbuddyProfileAuthDir)(profileDir);
        const mainInfo = path.join(authDir, workbuddyProfiles_1.WORKBUDDY_CLI_AUTH_FILENAME);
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
            }
            catch {
                /* best effort */
            }
        }
        clearAuthDirOldCredentials(profileDir);
        clearLocalStorageAuthTokens(path.join(profileDir, '.codebuddy', 'local_storage'));
        const auth = authSet(options, canonical, { state: 'disconnected', verifiedAt: null });
        return { ok: true, sourceId: canonical, edition, auth };
    }
    catch (err) {
        return {
            ok: false,
            sourceId: canonical,
            edition,
            error: sanitizeAuthError(err instanceof Error ? err.message : err),
        };
    }
    finally {
        activeLogoutSources.delete(canonical);
    }
}
class WorkbuddyAuthService {
    constructor(options) {
        this.options = options;
    }
    getAuth(sourceId) {
        return authGetForSource(this.options, sourceId);
    }
    probe(sourceId, opts) {
        return authProbe(this.options, sourceId, opts);
    }
    login(sourceId, opts = {}) {
        return authLogin(this.options, sourceId, opts);
    }
    logout(sourceId = workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
        return authLogout(this.options, sourceId);
    }
}
exports.WorkbuddyAuthService = WorkbuddyAuthService;
function createWorkbuddyAuthService(options) {
    return new WorkbuddyAuthService(options);
}
//# sourceMappingURL=workbuddyAuthService.js.map