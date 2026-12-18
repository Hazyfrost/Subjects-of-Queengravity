/**
 * Contract v1 §B — WorkBuddy-first tier ordering, legacy tier/provider migration
 * with atomic on-disk writeback, idempotency, and preservation of custom chains.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createDefaultProvidersConfig,
  createDefaultTiersConfig,
  ensureHubConfigFiles,
  loadHubConfigs,
} from '../hub/config';

const NEW_FREE_FIRST = [
  'workbuddy-cn:free',
  'workbuddy-intl:free',
  'ollama',
  'openrouter_free',
  'google_gemini',
  'deepseek',
];
const NEW_CHEAP_WORKHORSE = [
  'workbuddy-cn:lowcost',
  'workbuddy-intl:lowcost',
  'deepseek',
  'zhipu',
  'dashscope',
  'minimax',
];
const PREVIOUS_SENTINEL_FREE = [
  'openrouter_free',
  'ollama',
  'workbuddy:free',
  'google_gemini',
  'deepseek',
];
const PREVIOUS_SENTINEL_CHEAP = [
  'deepseek',
  'workbuddy:lowcost',
  'zhipu',
  'dashscope',
  'minimax',
];
const PREVIOUS_SPLIT_FREE = [
  'openrouter_free',
  'ollama',
  'workbuddy-cn:free',
  'workbuddy-intl:free',
  'google_gemini',
  'deepseek',
];
const PREVIOUS_SPLIT_CHEAP = [
  'deepseek',
  'workbuddy-cn:lowcost',
  'workbuddy-intl:lowcost',
  'zhipu',
  'dashscope',
  'minimax',
];

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-hub-tier-migration-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function readJson(file: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
}

function tempFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

function ageFile(file: string): void {
  const past = new Date('2020-01-01T00:00:00.000Z');
  fs.utimesSync(file, past, past);
}

function wasNotRewritten(file: string): boolean {
  return fs.statSync(file).mtimeMs < Date.parse('2021-01-01T00:00:00.000Z');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('config — WorkBuddy-first tier defaults', () => {
  it('places workbuddy-cn then workbuddy-intl first in free_first and cheap_workhorse', () => {
    const tiers = createDefaultTiersConfig();
    expect(tiers.tiers.free_first.label).toBe('Free First');
    expect(tiers.tiers.free_first.chain).toEqual(NEW_FREE_FIRST);
    expect(tiers.tiers.cheap_workhorse.label).toBe('Workhorse');
    expect(tiers.tiers.cheap_workhorse.chain).toEqual(NEW_CHEAP_WORKHORSE);
  });

  it('ships default providers with workbuddy-cn before workbuddy-intl', () => {
    const ids = createDefaultProvidersConfig().providers.map((p) => p.id);
    expect(ids).toContain('workbuddy-cn');
    expect(ids).toContain('workbuddy-intl');
    expect(ids.indexOf('workbuddy-cn')).toBeLessThan(ids.indexOf('workbuddy-intl'));
  });
});

describe('loadHubConfigs — atomic migration writeback', () => {
  it('migrates stale legacy providers/tiers on disk atomically and is idempotent', () => {
    const dir = makeTempDir();
    const providersPath = path.join(dir, 'providers.json');
    const tiersPath = path.join(dir, 'tiers.json');
    writeJson(providersPath, {
      version: 1,
      providers: [
        {
          id: 'deepseek',
          label: 'DeepSeek',
          driver: 'api_agent',
          quota_driver: 'balance_api',
          api_format: 'openai',
          base_url: 'https://api.deepseek.com',
          models: [{ id: 'deepseek-chat', context_window: 65536 }],
        },
        {
          id: 'workbuddy',
          label: 'WorkBuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          cli_command: 'my-workbuddy',
          dynamic_models: true,
          models: [{ id: 'custom-wb', context_window: 12345 }],
        },
      ],
    });
    writeJson(tiersPath, {
      version: 1,
      tiers: {
        free_first: {
          label: 'Free First',
          chain: ['openrouter_free', 'google_gemini', 'deepseek'],
          fallback_on: ['rate_limit'],
        },
        cheap_workhorse: {
          label: 'Cheap Workhorse',
          chain: ['deepseek', 'zhipu', 'dashscope', 'minimax'],
          fallback_on: ['rate_limit'],
        },
        workbuddy_cli: {
          label: 'WorkBuddy CLI',
          chain: ['workbuddy'],
          fallback_on: ['rate_limit'],
        },
      },
    });

    const loaded = loadHubConfigs(dir);
    const ids = loaded.providers.providers.map((p) => p.id);
    expect(ids).toContain('workbuddy-cn');
    expect(ids).toContain('workbuddy-intl');
    expect(ids).not.toContain('workbuddy');
    const cn = loaded.providers.providers.find((p) => p.id === 'workbuddy-cn')!;
    expect(cn.cli_command).toBe('my-workbuddy');
    expect(cn.dynamic_models).toBe(true);
    expect(cn.models.map((m) => m.id)).toEqual(['custom-wb']);
    expect(cn.workbuddySource).toBe('cn');
    expect(cn.resetTimezone).toBe('Asia/Shanghai');
    const intl = loaded.providers.providers.find((p) => p.id === 'workbuddy-intl')!;
    expect(intl.workbuddySource).toBe('intl');
    expect(intl.resetTimezone).toBe('UTC');
    expect(loaded.tiers.tiers.free_first.chain).toEqual(NEW_FREE_FIRST);
    expect(loaded.tiers.tiers.cheap_workhorse.label).toBe('Workhorse');
    expect(loaded.tiers.tiers.cheap_workhorse.chain).toEqual(NEW_CHEAP_WORKHORSE);
    expect(loaded.tiers.tiers.workbuddy_cli).toBeUndefined();

    // Normalized migrations were written back to disk atomically.
    const diskProviders = readJson(providersPath);
    const diskIds = diskProviders.providers.map((p: { id: string }) => p.id);
    expect(diskIds).toContain('workbuddy-cn');
    expect(diskIds).toContain('workbuddy-intl');
    expect(diskIds).not.toContain('workbuddy');
    const diskCn = diskProviders.providers.find((p: { id: string }) => p.id === 'workbuddy-cn');
    expect(diskCn.cli_command).toBe('my-workbuddy');
    expect(diskCn.models.map((m: { id: string }) => m.id)).toEqual(['custom-wb']);
    const diskTiers = readJson(tiersPath);
    expect(diskTiers.tiers.free_first.chain).toEqual(NEW_FREE_FIRST);
    expect(diskTiers.tiers.cheap_workhorse.label).toBe('Workhorse');
    expect(diskTiers.tiers.cheap_workhorse.chain).toEqual(NEW_CHEAP_WORKHORSE);
    expect(diskTiers.tiers.workbuddy_cli).toBeUndefined();
    expect(tempFiles(dir)).toEqual([]);

    // Second load is idempotent and does not rewrite already-migrated files.
    ageFile(providersPath);
    ageFile(tiersPath);
    const second = loadHubConfigs(dir);
    expect(second.providers.providers.map((p) => p.id)).toEqual(ids);
    expect(second.tiers.tiers.free_first.chain).toEqual(NEW_FREE_FIRST);
    expect(second.tiers.tiers.cheap_workhorse.chain).toEqual(NEW_CHEAP_WORKHORSE);
    expect(wasNotRewritten(providersPath)).toBe(true);
    expect(wasNotRewritten(tiersPath)).toBe(true);
    expect(tempFiles(dir)).toEqual([]);
  });

  it('migrates previous sentinel and split default chains to the new ordering', () => {
    for (const [free, cheap] of [
      [PREVIOUS_SENTINEL_FREE, PREVIOUS_SENTINEL_CHEAP],
      [PREVIOUS_SPLIT_FREE, PREVIOUS_SPLIT_CHEAP],
    ] as const) {
      const dir = makeTempDir();
      const tiersPath = path.join(dir, 'tiers.json');
      writeJson(tiersPath, {
        version: 1,
        tiers: {
          free_first: { label: 'Free First', chain: [...free], fallback_on: ['rate_limit'] },
          cheap_workhorse: {
            label: 'Cheap Workhorse',
            chain: [...cheap],
            fallback_on: ['rate_limit'],
            timeout_ms: 12345,
          },
        },
      });
      const loaded = loadHubConfigs(dir);
      expect(loaded.tiers.tiers.free_first.chain).toEqual(NEW_FREE_FIRST);
      expect(loaded.tiers.tiers.cheap_workhorse.label).toBe('Workhorse');
      expect(loaded.tiers.tiers.cheap_workhorse.chain).toEqual(NEW_CHEAP_WORKHORSE);
      expect(loaded.tiers.tiers.cheap_workhorse.timeout_ms).toBe(12345);
      const disk = readJson(tiersPath);
      expect(disk.tiers.free_first.chain).toEqual(NEW_FREE_FIRST);
      expect(disk.tiers.cheap_workhorse.chain).toEqual(NEW_CHEAP_WORKHORSE);
      expect(disk.tiers.cheap_workhorse.label).toBe('Workhorse');
    }
  });

  it('preserves truly custom chains and custom providers without rewriting files', () => {
    const dir = makeTempDir();
    const providersPath = path.join(dir, 'providers.json');
    const tiersPath = path.join(dir, 'tiers.json');
    writeJson(providersPath, {
      version: 1,
      providers: [
        {
          id: 'solo',
          label: 'Solo',
          driver: 'api_agent',
          quota_driver: 'rate_limit',
          api_format: 'openai',
          base_url: 'https://example.invalid/v1',
          models: [{ id: 'solo-model', context_window: 1000 }],
        },
      ],
    });
    writeJson(tiersPath, {
      version: 1,
      tiers: {
        free_first: {
          label: 'Free First',
          chain: ['deepseek', 'ollama'],
          fallback_on: ['rate_limit'],
        },
        cheap_workhorse: {
          label: 'Workhorse',
          chain: ['deepseek', 'workbuddy:lowcost', 'zhipu'],
          fallback_on: ['rate_limit'],
        },
        my_tier: {
          label: 'My Tier',
          chain: ['deepseek', 'workbuddy:free'],
          fallback_on: ['rate_limit'],
        },
      },
    });
    ageFile(providersPath);
    ageFile(tiersPath);

    const loaded = loadHubConfigs(dir);
    expect(loaded.providers.providers.map((p) => p.id)).toEqual(['solo']);
    expect(loaded.tiers.tiers.free_first.chain).toEqual(['deepseek', 'ollama']);
    expect(loaded.tiers.tiers.cheap_workhorse.chain).toEqual([
      'deepseek',
      'workbuddy:lowcost',
      'zhipu',
    ]);
    expect(loaded.tiers.tiers.my_tier.chain).toEqual(['deepseek', 'workbuddy:free']);
    expect(wasNotRewritten(providersPath)).toBe(true);
    expect(wasNotRewritten(tiersPath)).toBe(true);
  });

  it('leaves freshly ensured default config files untouched on load', () => {
    const dir = makeTempDir();
    const { providersPath, tiersPath } = ensureHubConfigFiles(dir);
    ageFile(providersPath);
    ageFile(tiersPath);
    const loaded = loadHubConfigs(dir);
    expect(loaded.tiers.tiers.free_first.chain).toEqual(NEW_FREE_FIRST);
    expect(loaded.tiers.tiers.cheap_workhorse.chain).toEqual(NEW_CHEAP_WORKHORSE);
    expect(wasNotRewritten(providersPath)).toBe(true);
    expect(wasNotRewritten(tiersPath)).toBe(true);
  });
});
