import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEEPSEEK_CNY_PER_M_CACHE_HIT,
  DEEPSEEK_CNY_PER_M_CACHE_MISS,
  DEEPSEEK_CNY_PER_M_OUTPUT,
  HubAnalyticsStore,
  estimateDeepseekCostCny,
} from '../hub/analytics';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { buildCapsuleModel, renderCapsule } from '../hud/capsuleView';
import { renderSourceDock } from '../hud/sourceDock';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import { HUD_CSS } from '../hud/styles';
import type { HubPublicSnapshot, Stats } from '../hud/types';

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v39-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length) {
    const rt = runtimes.pop();
    if (rt) await rt.stop();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  return {
    version: 1,
    instance: 'test',
    cliReady: false,
    providers: [
      { id: 'deepseek', label: 'DeepSeek', category: 'api_key', configured: true, status: 'ok' },
      { id: 'openrouter_free', label: 'OpenRouter', category: 'free', configured: true, status: 'ok' },
    ],
    state: {
      version: 2,
      updatedAt: new Date(1000).toISOString(),
      routing: { mode: 'auto', preferredTier: 'free_first' },
      deepseek: { model: 'deepseek-chat', balanceCny: 42.5 },
      workbuddy: { activeModel: 'workbuddy-default' },
      providerSettings: {
        deepseek: { selectedModel: 'deepseek-chat' },
        openrouter_free: { selectedModel: 'qwen3-coder' },
      },
      quotas: {
        deepseek: {
          providerId: 'deepseek',
          driver: 'balance_api',
          source: 'deepseek_monitor',
          status: 'ok',
          balance: 42.5,
          currency: 'CNY',
          updatedAt: new Date(1000).toISOString(),
        },
      },
      tasks: [],
    },
    activeSubagents: [],
    ...overrides,
  };
}

function makeStats(todayTotalTokens: number): Stats {
  return {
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
      inputTokens: todayTotalTokens,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: todayTotalTokens,
      reasoningTokens: 0,
      totalTokens: todayTotalTokens,
      requests: 1,
    },
    balance: {
      isAvailable: true,
      currency: 'CNY',
      totalBalance: '42.50',
    },
  };
}

