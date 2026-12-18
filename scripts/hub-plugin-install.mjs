#!/usr/bin/env node
/** Contract v1 §2 — install the bundled `antigravity-subagent-hub` rule plugin. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_NAME = 'antigravity-subagent-hub';
const SOURCE_DIR = fileURLToPath(new URL('../plugin/antigravity-subagent-hub', import.meta.url));
const PLUGIN_FILES = ['plugin.json', 'rules/AGENTS.md'];
const MANIFEST_FILE = '.antigravity-managed.json';
const MAX_BYTES = 4 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;

function fail(code, message) { throw Object.assign(new Error(`${code}: ${message}`), { code }); }
function exists(filename) {
  try { fs.lstatSync(filename); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function noLinks(filename) {
  const absolute = path.resolve(filename);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) fail('UNSAFE_PATH', `Refusing linked path: ${current}`);
  }
}
function read(filename) {
  noLinks(filename);
  if (!exists(filename)) return null;
  const stat = fs.statSync(filename);
  if (!stat.isFile() || stat.size > MAX_BYTES) fail('INVALID_CONFIG', 'Expected a regular file smaller than 4 MB.');
  return fs.readFileSync(filename);
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function atomic(filename, contents) {
  noLinks(filename);
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    const mode = exists(filename) ? fs.statSync(filename).mode & 0o777 : 0o600;
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode });
    fs.renameSync(temporary, filename);
  } finally { if (exists(temporary)) fs.unlinkSync(temporary); }
}
function sourceFiles(sourceDir) {
  const files = {};
  for (const rel of PLUGIN_FILES) {
    const bytes = read(path.join(sourceDir, ...rel.split('/')));
    if (!bytes) fail('SOURCE_MISSING', `Bundled plugin file is missing: ${rel}`);
    files[rel] = bytes;
  }
  return files;
}
function loadManifest(targetDir) {
  const bytes = read(path.join(targetDir, MANIFEST_FILE));
  if (!bytes) return null;
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  if (manifest?.schema !== 1 || manifest.plugin !== PLUGIN_NAME || !manifest.files || typeof manifest.files !== 'object') return null;
  for (const rel of PLUGIN_FILES) if (!HASH.test(manifest.files[rel])) return null;
  return manifest;
}
function targetFiles(targetDir) {
  const files = {};
  for (const rel of PLUGIN_FILES) files[rel] = read(path.join(targetDir, ...rel.split('/')));
  return files;
}
function matchesSource(targetDir, source) {
  const current = targetFiles(targetDir);
  return PLUGIN_FILES.every(rel => current[rel] && hash(current[rel]) === hash(source[rel]));
}
function removeEmpty(dir) {
  try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function defaultPluginsDir(configDir) {
  return configDir ? path.join(path.resolve(configDir), 'plugins') : path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

export function configureHubPlugin(options = {}) {
  const action = options.action || 'status';
  if (!['apply', 'status', 'restore'].includes(action)) fail('INVALID_ARGUMENT', 'Use hub-plugin-install apply|status|restore.');
  const pluginsDir = path.resolve(options.pluginsDir || defaultPluginsDir(options.configDir));
  const sourceDir = path.resolve(options.sourceDir || SOURCE_DIR);
  const targetDir = path.join(pluginsDir, PLUGIN_NAME);
  const summary = { action, plugin: PLUGIN_NAME, targetDir };

  if (action === 'status') {
    noLinks(targetDir);
    if (!exists(targetDir)) return { ...summary, applied: false, status: 'unconfigured' };
    const manifest = loadManifest(targetDir);
    if (!manifest) return { ...summary, applied: false, status: 'unmanaged' };
    const source = sourceFiles(sourceDir);
    const configured = matchesSource(targetDir, source);
    return { ...summary, applied: configured, status: configured ? 'configured' : 'outdated' };
  }

  if (action === 'restore') {
    noLinks(targetDir);
    if (!exists(targetDir)) return { ...summary, applied: false, status: 'unchanged' };
    const manifest = loadManifest(targetDir);
    if (!manifest) fail('RESTORE_REFUSED', `Refusing to remove unmanaged plugin directory: ${targetDir}`);
    for (const rel of PLUGIN_FILES) {
      const filename = path.join(targetDir, ...rel.split('/'));
      if (exists(filename)) fs.unlinkSync(filename);
    }
    const manifestPath = path.join(targetDir, MANIFEST_FILE);
    if (exists(manifestPath)) fs.unlinkSync(manifestPath);
    removeEmpty(path.join(targetDir, 'rules'));
    removeEmpty(targetDir);
    return { ...summary, applied: false, status: 'restored' };
  }

  noLinks(targetDir);
  const source = sourceFiles(sourceDir);
  if (exists(targetDir)) {
    const manifest = loadManifest(targetDir);
    if (!manifest && fs.readdirSync(targetDir).length > 0 && options.force !== true) {
      fail('PLUGIN_CONFLICT', `Refusing to overwrite unmanaged plugin directory: ${targetDir}`);
    }
    if (manifest && matchesSource(targetDir, source)) return { ...summary, applied: true, status: 'unchanged' };
  }
  const files = {};
  for (const rel of PLUGIN_FILES) {
    atomic(path.join(targetDir, ...rel.split('/')), source[rel]);
    files[rel] = hash(source[rel]);
  }
  atomic(path.join(targetDir, MANIFEST_FILE), JSON.stringify({ schema: 1, plugin: PLUGIN_NAME, files }, null, 2) + '\n');
  return { ...summary, applied: true, status: 'configured' };
}

export function parseHubPluginArgs(args) {
  const options = { action: args[0] && !args[0].startsWith('--') ? args.shift() : 'status' };
  const flags = { '--plugins-dir': 'pluginsDir', '--config-dir': 'configDir' };
  if (!['apply', 'status', 'restore'].includes(options.action)) fail('INVALID_ARGUMENT', 'Use hub-plugin-install apply|status|restore.');
  for (let i = 0; i < args.length; i++) {
    const key = flags[args[i]];
    if (!key || key in options || !args[i + 1] || args[i + 1].startsWith('--')) fail('INVALID_ARGUMENT', `Unknown, repeated or missing argument: ${args[i]}`);
    options[key] = args[++i];
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(configureHubPlugin(parseHubPluginArgs(process.argv.slice(2))), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
