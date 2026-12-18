import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { configureHubPlugin, defaultPluginsDir, parseHubPluginArgs } from '../../scripts/hub-plugin-install.mjs';
import { configureHubMcp } from '../../scripts/hub-mcp-install.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOURCE_DIR = path.join(REPO_ROOT, 'plugin', 'antigravity-subagent-hub');
const PLUGIN_NAME = 'antigravity-subagent-hub';
const PLUGIN_FILES = ['plugin.json', 'rules/AGENTS.md'];

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function copySource(dest: string): void {
  fs.cpSync(SOURCE_DIR, dest, { recursive: true });
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-plugin-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('bundled plugin source', () => {
  it('has a valid plugin.json', () => {
    const raw = fs.readFileSync(path.join(SOURCE_DIR, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw);
    expect(parsed.name).toBe(PLUGIN_NAME);
  });

  it('has a portable AGENTS.md within size limits', () => {
    const file = path.join(SOURCE_DIR, 'rules', 'AGENTS.md');
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(text).not.toMatch(/C:\\Users/);
    expect(text).toContain('invoke_subagent');
    expect(text).toContain('offload_fast_task');
    expect(text).toContain('delegate_heavy_subagent');
    expect(text).toMatch(/HUD/);
    expect(text).toMatch(/LOCKED/);
  });
});

describe('configureHubPlugin lifecycle', () => {
  it('status -> apply -> unchanged -> outdated -> apply -> restore -> unchanged', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);

    const unconfigured = configureHubPlugin({ action: 'status', pluginsDir });
    expect(unconfigured.status).toBe('unconfigured');
    expect(unconfigured.applied).toBe(false);

    const applied = configureHubPlugin({ action: 'apply', pluginsDir });
    expect(applied.status).toBe('configured');
    expect(applied.applied).toBe(true);
    for (const rel of PLUGIN_FILES) {
      const installed = fs.readFileSync(path.join(targetDir, ...rel.split('/')));
      const source = fs.readFileSync(path.join(SOURCE_DIR, ...rel.split('/')));
      expect(sha256(installed)).toBe(sha256(source));
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(targetDir, '.antigravity-managed.json'), 'utf8'));
    expect(manifest.schema).toBe(1);
    expect(manifest.plugin).toBe(PLUGIN_NAME);
    expect(manifest.files['plugin.json']).toBe(sha256(fs.readFileSync(path.join(SOURCE_DIR, 'plugin.json'))));

    const again = configureHubPlugin({ action: 'apply', pluginsDir });
    expect(again.status).toBe('unchanged');
    expect(again.applied).toBe(true);

    const configured = configureHubPlugin({ action: 'status', pluginsDir });
    expect(configured.status).toBe('configured');
    expect(configured.applied).toBe(true);

    // Simulate a source change via a custom sourceDir.
    const altSource = path.join(tmp, 'alt-source');
    copySource(altSource);
    fs.writeFileSync(path.join(altSource, 'plugin.json'), JSON.stringify({ name: PLUGIN_NAME, version: '9.9.9' }) + '\n');
    const outdated = configureHubPlugin({ action: 'status', pluginsDir, sourceDir: altSource });
    expect(outdated.status).toBe('outdated');
    expect(outdated.applied).toBe(false);
    const updated = configureHubPlugin({ action: 'apply', pluginsDir, sourceDir: altSource });
    expect(updated.status).toBe('configured');
    const reconfigured = configureHubPlugin({ action: 'status', pluginsDir, sourceDir: altSource });
    expect(reconfigured.status).toBe('configured');
    expect(reconfigured.applied).toBe(true);

    const restored = configureHubPlugin({ action: 'restore', pluginsDir });
    expect(restored.status).toBe('restored');
    expect(fs.existsSync(targetDir)).toBe(false);

    expect(configureHubPlugin({ action: 'restore', pluginsDir }).status).toBe('unchanged');
  });
});

describe('unmanaged directory protection', () => {
  it('refuses apply and restore without a manifest', () => {
    const pluginsDir = path.join(tmp, 'plugins');
    const targetDir = path.join(pluginsDir, PLUGIN_NAME);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'stray.txt'), 'x');

    expect(() => configureHubPlugin({ action: 'apply', pluginsDir })).toThrow(/PLUGIN_CONFLICT/);
    expect(() => configureHubPlugin({ action: 'restore', pluginsDir })).toThrow(/RESTORE_REFUSED/);
  });
});

describe('symlink path guard', () => {
  it('rejects a symlinked ancestor', () => {
    const real = path.join(tmp, 'real');
    fs.mkdirSync(real, { recursive: true });
    const link = path.join(tmp, 'link');
    try {
      fs.symlinkSync(real, link, 'dir');
    } catch (error: any) {
      if (error.code === 'EPERM' || error.code === 'EACCES') return; // OS forbids symlinks
      throw error;
    }
    expect(() => configureHubPlugin({ action: 'apply', pluginsDir: path.join(link, 'plugins') })).toThrow(/UNSAFE_PATH/);
  });
});

describe('configureHubMcp integration', () => {
  it('installs and removes the sibling plugin', () => {
    const configDir = path.join(tmp, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const config = path.join(configDir, 'mcp_config.json');
    const dataDir = path.join(tmp, 'data');

    configureHubMcp({ action: 'apply', config, dataDir });
    const agents = path.join(configDir, 'plugins', PLUGIN_NAME, 'rules', 'AGENTS.md');
    expect(fs.existsSync(agents)).toBe(true);

    configureHubMcp({ action: 'restore', config, dataDir });
    expect(fs.existsSync(path.join(configDir, 'plugins', PLUGIN_NAME))).toBe(false);
  });
});

describe('parseHubPluginArgs', () => {
  it('parses action and directory flags', () => {
    expect(parseHubPluginArgs(['apply'])).toEqual({ action: 'apply' });
    expect(parseHubPluginArgs(['status', '--plugins-dir', '/x'])).toEqual({ action: 'status', pluginsDir: '/x' });
    expect(parseHubPluginArgs(['restore', '--config-dir', '/c'])).toEqual({ action: 'restore', configDir: '/c' });
    expect(parseHubPluginArgs([])).toEqual({ action: 'status' });
  });

  it('rejects invalid arguments', () => {
    expect(() => parseHubPluginArgs(['bogus'])).toThrow(/INVALID_ARGUMENT/);
    expect(() => parseHubPluginArgs(['apply', '--nope', 'x'])).toThrow(/INVALID_ARGUMENT/);
  });
});

describe('defaultPluginsDir', () => {
  it('resolves config and default dirs', () => {
    expect(defaultPluginsDir('/cfg')).toBe(path.join(path.resolve('/cfg'), 'plugins'));
    expect(defaultPluginsDir()).toBe(path.join(os.homedir(), '.gemini', 'config', 'plugins'));
  });
});