describe('Contract UI v3.9 §1 — DeepSeek Spent CNY estimation & fallbacks', () => {
  it('computes DeepSeek CNY cost using official cache-hit, cache-miss, and output rates', () => {
    expect(DEEPSEEK_CNY_PER_M_CACHE_HIT).toBe(0.2);
    expect(DEEPSEEK_CNY_PER_M_CACHE_MISS).toBe(2.0);
    expect(DEEPSEEK_CNY_PER_M_OUTPUT).toBe(3.0);

    // 1M input (600k hit @ ¥0.2 + 400k miss @ ¥2.0) + 200k output @ ¥3.0
    // = 0.12 + 0.80 + 0.60 = ¥1.52
    expect(
      estimateDeepseekCostCny({
        inputTokens: 1_000_000,
        cachedTokens: 600_000,
        outputTokens: 200_000,
      }),
    ).toBeCloseTo(1.52, 6);

    // cachedTokens clamped to inputTokens
    expect(
      estimateDeepseekCostCny({
        inputTokens: 500_000,
        cachedTokens: 900_000,
        outputTokens: 0,
      }),
    ).toBeCloseTo(0.1, 6);

    expect(estimateDeepseekCostCny({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 })).toBe(0);
  });

  it('auto-computes costCny in HubAnalyticsStore.record() for deepseek when costCny is omitted/0', () => {
    const dir = makeTempDir();
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2026, 11, 14, 16, 30); // 2026-12-15 00:30 +08

    // Record without costCny (proxy-routed / telemetry report path)
    store.record({
      providerId: 'deepseek',
      timestamp: now,
      inputCacheHit: 1_000_000,
      inputCacheMiss: 500_000,
      outputTokens: 100_000,
      requests: 1,
    });
    // Expected: 1M*0.2 + 0.5M*2.0 + 0.1M*3.0 = 0.20 + 1.00 + 0.30 = ¥1.50
    const stats = store.getWindowStats(now);
    expect(stats.byProvider.deepseek.today.costCny).toBeCloseTo(1.5, 6);
    expect(stats.byProvider.deepseek.today.spendLabel).toBe('¥1.50');
    expect(stats.overall.today.costCny).toBeCloseTo(1.5, 6);
    expect(stats.overall.today.spendLabel).toBe('¥1.50');

    // Non-deepseek provider without cost should remain $0.00 (no DeepSeek rate applied)
    store.record({
      providerId: 'openrouter_free',
      timestamp: now,
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      requests: 1,
    });
    const afterOr = store.getWindowStats(now);
    expect(afterOr.byProvider.openrouter_free.today.costCny).toBeUndefined();
    expect(afterOr.byProvider.openrouter_free.today.spendLabel).toBe('$0.00');
  });

  it('retroactively estimates costCny in getWindowStats() for legacy deepseek buckets with costCny === 0', () => {
    const dir = makeTempDir();
    const now = Date.UTC(2026, 11, 14, 16, 30); // 2026-12-15 00:30 +08
    const legacy = {
      version: 1,
      providers: {
        deepseek: {
          hourly: {},
          daily: {
            // today: 2M hit (¥0.40) + 1M miss (¥2.00) + 500k output (¥1.50) = ¥3.90
            '2026-12-15': {
              inputCacheHit: 2_000_000,
              inputCacheMiss: 1_000_000,
              output: 500_000,
              totalTokens: 3_500_000,
              requests: 4,
              speedSum: 0,
              speedCount: 0,
              costUsd: 0,
              costCny: 0,
              creditsSpent: 0,
              window5hUnits: 0,
            },
            // yesterday: 1M miss (¥2.00) + 100k output (¥0.30) = ¥2.30
            '2026-12-14': {
              inputCacheHit: 0,
              inputCacheMiss: 1_000_000,
              output: 100_000,
              totalTokens: 1_100_000,
              requests: 2,
              speedSum: 0,
              speedCount: 0,
              costUsd: 0,
              costCny: 0,
              creditsSpent: 0,
              window5hUnits: 0,
            },
          },
          monthly: {},
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'analytics.json'), JSON.stringify(legacy), 'utf8');

    const store = new HubAnalyticsStore(dir);
    const stats = store.getWindowStats(now);
    expect(stats.byProvider.deepseek.today.costCny).toBeCloseTo(3.9, 6);
    expect(stats.byProvider.deepseek.today.spendLabel).toBe('¥3.90');
    expect(stats.byProvider.deepseek.yesterday.costCny).toBeCloseTo(2.3, 6);
    expect(stats.byProvider.deepseek.yesterday.spendLabel).toBe('¥2.30');
    expect(stats.byProvider.deepseek['7d'].costCny).toBeCloseTo(6.2, 6);
    expect(stats.byProvider.deepseek['7d'].spendLabel).toBe('¥6.20');
    expect(stats.overall.today.costCny).toBeCloseTo(3.9, 6);
    expect(stats.overall.today.spendLabel).toBe('¥3.90');
    expect(stats.overall['7d'].costCny).toBeCloseTo(6.2, 6);
    expect(stats.overall['7d'].spendLabel).toBe('¥6.20');
  });

  it('falls back to deepseekStats.today when analytics.json has 0 deepseek tokens today', async () => {
    const dir = makeTempDir();
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2026, 11, 14, 16, 30);

    // 1M cache hit (¥0.20) + 500k cache miss (¥1.00) + 200k output (¥0.60) = ¥1.80
    const deepseekStats = {
      today: {
        totalTokens: 1_700_000,
        cacheHitTokens: 1_000_000,
        cacheMissTokens: 500_000,
        outputTokens: 200_000,
      },
    };
    const stats = store.getWindowStats(now, { deepseekStats });
    expect(stats.byProvider.deepseek.today.tokens).toBe(1_700_000);
    expect(stats.byProvider.deepseek.today.costCny).toBeCloseTo(1.8, 6);
    expect(stats.byProvider.deepseek.today.spendLabel).toBe('¥1.80');
    expect(stats.byProvider.deepseek['7d'].costCny).toBeCloseTo(1.8, 6);
    expect(stats.overall.today.costCny).toBeCloseTo(1.8, 6);
    expect(stats.overall.today.spendLabel).toBe('¥1.80');

    // Runtime getPublicSnapshot() also wires deepseekStats into windowStats
    const rtDir = makeTempDir();
    const runtime = await createHubRuntime({
      dataDir: rtDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      loadCustomModels: () => [],
      getDeepseekStats: () => deepseekStats,
    });
    runtimes.push(runtime);
    const snap = runtime.getPublicSnapshot();
    expect(snap.windowStats?.byProvider.deepseek.today.spendLabel).toBe('¥1.80');
    expect(snap.windowStats?.overall.today.spendLabel).toBe('¥1.80');
  });
});

describe('Contract UI v3.9 §2 — Capsule Today total right of tok/s', () => {
  it('renders .agy-hub-today immediately to the right of .agy-hub-rate with source priority', () => {
    // 1) windowStats.byProvider[primary].today.tokens wins
    const snapWindow = makeSnapshot({
      windowStats: {
        overall: {
          today: { tokens: 128_000, spendLabel: '¥0.50' },
          yesterday: { tokens: 0, spendLabel: '$0.00' },
          '7d': { tokens: 128_000, spendLabel: '¥0.50' },
          '30d': { tokens: 128_000, spendLabel: '¥0.50' },
        },
        byProvider: {
          deepseek: {
            today: { tokens: 128_000, spendLabel: '¥0.50' },
            yesterday: { tokens: 0, spendLabel: '¥0.00' },
            '7d': { tokens: 128_000, spendLabel: '¥0.50' },
            '30d': { tokens: 128_000, spendLabel: '¥0.50' },
          },
        },
      },
      providerStats: {
        deepseek: { runTokens: 1000, todayTokens: 50_000, tokensPerSec: 12, activeCount: 0 },
      },
    });
    const model = buildCapsuleModel({
      stats: makeStats(9_000),
      snapshot: snapWindow,
      flash: null,
      now: 1000,
    });
    expect(model).toBeTruthy();
    const rateIdx = model!.labelHtml.indexOf('agy-hub-rate');
    const todayIdx = model!.labelHtml.indexOf('agy-hub-today');
    expect(rateIdx).toBeGreaterThan(-1);
    expect(todayIdx).toBeGreaterThan(rateIdx);
    expect(model!.labelHtml).toContain('Day 128k');

    // 2) providerStats[primary].todayTokens fallback when windowStats is absent
    const snapProvider = makeSnapshot({
      providerStats: {
        deepseek: { runTokens: 0, todayTokens: 25_000, tokensPerSec: 0, activeCount: 0 },
      },
    });
    const htmlProvider = renderCapsule({
      stats: makeStats(9_000),
      snapshot: snapProvider,
      flash: null,
      now: 1000,
    });
    expect(htmlProvider).toContain('agy-hub-today');
    expect(htmlProvider).toContain('Day 25k');

    // 3) stats.today.totalTokens fallback for deepseek only
    const snapLegacy = makeSnapshot();
    const htmlLegacy = renderCapsule({
      stats: makeStats(4_500),
      snapshot: snapLegacy,
      flash: null,
      now: 1000,
    });
    expect(htmlLegacy).toContain('Day 4.5k');

    // Non-deepseek primary does NOT inherit deepseek stats.today.totalTokens
    const snapOr = makeSnapshot({
      activeSubagents: [
        {
          id: 'or-1',
          source: 'hub_mcp',
          providerId: 'openrouter_free',
          modelId: 'qwen3-coder',
          status: 'running',
          startedAt: 500,
          updatedAt: 900,
          totalTokens: 500,
          tokensPerSec: 40,
        },
      ],
    });
    const htmlOr = renderCapsule({
      stats: makeStats(99_000),
      snapshot: snapOr,
      flash: null,
      now: 1000,
    });
    expect(htmlOr).toContain('Day 0');
    expect(htmlOr).not.toContain('Day 99k');

    expect(HUD_BASE_CSS).toContain('.ag-cap-label .agy-hub-today{');
    expect(HUD_BASE_CSS).toContain('font-variant-numeric:tabular-nums');
  });
});

describe('Contract UI v3.9 §3 & §4 — Satin Convex Dock & Muted Dark Red Ring', () => {
  it('defines satin convex radial dome gradients, bevels, and shadows for Light and Dark modes', () => {
    // Light mode satin convex dome + bevel + soft shadow
    expect(HUD_BASE_CSS).toContain(
      '--agy-dock-surface:radial-gradient(circle at 50% 28%,#f8f9fc 0%,#e7ebf2 56%,#d5dce7 100%)',
    );
    expect(HUD_BASE_CSS).toContain(
      '--agy-dock-bevel:inset 0 1.5px 1px rgba(255,255,255,0.85),inset 0 -2px 3px rgba(15,23,42,0.11)',
    );
    expect(HUD_BASE_CSS).toContain(
      '--agy-dock-shadow:0 3px 9px rgba(15,23,42,0.14),0 1px 2px rgba(15,23,42,0.08)',
    );

    // Dark mode satin convex dome + bevel + soft shadow
    expect(HUD_BASE_CSS).toContain(
      '--agy-dock-surface:radial-gradient(circle at 50% 28%,#444754 0%,#323540 56%,#23252d 100%)',
    );
    expect(HUD_BASE_CSS).toContain(
      '--agy-dock-bevel:inset 0 1.5px 1px rgba(255,255,255,0.14),inset 0 -2px 3px rgba(0,0,0,0.45)',
    );
    expect(HUD_BASE_CSS).toContain(
      '--agy-dock-shadow:0 4px 12px rgba(0,0,0,0.52),0 1px 3px rgba(0,0,0,0.35)',
    );

    // Applied to provider Dock superellipse shape and Subagent Hub orb-core / keystone-shape
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-dock-shape{position:relative;width:44px;height:44px;display:inline-flex;align-items:center;justify-content:center;background:var(--agy-dock-surface,var(--agy-dock-bg,#eceff4));box-shadow:var(--agy-dock-bevel);',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone .agy-hub-keystone-shape{position:relative;width:100%;height:100%;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:var(--hub-fill,rgba(255,255,255,0.95));background:var(--hub-surface,var(--agy-dock-surface,var(--hub-fill,rgba(255,255,255,0.95))));',
    );
    expect(HUD_BASE_CSS).toContain(
      '.orb-core{position:absolute;inset:2px;z-index:2;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:var(--hub-surface,var(--agy-dock-surface,var(--hub-fill,rgba(255,255,255,0.95))));box-shadow:var(--hub-bevel,var(--agy-dock-bevel));}',
    );
    expect(HUD_CSS).toContain('--agy-dock-surface:');
  });

  it('brightens Subagent Hub dark-mode keystone surface without altering rainbow, red anomaly, or icon rules', () => {
    // Light mode keeps --agy-dock-surface via --hub-surface
    expect(HUD_BASE_CSS).toContain('--hub-surface:var(--agy-dock-surface);');

    // Dark mode defines brighter --hub-fill, --hub-surface, and --hub-bevel while keeping provider --agy-dock-surface unchanged
    const darkDockSurface = '--agy-dock-surface:radial-gradient(circle at 50% 28%,#444754 0%,#323540 56%,#23252d 100%)';
    const darkHubSurface = '--hub-surface:radial-gradient(circle at 50% 28%,#585c6c 0%,#444856 56%,#343742 100%)';
    expect(HUD_BASE_CSS).toContain(darkDockSurface);
    expect(HUD_BASE_CSS).toContain(darkHubSurface);
    expect(HUD_BASE_CSS).toContain('--hub-fill:rgba(68,72,86,0.96)');
    expect(HUD_BASE_CSS).toContain(
      '--hub-bevel:inset 0 1.5px 1px rgba(255,255,255,0.20),inset 0 -2px 3px rgba(0,0,0,0.40)',
    );

    const lumaStops = (surface: string): number[] =>
      Array.from(surface.matchAll(/#([0-9a-f]{6})/gi), ([, hex]) => {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      });
    const dockLuma = lumaStops(darkDockSurface);
    const hubLuma = lumaStops(darkHubSurface);
    expect(dockLuma).toHaveLength(3);
    expect(hubLuma).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(hubLuma[i]).toBeGreaterThan(dockLuma[i]);
    }

    // Rainbow ring, muted dark red anomaly tokens, and icon rules remain untouched
    expect(HUD_BASE_CSS).toContain(
      '--orb-rainbow: conic-gradient(from 0deg, #4285F4, #EA4335, #FBBC05, #34A853, #4285F4)',
    );
    expect(HUD_BASE_CSS).toContain('--hub-red:#dc2626;');
    expect(HUD_BASE_CSS).toContain('--hub-red:#9f4448;');
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone .hub-glyph{position:relative;z-index:1;width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;transform-origin:center;transition:transform 260ms cubic-bezier(0.22, 1, 0.36, 1);}',
    );
    expect(HUD_BASE_CSS).toContain(
      '#agy-deepseek-popover[data-agy-theme="dark"] .agy-hub-dock-btn .agy-hub-icon-img,#agy-deepseek-popover[data-agy-theme="dark"] .agy-hub-keystone .hub-glyph img,#agy-deepseek-popover[data-agy-theme="dark"] .agy-hub-icon-img,#agy-hub-analytics-popover[data-agy-theme="dark"] .agy-hub-icon-img{filter:brightness(0.80) saturate(0.92);}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.orb-rainbow-ring{position:absolute;inset:0;border-radius:50%;pointer-events:none;z-index:1;background:var(--orb-rainbow);',
    );
    expect(HUD_BASE_CSS).toContain(
      '.orb-glow-bloom{position:absolute;inset:-7px;border-radius:50%;pointer-events:none;z-index:0;opacity:0;transition:opacity 240ms ease;will-change:opacity;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.orb-anomaly-ring{position:absolute;inset:0;border-radius:50%;pointer-events:none;z-index:1;background:var(--hub-red);',
    );
    expect(HUD_BASE_CSS).toContain(
      '.orb-anomaly-orbit-glow{position:absolute;inset:1.5px;border-radius:50%;pointer-events:none;z-index:3;opacity:0;background:conic-gradient(from 0deg,transparent 0deg,var(--hub-red) 55deg,transparent 130deg,transparent 360deg);',
    );
  });

  it('keeps inner rim gray and renders outer red breathing ring + rotating red channel glow in anomaly states', () => {
    // Muted --hub-red in Dark mode, vivid red in Light mode, neutral gray --hub-rim in both
    expect(HUD_BASE_CSS).toContain('#agy-deepseek-popover{--hub-fill:rgba(255,255,255,0.95);--hub-ink:#111111;--hub-rim:rgba(17,17,17,0.14);--hub-red:#dc2626;');
    expect(HUD_BASE_CSS).toContain('#agy-deepseek-popover[data-agy-theme="dark"]{--hub-fill:rgba(68,72,86,0.96);--hub-ink:#f4f4f5;--hub-rim:rgba(255,255,255,0.16);--hub-red:#9f4448;');

    // 1. Inner rim stays neutral gray (never turned red under anomaly states)
    expect(HUD_BASE_CSS).toContain('.hub-inner-rim{fill:none;stroke:var(--hub-rim,rgba(17,17,17,0.14));');
    expect(HUD_BASE_CSS).not.toContain('[data-anomaly="low"] .hub-inner-rim');
    expect(HUD_BASE_CSS).not.toContain('[data-anomaly="high"] .hub-inner-rim');

    // 2. Keystone mounts both .orb-anomaly-ring and .orb-anomaly-orbit-glow
    const html = renderSourceDock({
      providers: [{ id: 'deepseek', label: 'DeepSeek', category: 'api_key', configured: true, status: 'ok' }],
      pinnedSlots: ['deepseek'],
      activeProviderId: 'overview',
      visualState: {
        phase: 'anomaly_low',
        activeCount: 0,
        anomalyLevel: 2,
        anomalyCount: 1,
        routingLocked: false,
        hasPendingTodo: false,
      },
    });
    expect(html).toContain('data-anomaly="low"');
    expect(html).toContain('<span class="orb-anomaly-ring" aria-hidden="true"></span>');
    expect(html).toContain('<span class="orb-anomaly-orbit-glow" aria-hidden="true"></span>');

    // Rainbow ring and bloom are hidden under BOTH low and high anomaly
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="low"] .orb-rainbow-ring,.agy-hub-keystone[data-anomaly="high"] .orb-rainbow-ring{opacity:0;animation:none;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="low"] .orb-glow-bloom,.agy-hub-keystone[data-anomaly="high"] .orb-glow-bloom{opacity:0;}',
    );

    // Outer red breathing ring
    expect(HUD_BASE_CSS).toContain(
      '.orb-anomaly-ring{position:absolute;inset:0;border-radius:50%;pointer-events:none;z-index:1;background:var(--hub-red);-webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 2px));mask:radial-gradient(farthest-side,transparent calc(100% - 2px),#000 calc(100% - 2px));opacity:0;transition:opacity 200ms ease;will-change:opacity;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="low"] .orb-anomaly-ring,.agy-hub-keystone[data-anomaly="high"] .orb-anomaly-ring{opacity:1;animation:orb-anomaly-breathe 2.4s ease-in-out infinite;}',
    );
    expect(HUD_BASE_CSS).toContain('@keyframes orb-anomaly-breathe{0%,100%{opacity:0.35;}50%{opacity:1;}}');

    // 3. Rotating red glow in annular channel between outer ring and gray inner rim (no animated blur)
    expect(HUD_BASE_CSS).toContain(
      '.orb-anomaly-orbit-glow{position:absolute;inset:1.5px;border-radius:50%;pointer-events:none;z-index:3;opacity:0;background:conic-gradient(from 0deg,transparent 0deg,var(--hub-red) 55deg,transparent 130deg,transparent 360deg);-webkit-mask:radial-gradient(farthest-side,transparent calc(100% - 3.5px),#000 calc(100% - 3px),#000 calc(100% - 0.5px),transparent 100%);mask:radial-gradient(farthest-side,transparent calc(100% - 3.5px),#000 calc(100% - 3px),#000 calc(100% - 0.5px),transparent 100%);transform-origin:center;transition:opacity 200ms ease;will-change:transform,opacity;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="low"] .orb-anomaly-orbit-glow,.agy-hub-keystone[data-anomaly="high"] .orb-anomaly-orbit-glow{opacity:1;animation:orb-spin-cw 2.2s linear infinite;}',
    );

    const keyframeBlocks = HUD_BASE_CSS.match(/@keyframes\s+[\w-]+\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
    for (const block of keyframeBlocks) expect(block).not.toContain('blur(');
  });
});

describe('Compact capsule + red top-right badge', () => {
  it('renders only DS + balance + tok/s + Day in the capsule label without model/live/parallel/flash', () => {
    const running = {
      id: 'a1',
      source: 'native_subagent' as const,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'running' as const,
      startedAt: 0,
      lastActivityAt: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      totalTokens: 2500,
      tokensPerSec: 55,
      retryCount: 0,
    };
    const snap = makeSnapshot({
      activeSubagents: [running, { ...running, id: 'a2' }],
      providerStats: {
        deepseek: { runTokens: 2500, todayTokens: 12_000, tokensPerSec: 55, activeCount: 2 },
      },
      visualState: {
        phase: 'parallel',
        activeCount: 2,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: false,
        hasPendingTodo: false,
      },
    });

    const model = buildCapsuleModel({
      stats: makeStats(12_000),
      snapshot: snap,
      flash: { kind: 'fallback', text: 'switched', model: 'glm-4', timestamp: 900 },
      now: 1000,
      theme: 'light',
    });
    expect(model).toBeTruthy();
    const labelHtml = model!.labelHtml;
    const nameIdx = labelHtml.indexOf('>DS<');
    const balanceIdx = labelHtml.indexOf('\u00a542.50');
    const rateIdx = labelHtml.indexOf('agy-hub-rate');
    const speedIdx = labelHtml.indexOf('110 tok/s');
    const todayIdx = labelHtml.indexOf('agy-hub-today');
    const dayIdx = labelHtml.indexOf('Day 12k');
    expect(nameIdx).toBeGreaterThanOrEqual(0);
    expect(balanceIdx).toBeGreaterThan(nameIdx);
    expect(rateIdx).toBeGreaterThan(balanceIdx);
    expect(speedIdx).toBeGreaterThan(balanceIdx);
    expect(todayIdx).toBeGreaterThan(rateIdx);
    expect(dayIdx).toBeGreaterThan(todayIdx);

    // Leaves remain populated for API compatibility.
    expect(model!.leaves.providerLabel).toBe('DS');
    expect(model!.leaves.quotaText).toBe('\u00a542.50');
    expect(model!.leaves.rateText).toBe('110 tok/s');
    expect(model!.leaves.todayText).toBe('12k');
    expect(model!.leaves.modelText).toBeTruthy();
    expect(labelHtml).not.toContain(model!.leaves.modelText);

    // No model, live segment, parallel +N, or flash text in label.
    expect(labelHtml).not.toContain('agy-hub-model');
    expect(labelHtml).not.toContain('agy-hub-live');
    expect(labelHtml).not.toContain('agy-hub-anomaly-label');
    expect(labelHtml).not.toContain('agy-hub-parallel');
    expect(labelHtml).not.toContain('agy-hub-flash');
    expect(labelHtml).not.toContain('\u26A1');

    const html = renderCapsule({
      stats: makeStats(12_000),
      snapshot: snap,
      flash: { kind: 'fallback', text: 'switched', model: 'glm-4', timestamp: 900 },
      now: 1000,
    });
    expect(html).toContain('agy-hub-rate');
    expect(html).toContain('110 tok/s');
    expect(html).toContain('Day 12k');
    expect(html).not.toContain('agy-hub-model');
    expect(html).not.toContain('agy-hub-live');
    expect(html).not.toContain('agy-hub-parallel');
    expect(html).not.toContain('agy-hub-flash');
  });

  it('styles compact capsule with overflow visible and solid red top-right badge with no state overrides', () => {
    const capsuleRule = HUD_BASE_CSS.match(/\.ag-capsule\{[^}]*\}/)?.[0] ?? '';
    expect(capsuleRule).toContain('overflow:visible;');
    expect(capsuleRule).not.toContain('overflow:hidden;');

    const badgeRule = HUD_BASE_CSS.match(/\.ag-cap-badge\{[^}]*\}/)?.[0] ?? '';
    expect(badgeRule).toContain('position:absolute;');
    expect(badgeRule).toContain('top:-6px;');
    expect(badgeRule).toContain('right:-6px;');
    expect(badgeRule).toContain('background:#dc2626;');
    expect(badgeRule).toContain('color:#ffffff;');
    expect(badgeRule).toContain('border-radius:999px;');
    expect(badgeRule).toContain('pointer-events:none;');
    expect(HUD_BASE_CSS).toContain('.ag-cap-badge:empty{display:none;}');

    expect(HUD_BASE_CSS).toContain('--ag-cap-badge-bg:#dc2626;--ag-cap-badge-fg:#ffffff;');
    expect(HUD_BASE_CSS).toContain('--ag-cap-run-badge-bg:#dc2626;--ag-cap-run-badge-fg:#ffffff;');

    // No state/theme rule overrides the badge fill or text color.
    const badgeRules = HUD_BASE_CSS.match(/[^{}]*\.ag-cap-badge[^{}]*\{[^}]*\}/g) ?? [];
    expect(badgeRules.length).toBeGreaterThanOrEqual(2);
    for (const rule of badgeRules) {
      expect(rule).not.toMatch(/background:(?!\s*#dc2626)/);
      expect(rule).not.toMatch(/(?<![-\w])color:(?!\s*#ffffff)/);
    }
    expect(HUD_BASE_CSS).not.toMatch(
      /\[data-state="(?:anomaly_low|anomaly_high|degraded)"\][^{}]*\.ag-cap-badge/,
    );

    // Legacy error badge rule cannot override red/white/absolute/top/right/line-height/box-shadow.
    const legacyBadgeRule = HUD_BASE_CSS.match(/\.agy-hub-err-badge\{[^}]*\}/)?.[0] ?? '';
    expect(legacyBadgeRule).not.toMatch(
      /position:|top:|right:|background:|color:|line-height:|box-shadow:/,
    );
  });
});
