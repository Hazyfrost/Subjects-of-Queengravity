import { ensureHudStyle } from './styles';
import {
  FLASH_DURATION_MS,
  buildCapsuleModel,
  isFlashActive,
  legacyCapsuleHtml,
  primaryProviderId,
} from './capsuleView';
import { getWorkbuddyEditionLabel, renderHubPanel, renderSourceRail } from './providerCards';
import { createIconHydrator } from './iconHydrator';
import { renderTaskDrawer } from './taskDrawer';
import { sampleAntigravityTheme, applySampledTheme } from './themeSampler';
import { MAX_DOCK_PRESETS, resolveKeystoneVisual, type DockStatus } from './sourceDock';
import { createLiveMotion, type LiveMotionController } from './liveMotion';
import { formatTokenSpeed } from './overviewPanel';
import {
  HUD_ANALYTICS_POPOVER_ID,
  HUD_ANALYTICS_Z_INDEX,
  renderAnalyticsPopover,
  positionAnalyticsPopover,
  bindChartHover,
} from './analyticsPopover';
import {
  AnalyticsMetric,
  AnalyticsRange,
  AnalyticsSeries,
  HUD_BADGE_ID,
  HUD_POPOVER_ID,
  HubFlashEvent,
  HubPublicSnapshot,
  HudMetricRange,
  HudVisualTelemetry,
  Stats,
  SubagentConfig,
  WorkbuddyEdition,
  WorkbuddySourceId,
  WorkbuddyV2Snapshot,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  balanceText,
  cacheRate,
  currencySymbol,
  formatCountdown,
  formatTokens,
  hubIpcChannel,
  hudLookupProviderEntry,
  hudProviderIdsMatch,
  hudWorkbuddyGroupMatch,
  isCapsuleVisualPhase,
  isCoolingDown,
  isHudWorkbuddyAlias,
  isWorkbuddyProviderId,
  normalizeHudWorkbuddySourceId,
  normalizeWorkbuddyEdition,
  resolveHudActiveWorkbuddySource,
  resolveVisualState,
  SETTLED_DURATION_MS,
  SETTLED_MIN_RUN_MS,
  shortName,
  sourceIdForHudWorkbuddy,
  editionForHudWorkbuddySource,
} from './types';

export interface IpcLike {
  invoke(channel: string, ...args: unknown[]): Promise<any>;
  on(channel: string, listener: (...args: any[]) => void): unknown;
  send(channel: string, ...args: unknown[]): void;
  removeListener?(channel: string, listener: (...args: any[]) => void): void;
}

export interface FloatingHubDeps {
  ipc: IpcLike;
  document: Document;
  window: Window & typeof globalThis;
  now?: () => number;
}

export interface FloatingHubDiagnostics {
  positionBadgeCalls: number;
  renderBadgeCalls: number;
  renderPopoverCalls: number;
  iconUrls: number;
  iconAttempted: number;
  iconInFlight: number;
  liveDeltaApplied: number;
  leafWrites: number;
  popoverHtmlBuilds: number;
  animationFrames: number;
  animationPausedReason: string;
}

export interface FloatingHub {
  setStats(stats: Stats | null): void;
  setSnapshot(snapshot: HubPublicSnapshot | null): void;
  flash(event: HubFlashEvent): void;
  loadSubagentConfig(force?: boolean): Promise<void>;
  poll(): void;
  destroy(): void;
  readonly badge: HTMLDivElement | null;
  readonly popover: HTMLDivElement | null;
  readonly diagnostics: FloatingHubDiagnostics;
}

type RevisionedSnapshot = HubPublicSnapshot & { revision?: number };

interface CapsuleLabelCache {
  capsule: HTMLElement;
  label: HTMLElement;
  lanes: HTMLElement;
  badge: HTMLElement;
  slot: HTMLElement;
  nameEl: HTMLElement;
  modelEl: HTMLElement | null;
  quotaEl: HTMLElement | null;
  liveEl: HTMLElement | null;
  anomalyEl: HTMLElement | null;
  liveTextNode: Text | null;
  parallelEl: HTMLElement | null;
  flashEl: HTMLElement | null;
  rateEl: HTMLElement | null;
  todayEl: HTMLElement | null;
  labelSig: string;
}

interface DockButtonLeaf {
  id: string;
  btn: HTMLElement;
  dotEl: HTMLElement | null;
  status: string | undefined;
  unifiedWorkbuddy?: boolean;
}

interface MetricsCardLeaf {
  runValue: HTMLElement | null;
  runTile: HTMLElement | null;
  runSubEl: HTMLElement | null;
  tokensValue: HTMLElement | null;
  spentValue: HTMLElement | null;
}

interface ProviderRowLeaf {
  id: string;
  row: HTMLElement;
  nameEl: HTMLElement | null;
  statusEl: HTMLElement | null;
  dotEl: HTMLElement | null;
  dotClass: string;
  unifiedWorkbuddy?: boolean;
}

interface TaskRowLeaf {
  kind: 'activity' | 'task';
  id: string;
  row: HTMLElement;
  metaTarget: HTMLElement | Text | null;
  metaHasElements: boolean;
  ageBase: string;
  ageSep: string;
  ageSuffix: string;
  lastAgeSec: number;
  startedAtMs: number;
  active: boolean;
}

interface LiveDeltaTaskSummary {
  taskId: string;
  status: string;
  tool?: string;
  provider?: string;
  model?: string;
  startedAt?: string;
  updatedAt?: string;
  endedAt?: string;
  totalTokens?: number;
  spent?: string;
  spentCredits?: number;
  error?: string;
}

interface LiveDeltaTokenCounters {
  runTokens?: number;
  todayTokens?: number;
  sessionTokens?: number;
  deepseekTodayTokens?: number;
  costCnyToday?: number;
  costUsdToday?: number;
  creditsSpentToday?: number;
  window5hUnitsToday?: number;
  balanceCny?: number | null;
  workbuddyCredits?: number | null;
  cooldownCount?: number;
  cooldownUntilMs?: number;
}

interface LiveDeltaPayload {
  version?: number;
  revision?: number;
  snapshotRevision?: number;
  phase?: HudVisualTelemetry['phase'];
  activeCount?: number;
  anomalyLevel?: HudVisualTelemetry['anomalyLevel'];
  anomalyCount?: number;
  routingLocked?: boolean;
  hasPendingTodo?: boolean;
  degradedReason?: HudVisualTelemetry['degradedReason'] | null;
  waitingSinceMs?: number | null;
  settledSeq?: number;
  tokensPerSec?: number;
  errorAgentCount?: number;
  lastSessionTopBurn?: HubPublicSnapshot['lastSessionTopBurn'] | null;
  visualState?: HudVisualTelemetry;
  providerStats?: Record<string, NonNullable<HubPublicSnapshot['providerStats']>[string]>;
  removedProviders?: string[];
  activeSubagents?: NonNullable<HubPublicSnapshot['activeSubagents']>;
  tasks?: LiveDeltaTaskSummary[];
  tokenCounters?: LiveDeltaTokenCounters;
  cooldowns?: HubPublicSnapshot['state']['cooldowns'];
}

interface PreloadDeltaBridge {
  onHubLiveDelta?(listener: (delta: LiveDeltaPayload) => void): (() => void) | void;
}

export function createFloatingHub(deps: FloatingHubDeps): FloatingHub {
  const { ipc, document: doc, window: win } = deps;
  const nowFn = deps.now ?? (() => Date.now());

  // Resolve DOM globals off the injected window so the preload never touches
  // bare globals that may be absent inside a sandboxed vm context.
  const getComputedStyleFn = (el: Element): CSSStyleDeclaration => win.getComputedStyle(el);
  const MutationObserverCtor: typeof MutationObserver | undefined =
    typeof win.MutationObserver === 'function' ? win.MutationObserver : undefined;
  const ResizeObserverCtor: typeof ResizeObserver | undefined =
    typeof (win as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver === 'function'
      ? (win as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver
      : undefined;
  const AbortControllerCtor: typeof AbortController | undefined =
    typeof (win as unknown as { AbortController?: typeof AbortController }).AbortController === 'function'
      ? (win as unknown as { AbortController: typeof AbortController }).AbortController
      : undefined;

  // v28 T2 fallback cadences used only in revisioned push mode.
  const MODERN_FALLBACK_OPEN_MS = 20_000;
  const MODERN_FALLBACK_CLOSED_MS = 45_000;
  const TRACKER_INTERVAL_MS = 250;
  const OPACITY_CHECK_INTERVAL_MS = 5000;

  let badge: HTMLDivElement | null = null;
  let popover: HTMLDivElement | null = null;
  let analyticsPopover: HTMLElement | null = null;
  let stopped = false;
  let firstSeen = 0;
  let latestStats: Stats | null = null;
  let snapshot: HubPublicSnapshot | null = null;
  let currentTheme: 'light' | 'dark' = 'light';
  let flashEvent: HubFlashEvent | null = null;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  let subagentConfig: SubagentConfig | null = null;
  let configFetchedAt = 0;
  let selectedProviderId = 'deepseek';
  const iconHydrator = createIconHydrator(ipc);
  let lastRequestKey = '';
  let lastAutoRefresh = 0;
  let liveRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let statsInFlight = false;
  let hubStateInFlight = false;
  let hubStatePromise: Promise<void> | null = null;
  let popoverDirty = true;
  let popoverRenderedOnce = false;
  let lastPanelHtml: string | null = null;
  let lastDockHtml: string | null = null;
  let lastCapsuleLabelHtml: string | null = null;
  let lastThemeSampleKey = '';
  let lastLiveRefreshAt = nowFn();
  let cooldownActiveLast = false;
  let positionBadgeCalls = 0;
  let renderBadgeCalls = 0;
  let renderPopoverCalls = 0;
  let leafWrites = 0;
  let popoverHtmlBuilds = 0;
  let liveDeltaApplied = 0;
  let lastRenderKey = '';
  let statsFreshFromSnapshotAt = 0;

  // Live-delta subscription, visual/cooldown caches, leaf DOM cache, and live motion driver.
  let lastLiveDeltaRevision = 0;
  let deltaSubscribed = false;
  let deltaUnsubscribe: (() => void) | null = null;
  let liveMotion: LiveMotionController | null = null;
  let lastAnimationFrames = 0;
  let lastLiveMotionPausedReason = 'idle';
  let liveMotionAttachDirty = false;
  let closedPopoverRenderBudget = 0;
  let visualCache: HudVisualTelemetry | null = null;
  let visualCacheValidUntil = Number.POSITIVE_INFINITY;
  let visualCacheDirty = true;
  let cooldownSigCache = '';
  let cooldownSigValidUntil = Number.POSITIVE_INFINITY;
  let cooldownSigDirty = true;
  let capsuleCache: CapsuleLabelCache | null = null;
  let mountedShell: HTMLElement | null = null;
  let lastPopoverStructureSig = '';
  let cachedDock: HTMLElement | null = null;
  let cachedKeystone: HTMLElement | null = null;
  let cachedKeystoneDots: HTMLElement | null = null;
  let cachedKeystonePill: HTMLElement | null = null;
  let cachedDockButtons: DockButtonLeaf[] = [];
  let cachedHeaderPill: HTMLElement | null = null;
  let cachedOverviewHeadRate: HTMLElement | null = null;
  let cachedProviderName: HTMLElement | null = null;
  let cachedProviderHeadRate: HTMLElement | null = null;
  let cachedProviderHeadDot: HTMLElement | null = null;
  let cachedHeroValue: HTMLElement | null = null;
  let cachedHeroLabel: HTMLElement | null = null;
  let cachedMetricsCards: Record<string, MetricsCardLeaf> = {};
  let cachedProviderRows: ProviderRowLeaf[] = [];
  let cachedTaskRows: TaskRowLeaf[] = [];

  // v28 — lifecycle / event-driven positioning / push-mode state.
  let revisionedHub = false;
  let lifecycleAbort: AbortController | null = null;
  let rootAbort: AbortController | null = null;
  let manualLifecycleCleanup: (() => void) | null = null;
  let trackerTimer: ReturnType<typeof setInterval> | undefined;
  let resizeObserver: ResizeObserver | null = null;
  let themeMq: MediaQueryList | null = null;
  let themeMqHandler: ((event?: unknown) => void) | null = null;
  let cachedComposer: HTMLElement | null = null;
  let lastComposerScanAt = Number.NEGATIVE_INFINITY;
  let composerLayerCache: { el: HTMLElement; signature: string; layer: number } | null = null;
  let windowFocused = true;
  let lastHubStateAt = nowFn();
  let lastResumeRefreshAt = 0;
  let activeCooldownKeyLast = '';
  let mutationObserver: MutationObserver | null = null;
  let observerTimer: ReturnType<typeof setTimeout> | undefined;
  let themeObserver: MutationObserver | null = null;
  let themeTimer: ReturnType<typeof setTimeout> | undefined;

  // contract_v2 §6 — analytics + collapsible stats state.
  let analyticsRange: AnalyticsRange = 'week';
  let analyticsMetric: AnalyticsMetric = 'tokens';
  let analyticsSeries: AnalyticsSeries | null = null;
  let analyticsLoading = false;
  let statsExpanded = false;
  let analyticsRequestSeq = 0;
  // Contract UI v3.4 §3.2 — unified metrics card range (Today | Yesterday | 7D | 30D).
  let metricRange: HudMetricRange = 'today';

  // WorkBuddy v2 thin HUD state (event-driven, zero polling).
  let workbuddySnapshot: WorkbuddyV2Snapshot | null = null;
  // Contract v1 §F — per-source WorkBuddy snapshots, login banners and timers (CN/INTL independent).
  let workbuddySnapshots: Partial<Record<WorkbuddySourceId, WorkbuddyV2Snapshot | null>> = {};
  let wbModelDropdownOpen = false;
  let wbEditingModelId: string | null = null;
  let wbLoginModalOpen = false;
  let wbLoginStatus: string | null = null;
  let wbLoginStatusKind: 'pending' | 'success' | 'error' | null = null;
  let wbLoginPendingEdition: WorkbuddyEdition | null = null;
  let wbLoginStatusTimer: ReturnType<typeof setTimeout> | undefined;
  let wbLoginStatusBySource: Partial<
    Record<WorkbuddySourceId, { text: string | null; kind: 'pending' | 'success' | 'error' | null }>
  > = {};
  let wbLoginTimers: Partial<Record<WorkbuddySourceId, ReturnType<typeof setTimeout>>> = {};
  let wbLoginPendingEditionBySource: Partial<Record<WorkbuddySourceId, WorkbuddyEdition>> = {};
  let addProviderOpen = false;
  let addProviderKind: 'api' | 'local' = 'api';
  let addProviderDraft: { name?: string; baseUrl?: string; defaultModel?: string } = {};
  let priorityModalOpen = false;

  function activeWorkbuddySourceId(): WorkbuddySourceId {
    return resolveHudActiveWorkbuddySource(snapshot, selectedProviderId);
  }

  function shouldUsePerSourceWorkbuddy(): boolean {
    if (selectedProviderId === WORKBUDDY_SOURCE_CN || selectedProviderId === WORKBUDDY_SOURCE_INTL) {
      return true;
    }
    return Boolean(
      snapshot?.workbuddySources ||
        snapshot?.state?.workbuddySources ||
        snapshot?.workbuddyActiveSource ||
        snapshot?.state?.workbuddyActiveSource,
    );
  }

  function wbIncludeSource(sourceId: WorkbuddySourceId, rawProviderId?: string): boolean {
    if (shouldUsePerSourceWorkbuddy()) return true;
    if (sourceId === WORKBUDDY_SOURCE_INTL) return true;
    if (rawProviderId === WORKBUDDY_SOURCE_CN || rawProviderId === WORKBUDDY_SOURCE_INTL) return true;
    return false;
  }

  function isValidWorkbuddyV2Snapshot(res: any): res is WorkbuddyV2Snapshot {
    return Boolean(res && res.success !== false && (res.quad || res.models || res.freeQuota));
  }

  function applyWorkbuddyV2Snapshot(sourceId: WorkbuddySourceId, res: any): boolean {
    if (!isValidWorkbuddyV2Snapshot(res)) return false;
    workbuddySnapshots = { ...workbuddySnapshots, [sourceId]: res };
    if (sourceId === WORKBUDDY_SOURCE_CN) workbuddySnapshot = res;
    return true;
  }

  const getMergedPriorityOrder = (): string[] => {
    const providers = snapshot?.providers || [];
    const saved = snapshot?.state?.providerPriority?.order || [];
    const visibleIds = new Set(providers.map((p) => p.id));
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of saved) {
      if (visibleIds.has(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    for (const p of providers) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        out.push(p.id);
      }
    }
    return out;
  };

  /* ------------------------------ geometry ------------------------------ */

  const findComposer = (): HTMLElement | null => {
    const vh = win.innerHeight;
    let best: HTMLElement | null = null;
    let bestScore = -1;
    const candidates = doc.querySelectorAll<HTMLElement>('textarea, [contenteditable="true"], [role="textbox"]');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const rect = el.getBoundingClientRect();
      if (rect.width < 200 || rect.height < 24) continue;
      if (rect.bottom < vh * 0.3) continue;
      const cs = getComputedStyleFn(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const score = rect.width * rect.height + rect.bottom;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  };

  const getComposer = (now = nowFn(), forceScan = false): HTMLElement | null => {
    if (forceScan) {
      cachedComposer = findComposer();
      lastComposerScanAt = now;
      return cachedComposer;
    }
    if (cachedComposer && !cachedComposer.isConnected) cachedComposer = null;
    if (!cachedComposer) {
      // Fast discovery cadence; avoids re-querying the DOM on every rect change.
      if (now - lastComposerScanAt >= 500) {
        cachedComposer = findComposer();
        lastComposerScanAt = now;
      }
      return cachedComposer;
    }
    // Low-frequency validation of the cached composer reference.
    if (now - lastComposerScanAt >= 500) {
      cachedComposer = findComposer();
      lastComposerScanAt = now;
    }
    return cachedComposer;
  };

  const clearIconCache = (): void => {
    try {
      const theme = iconHydrator.getTheme();
      const flipped = theme === 'dark' ? 'light' : 'dark';
      iconHydrator.setTheme(flipped);
      iconHydrator.setTheme(theme);
    } catch {
      /* cache reset is best-effort */
    }
  };

  const applyTheme = (): 'light' | 'dark' => {
    let mode: 'light' | 'dark' = currentTheme;
    try {
      const sampled = sampleAntigravityTheme(doc, win, getComposer(nowFn()), getComputedStyleFn);
      mode = sampled.mode;
      currentTheme = mode;
      const sampleKey = [
        sampled.mode,
        sampled.panelBg,
        sampled.surfaceBg,
        sampled.border,
        sampled.text,
        sampled.muted,
        sampled.accent,
      ].join('|');
      if (sampleKey !== lastThemeSampleKey) {
        lastThemeSampleKey = sampleKey;
        applySampledTheme([badge, popover, analyticsPopover], sampled);
      }
      if (badge) {
        const capsule = capsuleCache?.capsule ?? badge.querySelector<HTMLElement>('.ag-capsule');
        if (capsule && capsule.getAttribute('data-theme') !== mode) capsule.setAttribute('data-theme', mode);
      }
      if (iconHydrator.getTheme() !== sampled.mode) {
        iconHydrator.setTheme(sampled.mode);
        if (popover) void iconHydrator.hydrate(popover);
        if (analyticsPopover) void iconHydrator.hydrate(analyticsPopover);
      }
    } catch {
      /* theme sampling is best-effort (sandboxed/renderer quirks) */
    }
    return mode;
  };

  const scheduleThemeRefresh = (): void => {
    if (stopped) return;
    if (themeTimer) clearTimeout(themeTimer);
    themeTimer = setTimeout(() => {
      themeTimer = undefined;
      if (stopped || !badge) return;
      applyTheme();
    }, 250);
  };

  const composerAncestorSignature = (composer: HTMLElement): string => {
    let sig = '';
    let node: HTMLElement | null = composer;
    for (let depth = 0; node && depth < 12 && node !== doc.body; depth++) {
      sig += `${node.tagName}.${node.getAttribute('class') || ''}|${node.getAttribute('style') || ''};`;
      node = node.parentElement;
    }
    return sig;
  };

  const composerLayer = (composer: HTMLElement): number => {
    const signature = composerAncestorSignature(composer);
    if (
      composerLayerCache &&
      composerLayerCache.el === composer &&
      composerLayerCache.signature === signature
    ) {
      return composerLayerCache.layer;
    }
    let z = 0;
    let node: HTMLElement | null = composer;
    for (let depth = 0; node && depth < 12 && node !== doc.body; depth++) {
      const value = parseInt(getComputedStyleFn(node).zIndex || '0', 10);
      if (Number.isFinite(value)) z = Math.max(z, value);
      node = node.parentElement;
    }
    composerLayerCache = { el: composer, signature, layer: z };
    return z;
  };

  const positionBadge = (): 'right' | 'left' => {
    positionBadgeCalls++;
    if (!badge) return 'right';
    const composer = getComposer(nowFn());
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    if (composer) {
      if (badge.classList.contains('agy-ds-wait')) badge.classList.remove('agy-ds-wait');
      const w = badge.offsetWidth || 120;
      const h = badge.offsetHeight || 26;
      const rect = composer.getBoundingClientRect();
      const gap = 6;
      const right = Math.max(12, Math.min(vw - rect.right + (3.75 + 1 / 3) * h, vw - w - 12));
      const top = Math.max(12, Math.min(rect.bottom + gap - h / 6, vh - h - 12));
      const layer = Math.max(1, composerLayer(composer) + 1);
      if (badge.style.zIndex !== String(layer)) badge.style.zIndex = String(layer);
      if (popover && popover.style.zIndex !== String(layer + 1)) {
        popover.style.zIndex = String(layer + 1);
      }
      if (analyticsPopover) {
        const popoverZ = popover ? parseInt(popover.style.zIndex || '', 10) || 0 : 0;
        const nextZ = String(Math.max(HUD_ANALYTICS_Z_INDEX, layer + 2, popoverZ + 1));
        if (analyticsPopover.style.zIndex !== nextZ) analyticsPopover.style.zIndex = nextZ;
      }
      if (badge.style.left !== 'auto') badge.style.left = 'auto';
      if (badge.style.bottom !== 'auto') badge.style.bottom = 'auto';
      if (badge.style.right !== `${right}px`) badge.style.right = `${right}px`;
      if (badge.style.top !== `${top}px`) badge.style.top = `${top}px`;
      return 'right';
    }
    if (firstSeen && nowFn() - firstSeen > 6000 && badge.classList.contains('agy-ds-wait')) {
      badge.classList.remove('agy-ds-wait');
    }
    if (badge.style.left !== '12px') badge.style.left = '12px';
    if (badge.style.bottom !== '12px') badge.style.bottom = '12px';
    if (badge.style.right !== 'auto') badge.style.right = 'auto';
    if (badge.style.top !== 'auto') badge.style.top = 'auto';
    if (analyticsPopover) {
      const badgeZ = parseInt(badge.style.zIndex || '', 10) || 0;
      const popoverZ = popover ? parseInt(popover.style.zIndex || '', 10) || 0 : 0;
      const nextZ = String(Math.max(HUD_ANALYTICS_Z_INDEX, badgeZ + 1, popoverZ + 1));
      if (analyticsPopover.style.zIndex !== nextZ) analyticsPopover.style.zIndex = nextZ;
    }
    return 'left';
  };

  const positionPopover = (): void => {
    if (!popover || !badge) return;
    const anchor = positionBadge();
    const rect = badge.getBoundingClientRect();
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    const width = popover.offsetWidth || 482;
    const gap = 10;
    const bottom = Math.max(12, Math.min(vh - rect.top + gap, vh - 12));
    if (popover.style.top !== 'auto') popover.style.top = 'auto';
    const bottomPx = `${bottom}px`;
    if (popover.style.bottom !== bottomPx) popover.style.bottom = bottomPx;
    if (anchor === 'right') {
      const right = Math.max(12, Math.min(vw - rect.right, vw - width - 12));
      if (popover.style.left !== 'auto') popover.style.left = 'auto';
      const rightPx = `${right}px`;
      if (popover.style.right !== rightPx) popover.style.right = rightPx;
    } else {
      const left = Math.max(12, Math.min(rect.left, vw - width - 12));
      const leftPx = `${left}px`;
      if (popover.style.left !== leftPx) popover.style.left = leftPx;
      if (popover.style.right !== 'auto') popover.style.right = 'auto';
    }
    if (statsExpanded) {
      positionAnalyticsPopover(analyticsPopover, popover, vw, vh);
    }
  };

  /* ------------------------------ rendering ----------------------------- */

  const setAttrIfChanged = (el: Element, name: string, value: string): void => {
    if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
      leafWrites++;
    }
  };

  const SNAPSHOT_STATS_FRESH_MS = 6000;

  const hashString = (input: string): string => {
    let hash = 2166136261;
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${(hash >>> 0).toString(36)}:${input.length}`;
  };

  // Streaming FNV digest for legacy revision-less snapshots. It never allocates
  // a full JSON string (and never calls JSON.stringify on the snapshot).
  const hashUnknown = (value: unknown): string => {
    let hash = 2166136261;
    let count = 0;
    const feed = (text: string): void => {
      count += text.length;
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
    };
    const walk = (val: unknown, depth: number): void => {
      if (depth > 20) return;
      if (val === null || val === undefined) {
        feed('n');
        return;
      }
      const kind = typeof val;
      if (kind === 'string') {
        const s = val as string;
        feed(`s${s.length}:${s}`);
        return;
      }
      if (kind === 'number' || kind === 'boolean' || kind === 'bigint') {
        feed(`${kind[0]}${String(val)}`);
        return;
      }
      if (kind === 'function' || kind === 'symbol') return;
      if (Array.isArray(val)) {
        feed(`[${val.length}`);
        for (const item of val) walk(item, depth + 1);
        feed(']');
        return;
      }
      const obj = val as Record<string, unknown>;
      const keys = Object.keys(obj);
      feed(`{${keys.length}`);
      for (const key of keys) {
        feed(`k${key.length}:${key}`);
        walk(obj[key], depth + 1);
      }
      feed('}');
    };
    walk(value, 0);
    return `${(hash >>> 0).toString(36)}:${count}`;
  };

  const totalsSignature = (t: {
    inputTokens?: number;
    outputTokens?: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
    requests?: number;
  } | null | undefined): string =>
    t
      ? `${t.inputTokens ?? 0},${t.outputTokens ?? 0},${t.cacheHitTokens ?? 0},${t.cacheMissTokens ?? 0},${t.reasoningTokens ?? 0},${t.totalTokens ?? 0},${t.requests ?? 0}`
      : '-';

  const statsSignature = (stats: Stats | null): string => {
    if (!stats) return 'null';
    const b = stats.balance;
    const lr = stats.lastRequest;
    return [
      stats.success ? 1 : 0,
      stats.configured ? 1 : 0,
      totalsSignature(stats.session),
      totalsSignature(stats.today),
      b
        ? `${b.isAvailable ? 1 : 0},${b.currency ?? ''},${b.totalBalance ?? ''},${b.grantedBalance ?? ''},${b.toppedUpBalance ?? ''},${b.fetchedAt ?? ''},${b.refreshing ? 1 : 0}`
        : '-',
      lr ? `${lr.model ?? ''},${lr.timestamp ?? ''},${lr.totalTokens ?? ''}` : '-',
      stats.sessionEffort ?? '',
      stats.orchestrator?.model ?? '',
      stats.orchestrator?.isDeepseek ? 1 : 0,
      stats.orchestratorEffort ?? '',
      stats.subagentEffort ?? '',
      stats.subagentModel ?? '',
    ].join('|');
  };

  const snapshotRevisionOf = (snap: HubPublicSnapshot | null): number | null => {
    const rev = (snap as RevisionedSnapshot | null)?.revision;
    return typeof rev === 'number' && Number.isFinite(rev) ? rev : null;
  };

  const isRevisionedSnapshot = (snap: HubPublicSnapshot | null): boolean =>
    snapshotRevisionOf(snap) !== null;

  const writeLeafText = (el: Element | null, value: string): void => {
    if (!el) return;
    if (el.textContent !== value) {
      el.textContent = value;
      leafWrites++;
    }
  };

  const writeLeafTextNode = (node: Text | null, value: string): void => {
    if (!node) return;
    if (node.nodeValue !== value) {
      node.nodeValue = value;
      leafWrites++;
    }
  };

  const writeLeafAttr = (el: Element | null, name: string, value: string): void => {
    if (!el) return;
    if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
      leafWrites++;
    }
  };

  const removeLeafAttr = (el: Element | null, name: string): void => {
    if (!el) return;
    if (el.hasAttribute(name)) {
      el.removeAttribute(name);
      leafWrites++;
    }
  };

  const writeLeafClassFlag = (el: Element | null, token: string, enabled: boolean): void => {
    if (!el) return;
    if (el.classList.contains(token) !== enabled) {
      el.classList.toggle(token, enabled);
      leafWrites++;
    }
  };

  const writeLeafClassExact = (el: Element | null, next: string): void => {
    if (!el) return;
    if (el.className !== next) {
      el.className = next;
      leafWrites++;
    }
  };

  const invalidateSnapshotDerivedCaches = (): void => {
    visualCacheDirty = true;
    cooldownSigDirty = true;
    visualCacheValidUntil = Number.POSITIVE_INFINITY;
    cooldownSigValidUntil = Number.POSITIVE_INFINITY;
  };

  const hasPushedVisualState = (snap: HubPublicSnapshot | null): boolean => {
    if (!snap) return false;
    const raw =
      (snap as { visualState?: Partial<HudVisualTelemetry> }).visualState ??
      (snap.state as { visualState?: Partial<HudVisualTelemetry> } | undefined)?.visualState;
    return Boolean(raw && typeof raw === 'object' && isCapsuleVisualPhase((raw as { phase?: unknown }).phase));
  };

  const computeVisualBoundary = (snap: HubPublicSnapshot, now: number): number => {
    if (hasPushedVisualState(snap)) {
      const raw =
        (snap as { visualState?: Partial<HudVisualTelemetry> }).visualState ??
        (snap.state as { visualState?: Partial<HudVisualTelemetry> } | undefined)?.visualState;
      if (raw && raw.phase !== 'settled') return Number.POSITIVE_INFINITY;
      const live =
        (snap.activeSubagents ?? []).some((a) => a.status === 'running' || a.status === 'waiting') ||
        (snap.state?.tasks ?? []).some((t) => t.status === 'running');
      if (!live && Number(snap.errorAgentCount ?? 0) <= 0) return Number.POSITIVE_INFINITY;
    }
    let boundary = Number.POSITIVE_INFINITY;
    const cooldowns = snap.state?.cooldowns ?? {};
    for (const id in cooldowns) {
      if (!Object.prototype.hasOwnProperty.call(cooldowns, id)) continue;
      const until = Date.parse(cooldowns[id]?.until ?? '');
      if (Number.isFinite(until) && until > now && until < boundary) boundary = until;
    }
    for (const activity of snap.activeSubagents ?? []) {
      if (!activity) continue;
      const anomaly = activity.anomaly;
      if (anomaly && activity.status !== 'completed' && activity.status !== 'aborted') {
        if (
          typeof anomaly.displayUntil === 'number' &&
          anomaly.displayUntil > now &&
          anomaly.displayUntil < boundary
        ) {
          boundary = anomaly.displayUntil;
        }
        if (
          anomaly.severity === 'hanging' &&
          typeof anomaly.flashUntil === 'number' &&
          anomaly.flashUntil > now &&
          anomaly.flashUntil < boundary
        ) {
          boundary = anomaly.flashUntil;
        }
      }
      if (activity.status === 'completed' && typeof activity.endedAt === 'number' && activity.endedAt > 0) {
        const end = activity.endedAt;
        if (now < end && end < boundary) boundary = end;
        else if (
          now >= end &&
          end - activity.startedAt >= SETTLED_MIN_RUN_MS &&
          now < end + SETTLED_DURATION_MS &&
          end + SETTLED_DURATION_MS < boundary
        ) {
          boundary = end + SETTLED_DURATION_MS;
        }
      }
    }
    for (const task of snap.state?.tasks ?? []) {
      if (!task || task.status !== 'completed' || !task.endedAt) continue;
      const startMs = Date.parse(task.startedAt);
      const endMs = Date.parse(task.endedAt);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
      if (now < endMs && endMs < boundary) boundary = endMs;
      else if (
        now >= endMs &&
        endMs - startMs >= SETTLED_MIN_RUN_MS &&
        now < endMs + SETTLED_DURATION_MS &&
        endMs + SETTLED_DURATION_MS < boundary
      ) {
        boundary = endMs + SETTLED_DURATION_MS;
      }
    }
    return boundary;
  };

  const getResolvedVisualState = (now: number): HudVisualTelemetry | null => {
    const snap = snapshot;
    if (!snap) return null;
    if (!visualCacheDirty && visualCache && now < visualCacheValidUntil) return visualCache;
    let resolved: HudVisualTelemetry;
    try {
      resolved = resolveVisualState(snap, now);
    } catch {
      resolved = {
        phase: 'idle',
        activeCount: 0,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: false,
        hasPendingTodo: false,
      };
    }
    visualCache = resolved;
    visualCacheDirty = false;
    visualCacheValidUntil = computeVisualBoundary(snap, now);
    return resolved;
  };

  const recomputeCooldownSignature = (now: number): string => {
    const snap = snapshot;
    if (!snap) {
      cooldownSigCache = '';
      cooldownSigValidUntil = Number.POSITIVE_INFINITY;
      cooldownSigDirty = false;
      return '';
    }
    const ids: string[] = [];
    let boundary = Number.POSITIVE_INFINITY;
    const cooldowns = snap.state?.cooldowns ?? {};
    for (const id in cooldowns) {
      if (!Object.prototype.hasOwnProperty.call(cooldowns, id)) continue;
      const entry = cooldowns[id];
      const until = entry && typeof entry.until === 'string' ? Date.parse(entry.until) : NaN;
      if (Number.isFinite(until) && until > now) {
        if (!ids.includes(id)) ids.push(id);
        if (until < boundary) boundary = until;
      }
    }
    const quotas = snap.state?.quotas as Record<string, { cooldownUntil?: string }> | undefined;
    if (quotas) {
      for (const id in quotas) {
        if (!Object.prototype.hasOwnProperty.call(quotas, id)) continue;
        const quota = quotas[id];
        const raw = quota && typeof quota.cooldownUntil === 'string' ? quota.cooldownUntil : '';
        const until = raw ? Date.parse(raw) : NaN;
        if (Number.isFinite(until) && until > now) {
          if (!ids.includes(id)) ids.push(id);
          if (until < boundary) boundary = until;
        }
      }
    }
    ids.sort();
    cooldownSigCache = ids.join(',');
    cooldownSigValidUntil = boundary;
    cooldownSigDirty = false;
    return cooldownSigCache;
  };

  const getActiveCooldownSignature = (now: number): string => {
    if (!cooldownSigDirty && now < cooldownSigValidUntil) return cooldownSigCache;
    return recomputeCooldownSignature(now);
  };

  const hasActiveCooldown = (now: number): boolean => getActiveCooldownSignature(now).length > 0;

  const updateLiveMotionState = (now: number): void => {
    if (!liveMotion) return;
    const snap = snapshot;
    if (!snap) {
      liveMotion.setState({ phase: 'idle', activeCount: 0, tokensPerSec: 0, activity: 0 });
      return;
    }
    const visual = getResolvedVisualState(now);
    if (!visual) {
      liveMotion.setState({ phase: 'idle', activeCount: 0, tokensPerSec: 0, activity: 0 });
      return;
    }
    let liveSum = 0;
    for (const activity of snap.activeSubagents ?? []) {
      if (!activity) continue;
      if (activity.status !== 'running' && activity.status !== 'waiting') continue;
      if (
        typeof activity.tokensPerSec === 'number' &&
        Number.isFinite(activity.tokensPerSec) &&
        activity.tokensPerSec > 0
      ) {
        liveSum += activity.tokensPerSec;
      }
    }
    let tokensPerSec = liveSum;
    if (
      tokensPerSec <= 0 &&
      typeof snap.tokensPerSec === 'number' &&
      Number.isFinite(snap.tokensPerSec) &&
      snap.tokensPerSec > 0
    ) {
      tokensPerSec = snap.tokensPerSec;
    }
    liveMotion.setState({
      visualState: visual,
      phase: visual.phase,
      activeCount: visual.activeCount,
      anomalyLevel: visual.anomalyLevel,
      anomalyCount: visual.anomalyCount,
      routingLocked: visual.routingLocked,
      hasPendingTodo: visual.hasPendingTodo,
      tokensPerSec,
      activity: visual.activeCount > 0 ? Math.min(1, visual.activeCount) : 0,
    });
  };

  const attachLiveMotionRoots = (): void => {
    if (!liveMotion || !badge) return;
    try {
      // While the popover is closed only the badge needs animation; attaching
      // closed popover layers would rewrite their inline styles on every
      // background refresh and violate the untouched-closed-popover contract.
      const isOpen = Boolean(popover?.classList.contains('agy-ds-pop-open'));
      if (isOpen) {
        const dock = cachedDock || popover?.querySelector<HTMLElement>('.agy-hub-dock') || null;
        const keystone =
          cachedKeystone || dock?.querySelector<HTMLElement>('button.agy-hub-keystone') || null;
        liveMotion.attach({ badge, popover, dock, keystone });
      } else {
        liveMotion.attach({ badge });
        // Keep the hidden-panel roots marked as driver-owned (paused) without
        // attaching their effect layers, so closed background ticks cannot
        // rewrite inline styles inside the closed popover DOM.
        const dock = cachedDock || popover?.querySelector<HTMLElement>('.agy-hub-dock') || null;
        const keystone =
          cachedKeystone || dock?.querySelector<HTMLElement>('button.agy-hub-keystone') || null;
        if (popover && popover.getAttribute('data-live-motion') !== 'paused') {
          popover.setAttribute('data-live-motion', 'paused');
        }
        if (dock && dock.getAttribute('data-live-motion') !== 'paused') {
          dock.setAttribute('data-live-motion', 'paused');
        }
        if (keystone && keystone.getAttribute('data-live-motion') !== 'paused') {
          keystone.setAttribute('data-live-motion', 'paused');
        }
      }
    } catch {
      /* best-effort */
    }
    liveMotionAttachDirty = false;
  };

  const clearCapsuleCache = (): void => {
    capsuleCache = null;
  };

  const clearPopoverLeafCaches = (): void => {
    cachedDock = null;
    cachedKeystone = null;
    cachedKeystoneDots = null;
    cachedKeystonePill = null;
    cachedDockButtons = [];
    cachedHeaderPill = null;
    cachedOverviewHeadRate = null;
    cachedProviderName = null;
    cachedProviderHeadRate = null;
    cachedProviderHeadDot = null;
    cachedHeroValue = null;
    cachedHeroLabel = null;
    cachedMetricsCards = {};
    cachedProviderRows = [];
    cachedTaskRows = [];
  };

  const snapshotHasLiveActivity = (now: number): boolean => {
    const snap = snapshot;
    if (!snap) return false;
    for (const activity of snap.activeSubagents ?? []) {
      if (activity.status === 'running' || activity.status === 'waiting') return true;
    }
    for (const task of snap.state?.tasks ?? []) {
      if (task.status === 'running' || task.status === 'queued') return true;
    }
    const vs =
      (snap as { visualState?: Partial<HudVisualTelemetry> }).visualState ??
      (snap.state as { visualState?: Partial<HudVisualTelemetry> } | undefined)?.visualState;
    if (vs && typeof vs === 'object') {
      const activeCount = Number(vs.activeCount);
      if (Number.isFinite(activeCount) && activeCount > 0) return true;
      if (
        vs.phase === 'running' ||
        vs.phase === 'parallel' ||
        vs.phase === 'waiting' ||
        vs.phase === 'degraded' ||
        vs.phase === 'anomaly_low' ||
        vs.phase === 'anomaly_high'
      ) {
        return true;
      }
    }
    return hasActiveCooldown(now);
  };

  const snapshotHasFreshDeepseekStats = (): boolean => {
    if (!snapshot || !statsFreshFromSnapshotAt) return false;
    if (nowFn() - statsFreshFromSnapshotAt >= SNAPSHOT_STATS_FRESH_MS) return false;
    const ds = snapshot.deepseekStats as Partial<Stats> | undefined;
    return Boolean(ds && typeof ds === 'object' && ds.session && ds.today);
  };

  const buildRenderKey = (now: number): string => {
    const snap = snapshot;
    const statsKey = hashString(statsSignature(latestStats));
    const revision = snapshotRevisionOf(snap);
    if (revision !== null) {
      // v28: push-driven revision key — no per-tick full snapshot digest and no
      // timeBucket; time-dependent text is patched by the lightweight 1s tick.
      return `rev:${revision}|stats:${statsKey}`;
    }
    // Compatibility fallback for revision-less (legacy) snapshots: digest key
    // fields only, and include timeBucket only when real live/countdown UI exists
    // (completed tasks are ignored).
    const timeSensitive = snapshotHasLiveActivity(now);
    const timeBucket = timeSensitive ? Math.floor(now / 1000) : 0;
    const digest = snap ? hashUnknown(snap) : 'null';
    return `${digest}|${statsKey}|${timeBucket}`;
  };

  const capsuleLabelStructureSig = (leaves: {
    quotaText: string;
  }): string => `${leaves.quotaText ? 1 : 0}`;

  const readCapsuleCache = (
    capsule: HTMLElement,
    label: HTMLElement,
    lanes: HTMLElement,
    badgeEl: HTMLElement,
  ): CapsuleLabelCache | null => {
    const slot = label.querySelector<HTMLElement>('.agy-hub-slot');
    const nameEl = slot?.querySelector<HTMLElement>('.agy-hub-name');
    if (!slot || !nameEl) return null;
    const liveEl = label.querySelector<HTMLElement>('.agy-hub-live');
    let anomalyEl: HTMLElement | null = null;
    let liveTextNode: Text | null = null;
    if (liveEl) {
      anomalyEl = liveEl.querySelector<HTMLElement>('.agy-hub-anomaly-label');
      for (let i = 0; i < liveEl.childNodes.length; i++) {
        const node = liveEl.childNodes[i];
        if (node.nodeType === 3) {
          liveTextNode = node as Text;
          break;
        }
      }
    }
    return {
      capsule,
      label,
      lanes,
      badge: badgeEl,
      slot,
      nameEl,
      modelEl: slot.querySelector<HTMLElement>('.agy-hub-model'),
      quotaEl: slot.querySelector<HTMLElement>('.agy-hub-quota'),
      liveEl,
      anomalyEl,
      liveTextNode,
      parallelEl: label.querySelector<HTMLElement>('.agy-hub-parallel'),
      flashEl: label.querySelector<HTMLElement>('.agy-hub-flash'),
      rateEl: label.querySelector<HTMLElement>('.agy-hub-rate'),
      todayEl: label.querySelector<HTMLElement>('.agy-hub-today'),
      labelSig: '',
    };
  };

  const buildCapsuleCacheFromBadge = (): CapsuleLabelCache | null => {
    if (!badge) return null;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule');
    const label = capsule?.querySelector<HTMLElement>('.ag-cap-label');
    const lanes = capsule?.querySelector<HTMLElement>('.ag-cap-lanes');
    const badgeEl = capsule?.querySelector<HTMLElement>('.ag-cap-badge');
    if (!capsule || !label || !lanes || !badgeEl) return null;
    return readCapsuleCache(capsule, label, lanes, badgeEl);
  };

  const patchCapsuleLabelLeaves = (
    cache: CapsuleLabelCache,
    leaves: {
      providerId: string;
      providerLabel: string;
      modelText: string;
      quotaText: string;
      hasLive: boolean;
      anomalyLabel: string;
      tokensText: string;
      speedText: string;
      parallelText: string;
      flashText: string;
      rateText: string;
      todayText: string;
      hasFlash: boolean;
    },
  ): void => {
    writeLeafAttr(cache.slot, 'data-agy-hub-slot', leaves.providerId);
    writeLeafText(cache.nameEl, leaves.providerLabel);
    if (cache.quotaEl) writeLeafText(cache.quotaEl, leaves.quotaText);
    if (cache.rateEl) writeLeafText(cache.rateEl, leaves.rateText);
    if (cache.todayEl) writeLeafText(cache.todayEl, `\u00b7 Day ${leaves.todayText}`);
  };

  const renderBadge = (): void => {
    renderBadgeCalls++;
    syncBadgeDom(nowFn());
  };

  const syncBadgeDom = (now: number): void => {
    if (!badge) return;
    activeCooldownKeyLast = getActiveCooldownSignature(now);
    const mode = currentTheme;
    let visualPhase: string | undefined;
    try {
      const capsuleState = {
        stats: latestStats,
        snapshot,
        flash: flashEvent,
        now,
        theme: mode,
        visualState: getResolvedVisualState(now) ?? undefined,
      };
      if (snapshot) {
        const model = buildCapsuleModel(capsuleState);
        visualPhase = model?.phase ?? capsuleState.visualState?.phase;
        let existing = capsuleCache;
        if (existing && (!existing.capsule.isConnected || existing.capsule.parentElement !== badge)) {
          existing = null;
          capsuleCache = null;
        }
        if (model && existing) {
          const capsule = existing.capsule;
          const prevState = capsule.getAttribute('data-state');
          const prevSettled = capsule.getAttribute('data-settled-seq');
          const nextSettled = typeof model.settledSeq === 'number' ? String(model.settledSeq) : null;
          setAttrIfChanged(capsule, 'data-theme', model.theme);
          const stateChanged = prevState !== model.phase;
          const settledChanged = prevSettled !== nextSettled;
          if (stateChanged) {
            capsule.setAttribute('data-state', model.phase);
            leafWrites++;
          } else if (model.phase === 'settled' && settledChanged) {
            capsule.removeAttribute('data-state');
            void capsule.offsetWidth;
            capsule.setAttribute('data-state', model.phase);
            leafWrites += 2;
          }
          setAttrIfChanged(capsule, 'data-concurrency', String(model.concurrency));
          setAttrIfChanged(capsule, 'data-lock', model.locked ? 'true' : 'false');
          setAttrIfChanged(capsule, 'data-todo', model.todo ? 'true' : 'false');
          if (nextSettled !== null) writeLeafAttr(capsule, 'data-settled-seq', nextSettled);
          else removeLeafAttr(capsule, 'data-settled-seq');
          writeLeafClassFlag(capsule, 'agy-hub-alert-red', model.alert);
          const sig = capsuleLabelStructureSig(model.leaves);
          if (sig !== existing.labelSig) {
            existing.label.innerHTML = model.labelHtml;
            const rebuilt = readCapsuleCache(existing.capsule, existing.label, existing.lanes, existing.badge);
            if (rebuilt) {
              rebuilt.labelSig = sig;
              capsuleCache = rebuilt;
              existing = rebuilt;
            }
          } else {
            patchCapsuleLabelLeaves(existing, model.leaves);
          }
          lastCapsuleLabelHtml = model.labelHtml;
          if (existing.lanes.childElementCount !== model.laneCount) {
            while (existing.lanes.childElementCount > model.laneCount) {
              existing.lanes.lastElementChild?.remove();
              leafWrites++;
            }
            while (existing.lanes.childElementCount < model.laneCount) {
              existing.lanes.appendChild(doc.createElement('i'));
              leafWrites++;
            }
          }
          writeLeafClassExact(existing.badge, model.badgeClass);
          if (model.badgeAriaLabel) writeLeafAttr(existing.badge, 'aria-label', model.badgeAriaLabel);
          else removeLeafAttr(existing.badge, 'aria-label');
          writeLeafText(existing.badge, model.badgeText);
        } else if (model) {
          badge.innerHTML = model.html;
          lastCapsuleLabelHtml = model.labelHtml;
          const cache = buildCapsuleCacheFromBadge();
          if (cache) {
            cache.labelSig = capsuleLabelStructureSig(model.leaves);
            capsuleCache = cache;
          } else {
            capsuleCache = null;
          }
          liveMotionAttachDirty = true;
        } else {
          badge.innerHTML = latestStats ? legacyCapsuleHtml(latestStats) : '';
          lastCapsuleLabelHtml = null;
          clearCapsuleCache();
          liveMotionAttachDirty = true;
        }
      } else {
        badge.innerHTML = latestStats ? legacyCapsuleHtml(latestStats) : '';
        lastCapsuleLabelHtml = null;
        clearCapsuleCache();
        liveMotionAttachDirty = true;
      }
    } catch {
      badge.innerHTML = latestStats ? legacyCapsuleHtml(latestStats) : '';
      lastCapsuleLabelHtml = null;
      clearCapsuleCache();
      liveMotionAttachDirty = true;
    }
    const low =
      (latestStats?.balance?.isAvailable ?? false) &&
      parseFloat(latestStats?.balance?.totalBalance ?? '') < 10;
    const v32 = !!snapshot;
    writeLeafClassFlag(badge, 'agy-ds-v32', v32);
    writeLeafClassFlag(badge, 'agy-ds-low', !snapshot && !!low);
    writeLeafClassFlag(badge, 'agy-hub-flashing', isFlashActive(flashEvent, now));
    writeLeafClassFlag(badge, 'agy-hub-alert-red', false);
    if (visualPhase) writeLeafAttr(badge, 'data-visual-state', visualPhase);
    else removeLeafAttr(badge, 'data-visual-state');
    updateLiveMotionState(now);
    if (liveMotionAttachDirty && popoverRenderedOnce) attachLiveMotionRoots();
  };

  const patchMountedPanel = (
    existingPanel: HTMLElement,
    freshPanel: HTMLElement,
    freshPanelHtml: string,
    resetUnfocusedInputs: boolean,
  ): boolean => {
    if (freshPanelHtml === lastPanelHtml && !resetUnfocusedInputs) return false;
    const prevBody = existingPanel.querySelector<HTMLElement>('.agy-hub-panel-body');
    const prevScrollTop = prevBody ? prevBody.scrollTop : 0;
    const active = doc.activeElement as HTMLElement | null;
    const focusInside = active && active !== doc.body && existingPanel.contains(active) ? active : null;
    const focusKey = focusInside ? elementMatchKey(focusInside) : '';
    let savedValue: string | undefined;
    let savedSelStart: number | null = null;
    let savedSelEnd: number | null = null;
    if (focusInside && (focusInside.tagName === 'INPUT' || focusInside.tagName === 'TEXTAREA')) {
      const field = focusInside as HTMLInputElement;
      savedValue = field.value;
      try {
        savedSelStart = field.selectionStart;
        savedSelEnd = field.selectionEnd;
      } catch {
        savedSelStart = null;
        savedSelEnd = null;
      }
    }
    morphChildren(existingPanel, freshPanel, focusInside, resetUnfocusedInputs);
    if (focusInside && !focusInside.isConnected && focusKey) {
      const replacement = Array.from(existingPanel.querySelectorAll<HTMLElement>('*')).find(
        (el) => elementMatchKey(el) === focusKey,
      );
      if (replacement) {
        if (
          savedValue !== undefined &&
          (replacement.tagName === 'INPUT' || replacement.tagName === 'TEXTAREA')
        ) {
          try {
            (replacement as HTMLInputElement).value = savedValue;
          } catch {
            /* ignore */
          }
        }
        try {
          replacement.focus();
          if (
            savedSelStart !== null &&
            (replacement.tagName === 'INPUT' || replacement.tagName === 'TEXTAREA')
          ) {
            (replacement as HTMLInputElement).setSelectionRange(
              savedSelStart,
              savedSelEnd ?? savedSelStart,
            );
          }
        } catch {
          /* ignore */
        }
      }
    } else if (focusInside && focusInside.isConnected && doc.activeElement !== focusInside) {
      try {
        focusInside.focus();
      } catch {
        /* ignore */
      }
    }
    const nextBody = existingPanel.querySelector<HTMLElement>('.agy-hub-panel-body');
    if (nextBody && nextBody.scrollTop !== prevScrollTop) nextBody.scrollTop = prevScrollTop;
    lastPanelHtml = freshPanelHtml;
    return true;
  };

  const computePopoverStructureSig = (now: number): string => {
    const snap = snapshot;
    const stats = latestStats;
    const wb = snap?.state?.workbuddy;
    let sig =
      `s:${snap ? 1 : 0}|sel:${selectedProviderId}|mr:${metricRange}|se:${statsExpanded ? 1 : 0}` +
      `|an:${analyticsRange},${analyticsMetric},${analyticsLoading ? 1 : 0}` +
      `|wb:${wbModelDropdownOpen ? 1 : 0},${wbEditingModelId ?? ''},${wbLoginModalOpen ? 1 : 0},${wbLoginStatus ?? ''},${wbLoginStatusKind ?? ''}` +
      `|wbs:${activeWorkbuddySourceId()},${hashUnknown(wbLoginStatusBySource)}` +
      `|ad:${addProviderOpen ? 1 : 0},${addProviderKind},${hashUnknown(addProviderDraft)}|pm:${priorityModalOpen ? 1 : 0}`;
    if (workbuddySnapshot) sig += `|wbv:${hashUnknown(workbuddySnapshot)}`;
    if (Object.keys(workbuddySnapshots).length > 0) sig += `|wbsnaps:${hashUnknown(workbuddySnapshots)}`;
    if (stats) {
      const b = stats.balance;
      sig +=
        `|st:${stats.success ? 1 : 0},${stats.configured ? 1 : 0},${stats.orchestrator?.isDeepseek ? 1 : 0},${stats.orchestrator?.model ?? ''},${stats.orchestratorEffort ?? ''},${stats.subagentEffort ?? ''},${stats.subagentModel ?? ''}` +
        `,${b ? `${b.isAvailable ? 1 : 0},${b.currency ?? ''},${b.toppedUpBalance ?? ''},${b.grantedBalance ?? ''}` : '-'}`;
    }
    if (subagentConfig) sig += `|cfg:${hashUnknown({ models: subagentConfig.models, selected: subagentConfig.selected })}`;
    if (!snap) return sig;
    sig += `|cli:${snap.cliReady ? 1 : 0}`;
    const routing = snap.state?.routing;
    sig += `|rt:${routing?.allowAgentPickEngine ? 1 : 0},${routing?.lockedTarget ?? ''}`;
    if (snap.state?.providerSettings) sig += `|ps:${hashUnknown(snap.state.providerSettings)}`;
    if (wb) {
      sig += `|wbc:${wb.enabled ? 1 : 0},${wb.edition ?? ''},${wb.loggedIn ? 1 : 0},${wb.selectedModel ?? ''},${wb.allowAutoModelSwitch ? 1 : 0},${wb.autoSwitchScope ?? ''},${(wb.allowedAutoModels ?? []).join(',')},${wb.maxTurns ?? 0},${wb.creditFuseLimit ?? 0},${wb.quotaSource ?? ''}`;
    }
    if (snap.workbuddyActiveSource || snap.state?.workbuddyActiveSource) {
      sig += `|wbact:${snap.workbuddyActiveSource ?? ''}:${snap.state?.workbuddyActiveSource ?? ''}`;
    }
    if (snap.workbuddySources) sig += `|wbpub:${hashUnknown(snap.workbuddySources)}`;
    if (snap.state?.workbuddySources) sig += `|wbstate:${hashUnknown(snap.state.workbuddySources)}`;
    sig += '|prov:';
    for (const p of snap.providers ?? []) {
      const models = (p.models ?? []).map((m) => `${m.id}${m.is_free ? '*' : ''}`).join(',');
      sig += `${p.id}:${p.configured ? 1 : 0}:${p.driver ?? ''}:${p.category ?? ''}:${p.endpoint ?? ''}:${p.quota_driver ?? ''}:${p.thinkingKinds ?? ''}:${p.hasApiKey ? 1 : 0}:${p.workbuddySource ?? ''}:${p.resetTimezone ?? ''}:${models};`;
    }
    sig += '|q:';
    const quotas = snap.state?.quotas ?? {};
    for (const id in quotas) {
      if (!Object.prototype.hasOwnProperty.call(quotas, id)) continue;
      const q = quotas[id];
      if (!q) continue;
      sig += `${id}:${typeof q.balance === 'number' ? 1 : 0}:${typeof q.remainingToday === 'number' ? 1 : 0}:${q.currency ?? ''}:${q.source ?? ''}:${q.status ?? ''}:${q.providerId ?? ''}:${q.driver ?? ''}:${q.dailyLimit ?? ''}:${typeof q.spentTodayUsd === 'number' ? q.spentTodayUsd.toFixed(2) : '-'}:${typeof q.spentMonthUsd === 'number' ? q.spentMonthUsd.toFixed(2) : '-'}:${q.cooldownUntil ? 1 : 0};`;
      if (isWorkbuddyProviderId(id) && q.freeQuota) sig += `wf:${id}:${hashUnknown(q.freeQuota)}`;
    }
    sig += `|ui:${(snap.state?.disabledProviders ?? []).join(',')}|pin:${(snap.state?.ui?.pinnedSlots ?? []).join(',')}`;
    if (snap.state?.providerPriority) {
      sig += `|prio:${snap.state.providerPriority.enabled ? 1 : 0},${(snap.state.providerPriority.order ?? []).join(',')}`;
    }
    if (snap.state?.subagentOverrides) sig += `|ov:${hashUnknown(snap.state.subagentOverrides)}`;
    if (snap.state?.subagentDefaults) sig += `|df:${hashUnknown(snap.state.subagentDefaults)}`;
    sig += '|act:';
    for (const a of snap.activeSubagents ?? []) {
      if (!a) continue;
      const an = a.anomaly;
      sig += `${a.id}:${a.status}:${a.source ?? ''}:${a.providerId ?? ''}:${a.modelId ?? ''}:${an ? `${an.kind},${an.severity},${an.message},${an.displayUntil ?? ''},${an.flashUntil ?? ''}` : ''};`;
    }
    sig += '|tk:';
    for (const t of snap.state?.tasks ?? []) {
      if (!t) continue;
      sig += `${t.taskId}:${t.status}:${t.provider ?? ''}:${t.error ?? ''}:${t.compactionCount ?? 0}:${t.savedTokensEst ?? 0}:${(t.logs ?? []).length};`;
    }
    return sig;
  };

  const parseMetaAge = (
    raw: string,
  ): { base: string; sep: string; suffix: string; lastAgeSec: number } => {
    let suffix = '';
    let core = raw;
    if (core.endsWith(' ')) {
      suffix = ' ';
      core = core.slice(0, -1);
    }
    const match = core.match(/(^| \u00b7 )(\d+)s$/);
    if (match) {
      return {
        base: core.slice(0, core.length - match[0].length),
        sep: match[1],
        suffix,
        lastAgeSec: Number(match[2]),
      };
    }
    return { base: core, sep: '', suffix, lastAgeSec: 0 };
  };

  const formatMetaWithAge = (base: string, sep: string, ageSec: number): string => {
    if (ageSec <= 0) return base;
    return base ? `${base}${sep || ' \u00b7 '}${ageSec}s` : `${ageSec}s`;
  };

  const cachePopoverLeaves = (): void => {
    clearPopoverLeafCaches();
    if (!popover) return;
    cachedDock = popover.querySelector<HTMLElement>('.agy-hub-dock');
    cachedKeystone = popover.querySelector<HTMLElement>('button.agy-hub-keystone');
    cachedKeystoneDots = cachedKeystone?.querySelector<HTMLElement>('.hub-dots') ?? null;
    cachedKeystonePill = cachedKeystone?.querySelector<HTMLElement>('.agy-hub-err-pill') ?? null;
    if (cachedDock) {
      const hasPerSourceWb = (snapshot?.providers ?? []).some(
        (p) => p.id === WORKBUDDY_SOURCE_CN || p.id === WORKBUDDY_SOURCE_INTL,
      );
      const buttons = cachedDock.querySelectorAll<HTMLElement>(
        'button[data-agy-hub-control="select-provider"][data-agy-hub-value]',
      );
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i];
        const id = btn.dataset.agyHubValue;
        if (!id || id === 'overview') continue;
        const dotEl = btn.querySelector<HTMLElement>('.agy-hub-dock-dot');
        cachedDockButtons.push({
          id,
          btn,
          dotEl,
          status: dotEl ? dotEl.className.replace('agy-hub-dock-dot agy-hub-dock-dot--', '') : undefined,
          unifiedWorkbuddy:
            btn.getAttribute('data-agy-hub-wb-unified') === 'true' ||
            (hasPerSourceWb && isHudWorkbuddyAlias(id)),
        });
      }
    }
    const selected = selectedProviderId || 'overview';
    if (selected === 'overview') {
      const header = popover.querySelector<HTMLElement>('.agy-hub-panel-head');
      cachedHeaderPill = header?.querySelector<HTMLElement>('.agy-hub-pill') ?? null;
      cachedOverviewHeadRate = popover.querySelector<HTMLElement>(
        '.agy-hub-head-rate[data-agy-head-rate="overview"]',
      );
    } else {
      cachedProviderName = popover.querySelector<HTMLElement>('.agy-hub-provider-name');
      cachedProviderHeadRate = popover.querySelector<HTMLElement>(
        '.agy-hub-provider-head .agy-hub-head-rate',
      );
      cachedProviderHeadDot = popover.querySelector<HTMLElement>(
        '.agy-hub-provider-head .agy-hub-dot',
      );
    }
    const heroCard = popover.querySelector<HTMLElement>('.agy-hub-hero-card');
    cachedHeroLabel = heroCard?.querySelector<HTMLElement>('.agy-hub-hero-label') ?? null;
    cachedHeroValue = heroCard?.querySelector<HTMLElement>('.agy-hub-hero-value') ?? null;
    cachedMetricsCards = {};
    const grids = popover.querySelectorAll<HTMLElement>('.agy-hub-tile-grid[data-agy-provider-metrics]');
    for (let i = 0; i < grids.length; i++) {
      const grid = grids[i];
      const key = grid.getAttribute('data-agy-provider-metrics') || '';
      if (!key) continue;
      const runTile = grid.querySelector<HTMLElement>('.agy-hub-tile--run');
      cachedMetricsCards[key] = {
        runValue: runTile?.querySelector<HTMLElement>('.agy-hub-tile-value') ?? null,
        runTile,
        runSubEl: runTile?.querySelector<HTMLElement>('.agy-hub-tile-sub') ?? null,
        tokensValue:
          grid.querySelector<HTMLElement>('.agy-hub-tile--tokens .agy-hub-tile-value') ?? null,
        spentValue:
          grid.querySelector<HTMLElement>('.agy-hub-tile--spent .agy-hub-tile-value') ?? null,
      };
    }
    const rows = popover.querySelectorAll<HTMLElement>('.agy-hub-prov-row');
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const btn = row.querySelector<HTMLElement>(
        '[data-agy-hub-control="select-provider"][data-agy-hub-value]',
      );
      const id = btn?.getAttribute('data-agy-hub-value');
      if (!id) continue;
      const dotEl = row.querySelector<HTMLElement>('.agy-hub-dot');
      cachedProviderRows.push({
        id,
        row,
        nameEl: row.querySelector<HTMLElement>('.agy-hub-prov-name'),
        statusEl: row.querySelector<HTMLElement>('.agy-hub-prov-status'),
        dotEl,
        dotClass: dotEl?.getAttribute('class') ?? '',
        unifiedWorkbuddy: row.getAttribute('data-agy-hub-wb-unified') === 'true',
      });
    }
    const snap = snapshot;
    const taskRows = popover.querySelectorAll<HTMLElement>('.agy-hub-task');
    for (let i = 0; i < taskRows.length; i++) {
      const row = taskRows[i];
      const activityId = row.getAttribute('data-agy-hub-activity');
      const taskId = row.getAttribute('data-agy-hub-task');
      const kind: 'activity' | 'task' = activityId ? 'activity' : 'task';
      const id = activityId || taskId || '';
      if (!id) continue;
      let metaEl: HTMLElement | null = null;
      for (let c = 0; c < row.children.length; c++) {
        const child = row.children[c];
        if (child.classList.contains('agy-hub-provider-meta')) {
          metaEl = child as HTMLElement;
          break;
        }
      }
      if (!metaEl) continue;
      const metaHasElements = metaEl.childElementCount > 0;
      let metaTarget: HTMLElement | Text | null = metaEl;
      if (metaHasElements) {
        metaTarget = null;
        for (let c = 0; c < metaEl.childNodes.length; c++) {
          const node = metaEl.childNodes[c];
          if (node.nodeType === 3) {
            metaTarget = node as Text;
            break;
          }
        }
      }
      if (!metaTarget) continue;
      const raw =
        metaTarget.nodeType === 3
          ? (metaTarget as Text).nodeValue ?? ''
          : (metaTarget as HTMLElement).textContent ?? '';
      const parsed = parseMetaAge(raw);
      let startedAtMs = NaN;
      let active = false;
      if (kind === 'activity') {
        const activity = (snap?.activeSubagents ?? []).find((a) => a && a.id === id);
        if (activity) {
          const rawStarted: unknown = activity.startedAt;
          startedAtMs =
            typeof rawStarted === 'number' ? rawStarted : Date.parse(String(rawStarted ?? ''));
          active = activity.status === 'running' || activity.status === 'waiting';
        }
      } else {
        const task = (snap?.state?.tasks ?? []).find((t) => t && t.taskId === id);
        if (task) {
          startedAtMs = Date.parse(task.startedAt ?? '');
          active = task.status === 'running' || task.status === 'queued';
        }
      }
      cachedTaskRows.push({
        kind,
        id,
        row,
        metaTarget,
        metaHasElements,
        ageBase: parsed.base,
        ageSep: parsed.sep,
        ageSuffix: parsed.suffix,
        lastAgeSec: parsed.lastAgeSec,
        startedAtMs,
        active,
      });
    }
  };

  const toNonNegLive = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

  const formatUnitAmountLive = (value: number): string => {
    if (!Number.isFinite(value) || value <= 0) return '0';
    const rounded = Math.round(value * 100) / 100;
    if (rounded === 0) return String(Math.round(value * 10000) / 10000);
    return String(rounded);
  };

  const formatOverallSpendLabelLive = (today: any): string => {
    const usd = toNonNegLive(today?.costUsd);
    const cny = toNonNegLive(today?.costCny);
    const pts = toNonNegLive(today?.creditsSpent);
    const w5 = toNonNegLive(today?.window5hUnits);
    const parts: string[] = [];
    if (usd > 0) parts.push(`$${usd.toFixed(2)}`);
    if (cny > 0) parts.push(`\u00a5${cny.toFixed(2)}`);
    if (pts > 0) parts.push(`${formatUnitAmountLive(pts)} pts`);
    if (w5 > 0) parts.push(`${formatUnitAmountLive(w5)}\u00d75h`);
    return parts.length > 0 ? parts.join(' + ') : '$0.00';
  };

  const resolveHeaderRate = (snap: HubPublicSnapshot | null): number => {
    let live = 0;
    for (const a of snap?.activeSubagents ?? []) {
      if (!a) continue;
      if (a.status !== 'running' && a.status !== 'waiting') continue;
      if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
        live += a.tokensPerSec;
      }
    }
    if (live > 0) return live;
    const snapSpeed = snap?.tokensPerSec;
    return typeof snapSpeed === 'number' && Number.isFinite(snapSpeed) && snapSpeed > 0 ? snapSpeed : 0;
  };

  const computeProviderMetricsFor = (
    providerId: string,
  ): { runTokens: number; todayTokens: number; tokensPerSec: number; cacheText: string } => {
    const snap = snapshot;
    const ps = hudLookupProviderEntry(snap?.providerStats, providerId);
    if (ps) {
      const hasRate = typeof ps.cacheHitRate === 'number' && Number.isFinite(ps.cacheHitRate);
      return {
        runTokens: toNonNegLive(ps.runTokens),
        todayTokens: toNonNegLive(ps.todayTokens),
        tokensPerSec: toNonNegLive(ps.tokensPerSec),
        cacheText: hasRate
          ? `${Math.round(Math.min(1, Math.max(0, ps.cacheHitRate!)) * 100)}%`
          : '\u2014',
      };
    }
    if (providerId === 'deepseek') {
      const stats = latestStats;
      let tokensPerSec = toNonNegLive((stats as { tokensPerSec?: number } | null)?.tokensPerSec);
      if (tokensPerSec <= 0 && snap) {
        let live = 0;
        for (const a of snap.activeSubagents ?? []) {
          if (!a || a.providerId !== 'deepseek') continue;
          if (a.status !== 'running' && a.status !== 'waiting') continue;
          if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
            live += a.tokensPerSec;
          }
        }
        tokensPerSec = live > 0 ? live : toNonNegLive(snap.tokensPerSec);
      }
      return {
        runTokens: toNonNegLive(stats?.session?.totalTokens),
        todayTokens: toNonNegLive(stats?.today?.totalTokens),
        tokensPerSec,
        cacheText: stats
          ? cacheRate(stats.session?.cacheHitTokens ?? 0, stats.session?.cacheMissTokens ?? 0)
          : '\u2014',
      };
    }
    return { runTokens: 0, todayTokens: 0, tokensPerSec: 0, cacheText: '\u2014' };
  };

  const computeOverviewRunMetrics = (): { runTokens: number; runSub?: string } => {
    const snap = snapshot;
    let runTokens = 0;
    for (const a of snap?.activeSubagents ?? []) {
      if (!a) continue;
      if (a.status !== 'running' && a.status !== 'waiting') continue;
      runTokens += toNonNegLive(a.totalTokens);
    }
    if (runTokens <= 0 && snap?.providerStats) {
      for (const id in snap.providerStats) {
        if (!Object.prototype.hasOwnProperty.call(snap.providerStats, id)) continue;
        const ps = snap.providerStats[id];
        if (ps) runTokens += toNonNegLive(ps.runTokens);
      }
    }
    if (runTokens <= 0) runTokens = toNonNegLive(latestStats?.session?.totalTokens);
    const rate = cacheRate(
      latestStats?.session?.cacheHitTokens ?? 0,
      latestStats?.session?.cacheMissTokens ?? 0,
    );
    return { runTokens, ...(rate !== '\u2014' ? { runSub: `${rate} cache` } : {}) };
  };

  const computeOverviewRangeMetrics = (
    range: HudMetricRange,
  ): { tokens: number; spendLabel: string } => {
    const snap = snapshot;
    const summary = snap?.windowStats?.overall?.[range];
    let tokens: number | undefined;
    if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
      tokens = summary.tokens;
    }
    if (tokens === undefined && range === 'today') {
      const legacy = latestStats?.today?.totalTokens;
      if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy > 0) {
        tokens = legacy;
      } else if (snap?.providerStats) {
        tokens = 0;
        for (const id in snap.providerStats) {
          if (!Object.prototype.hasOwnProperty.call(snap.providerStats, id)) continue;
          const ps = snap.providerStats[id];
          if (ps) tokens += toNonNegLive(ps.todayTokens);
        }
      }
    }
    const spendRaw = summary?.spendLabel;
    const spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
    return { tokens: tokens ?? 0, spendLabel };
  };

  const computeHeroFor = (providerId: string): { hero: string; heroLabel: string } | null => {
    const snap = snapshot;
    if (!snap) return null;
    const provider =
      snap.providers.find((p) => p.id === providerId) ||
      snap.providers.find((p) => hudProviderIdsMatch(p.id, providerId));
    if (!provider || isWorkbuddyProviderId(provider.id)) return null;
    const quota = hudLookupProviderEntry(snap.state?.quotas, provider.id);
    let hero = '--';
    let heroLabel = 'Balance';
    const dsBalance = latestStats?.balance;
    const dsBalanceAvailable =
      provider.id === 'deepseek' &&
      dsBalance?.isAvailable === true &&
      dsBalance.totalBalance !== null &&
      dsBalance.totalBalance !== undefined;
    if (dsBalanceAvailable && dsBalance) {
      hero = `${currencySymbol(dsBalance.currency)}${dsBalance.totalBalance}`;
      heroLabel = 'Balance';
    } else if (quota) {
      if (typeof quota.balance === 'number') {
        hero =
          quota.currency === 'credits'
            ? `${quota.balance} ${quota.balance === 1 ? 'credit' : 'credits'}`
            : `${quota.currency || ''}${quota.balance}`;
        heroLabel = 'Balance';
      } else if (typeof quota.remainingToday === 'number') {
        hero = String(quota.remainingToday);
        heroLabel = 'Remaining Today';
      }
    } else if (provider.id === 'deepseek') {
      const b = latestStats?.balance;
      if (b && b.isAvailable && b.totalBalance !== null && b.totalBalance !== undefined) {
        hero = `${currencySymbol(b.currency)}${b.totalBalance}`;
        heroLabel = 'Balance';
      } else {
        const bal = snap.state?.deepseek?.balanceCny;
        if (typeof bal === 'number') {
          hero = `\u00a5${bal}`;
          heroLabel = 'Balance';
        }
      }
    }
    return { hero, heroLabel };
  };

  const statusDotClassFor = (provider: { configured?: boolean; id: string }): string => {
    if (!provider.configured) return 'agy-hub-dot--idle';
    const quota = hudLookupProviderEntry(snapshot?.state?.quotas, provider.id);
    if (quota && quota.status === 'cooldown') return 'agy-hub-dot--cooldown';
    if (quota && quota.status === 'warn') return 'agy-hub-dot--warn';
    return 'agy-hub-dot--ok';
  };

  const computeDockStatusMap = (): Record<string, DockStatus> => {
    const map: Record<string, DockStatus> = {};
    const snap = snapshot;
    if (!snap) return map;
    const activities = snap.activeSubagents ?? [];
    for (const p of snap.providers ?? []) {
      if (!p || !p.configured) continue;
      let status: DockStatus | undefined;
      for (const a of activities) {
        if (
          a &&
          hudProviderIdsMatch(a.providerId, p.id) &&
          (a.status === 'running' || a.status === 'waiting')
        ) {
          status = 'running';
          break;
        }
      }
      if (!status) {
        const quota = hudLookupProviderEntry(snap.state?.quotas, p.id);
        if (quota) {
          if (quota.status === 'cooldown') status = 'cooldown';
          else if (quota.status === 'warn') status = 'warn';
        }
      }
      map[p.id] = status || 'ok';
    }
    return map;
  };

  const computeOverviewRowStatus = (
    provider: { id: string; configured?: boolean },
    snap: HubPublicSnapshot,
    now: number,
  ): { meta: string; cooling: boolean; until: string | undefined } => {
    const quota = hudLookupProviderEntry(snap.state?.quotas, provider.id);
    const until =
      quota?.cooldownUntil ||
      hudLookupProviderEntry(snap.state?.cooldowns, provider.id)?.until;
    const cooling = isCoolingDown(until, now);
    if (cooling) {
      return { meta: `cooldown ${formatCountdown(until, now)}`.trim(), cooling, until };
    }
    let status = '';
    if (quota) {
      if (quota.balance !== undefined && typeof quota.balance === 'number') {
        status = `${quota.currency || ''}${quota.balance}`;
      } else if (typeof quota.remainingToday === 'number') {
        status = `${quota.remainingToday} left`;
      }
    }
    if (!status && provider.id === 'deepseek') {
      const bal = snap.state?.deepseek?.balanceCny;
      const balObj =
        typeof bal === 'number'
          ? {
              isAvailable: true,
              currency: 'CNY',
              totalBalance: String(bal),
              grantedBalance: null,
              toppedUpBalance: null,
              fetchedAt: null,
              refreshing: false,
            }
          : null;
      const b = balanceText(balObj);
      if (b !== '--') status = b;
    }
    if (!status) status = provider.configured ? 'ready' : 'unconfigured';
    return { meta: status, cooling, until };
  };

  const computeActivityMetaText = (activity: NonNullable<HubPublicSnapshot['activeSubagents']>[number], now: number): string => {
    const speed =
      activity.tokensPerSec !== undefined && Number.isFinite(activity.tokensPerSec)
        ? `${activity.tokensPerSec.toFixed(1)} tok/s`
        : '';
    const context =
      activity.contextUsagePct !== undefined && Number.isFinite(activity.contextUsagePct)
        ? `ctx ${Math.round(activity.contextUsagePct)}%`
        : '';
    const tokens = `in ${formatTokens(activity.inputTokens)} \u00b7 out ${formatTokens(activity.outputTokens)}`;
    const age = Math.max(0, Math.round((now - activity.startedAt) / 1000));
    return [
      activity.source,
      shortName(activity.providerId, 12),
      shortName(activity.modelId, 18),
      speed,
      context,
      tokens,
      Number.isFinite(age) && age ? `${age}s` : '',
    ]
      .filter(Boolean)
      .join(' \u00b7 ');
  };

  const computeTaskMetaText = (
    task: HubPublicSnapshot['state']['tasks'][number],
    now: number,
  ): string => {
    const tokens = task.tokens
      ? `in ${formatTokens(task.tokens.input)} \u00b7 out ${formatTokens(task.tokens.output)}`
      : '';
    const spent = task.spent ?? (task.spentCredits !== undefined ? `${task.spentCredits} cr` : '');
    const age = Math.max(0, Math.round((now - Date.parse(task.startedAt || '')) / 1000));
    return [
      task.tier,
      task.provider,
      shortName(task.model, 18),
      spent,
      tokens,
      Number.isFinite(age) && age ? `${age}s` : '',
    ]
      .filter(Boolean)
      .join(' \u00b7 ');
  };

  const patchTaskMetaLeaf = (leaf: TaskRowLeaf, meta: string): void => {
    if (!leaf.metaTarget) return;
    const next = meta + leaf.ageSuffix;
    if (leaf.metaTarget.nodeType === 3) writeLeafTextNode(leaf.metaTarget as Text, next);
    else writeLeafText(leaf.metaTarget as HTMLElement, next);
    const parsed = parseMetaAge(meta);
    leaf.ageBase = parsed.base;
    leaf.ageSep = parsed.sep;
    leaf.lastAgeSec = parsed.lastAgeSec;
  };

  const patchOpenPopoverValues = (now: number): void => {
    const snap = snapshot;
    if (!snap || !popover || !popoverRenderedOnce) return;
    const visual = getResolvedVisualState(now);
    const activities = snap.activeSubagents ?? [];
    let activeCount = 0;
    for (const a of activities) {
      if (a && (a.status === 'running' || a.status === 'waiting')) activeCount++;
    }
    const errorCount = Math.max(0, Number(snap.errorAgentCount || 0));
    const pillClass =
      errorCount > 0
        ? 'agy-hub-pill--err'
        : activeCount > 0
          ? 'agy-hub-pill--active'
          : 'agy-hub-pill--idle';
    const pillText =
      errorCount > 0
        ? `${errorCount} error${errorCount === 1 ? '' : 's'}`
        : activeCount > 0
          ? `${activeCount} active`
          : 'Idle';
    if (cachedHeaderPill) {
      writeLeafClassExact(cachedHeaderPill, `agy-hub-pill ${pillClass}`);
      writeLeafText(cachedHeaderPill, pillText);
    }
    if (cachedOverviewHeadRate) {
      writeLeafText(cachedOverviewHeadRate, formatTokenSpeed(resolveHeaderRate(snap)));
    }
    const selectedWbSource = isWorkbuddyProviderId(selectedProviderId)
      ? activeWorkbuddySourceId()
      : null;
    const selectedProvider =
      (selectedWbSource
        ? snap.providers.find((p) => hudProviderIdsMatch(p.id, selectedWbSource))
        : undefined) ||
      snap.providers.find((p) => p.id === selectedProviderId) ||
      snap.providers.find((p) => hudProviderIdsMatch(p.id, selectedProviderId)) ||
      null;
    if (selectedProvider) {
      if (cachedProviderName) {
        writeLeafText(
          cachedProviderName,
          isWorkbuddyProviderId(selectedProvider.id)
            ? 'WorkBuddy'
            : selectedProvider.label || selectedProvider.id,
        );
      }
      if (cachedProviderHeadRate) {
        writeLeafText(
          cachedProviderHeadRate,
          formatTokenSpeed(computeProviderMetricsFor(selectedProvider.id).tokensPerSec),
        );
      }
      if (cachedProviderHeadDot) {
        writeLeafClassExact(cachedProviderHeadDot, `agy-hub-dot ${statusDotClassFor(selectedProvider)}`);
      }
    }
    if (cachedHeroValue || cachedHeroLabel) {
      const hero = computeHeroFor(selectedProviderId);
      if (hero) {
        writeLeafText(cachedHeroLabel, hero.heroLabel);
        writeLeafText(cachedHeroValue, hero.hero);
      }
    }
    for (const key in cachedMetricsCards) {
      if (!Object.prototype.hasOwnProperty.call(cachedMetricsCards, key)) continue;
      const card = cachedMetricsCards[key];
      let runTokens = 0;
      let runSub: string | undefined;
      let tokens = 0;
      let spendLabel = '\u2014';
      if (key === 'overview') {
        const run = computeOverviewRunMetrics();
        runTokens = run.runTokens;
        runSub = run.runSub;
        const selected = computeOverviewRangeMetrics(metricRange);
        tokens = selected.tokens;
        spendLabel = selected.spendLabel;
      } else {
        const metrics = computeProviderMetricsFor(key);
        runTokens = metrics.runTokens;
        if (metrics.cacheText && metrics.cacheText !== '\u2014') runSub = `${metrics.cacheText} cache`;
        const summary = hudLookupProviderEntry(snap.windowStats?.byProvider, key)?.[metricRange];
        let rangeTokens: number | undefined;
        if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
          rangeTokens = summary.tokens;
        } else if (metricRange === 'today') {
          rangeTokens = metrics.todayTokens;
        }
        tokens = rangeTokens ?? 0;
        const spendRaw = summary?.spendLabel;
        spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
      }
      writeLeafText(card.runValue, formatTokens(runTokens));
      writeLeafText(card.tokensValue, formatTokens(tokens));
      writeLeafText(card.spentValue, spendLabel || '\u2014');
      if (runSub) {
        if (!card.runSubEl && card.runTile) {
          const span = doc.createElement('span');
          span.className = 'agy-hub-tile-sub';
          card.runTile.appendChild(span);
          card.runSubEl = span;
          leafWrites++;
        }
        writeLeafText(card.runSubEl, runSub);
      } else if (card.runSubEl) {
        card.runSubEl.remove();
        card.runSubEl = null;
        leafWrites++;
      }
    }
    for (const leaf of cachedProviderRows) {
      if (leaf.unifiedWorkbuddy) {
        const activeWbSource = activeWorkbuddySourceId();
        const provider =
          (snap.providers ?? []).find((p) => hudProviderIdsMatch(p.id, activeWbSource)) ??
          (snap.providers ?? []).find((p) => isWorkbuddyProviderId(p.id));
        if (!provider) continue;
        if (leaf.nameEl) writeLeafText(leaf.nameEl, 'WorkBuddy');
        const status = computeOverviewRowStatus(provider, snap, now);
        const active = hudWorkbuddyGroupMatch(provider.id, selectedProviderId);
        const rowClass =
          `agy-hub-prov-row` +
          (active ? ' agy-hub-prov-row--active' : '') +
          (status.cooling ? ' agy-hub-cooldown' : '');
        writeLeafClassExact(leaf.row, rowClass);
        if (leaf.statusEl) writeLeafText(leaf.statusEl, status.meta);
        if (leaf.dotEl) {
          const dotClass = !provider.configured
            ? 'agy-hub-dot--idle'
            : status.cooling
              ? 'agy-hub-dot--cooldown'
              : 'agy-hub-dot--ok';
          const nextDot = `agy-hub-dot ${dotClass}`;
          if (leaf.dotClass !== nextDot) {
            writeLeafClassExact(leaf.dotEl, nextDot);
            leaf.dotClass = nextDot;
          }
        }
        continue;
      }
      const provider =
        (snap.providers ?? []).find((p) => p.id === leaf.id) ||
        (snap.providers ?? []).find((p) => hudProviderIdsMatch(p.id, leaf.id));
      if (!provider) continue;
      if (leaf.nameEl) writeLeafText(leaf.nameEl, provider.label || provider.id);
      const status = computeOverviewRowStatus(provider, snap, now);
      const active =
        provider.id === selectedProviderId || hudProviderIdsMatch(provider.id, selectedProviderId);
      const rowClass =
        `agy-hub-prov-row` +
        (active ? ' agy-hub-prov-row--active' : '') +
        (status.cooling ? ' agy-hub-cooldown' : '');
      writeLeafClassExact(leaf.row, rowClass);
      if (leaf.statusEl) writeLeafText(leaf.statusEl, status.meta);
      if (leaf.dotEl) {
        const dotClass = !provider.configured
          ? 'agy-hub-dot--idle'
          : status.cooling
            ? 'agy-hub-dot--cooldown'
            : 'agy-hub-dot--ok';
        const nextDot = `agy-hub-dot ${dotClass}`;
        if (leaf.dotClass !== nextDot) {
          writeLeafClassExact(leaf.dotEl, nextDot);
          leaf.dotClass = nextDot;
        }
      }
    }
    if (cachedKeystone) {
      const dockStatus = computeDockStatusMap();
      const keystone = resolveKeystoneVisual({
        visualState: visual ?? undefined,
        errorAgentCount: snap.errorAgentCount,
        providerStatus: dockStatus,
      });
      const pinned = snap.state?.ui?.pinnedSlots ?? [];
      const overviewActive = selectedProviderId === 'overview';
      const viewingNonPreset =
        selectedProviderId !== 'overview' &&
        !pinned.includes(selectedProviderId) &&
        !pinned.some((id) => hudWorkbuddyGroupMatch(id, selectedProviderId));
      const overviewClasses =
        'agy-hub-dock-btn agy-hub-rail-overview agy-hub-keystone' +
        (overviewActive ? ' agy-hub-dock-btn--active' : '') +
        (viewingNonPreset ? ' agy-hub-dock-parent' : '');
      writeLeafClassExact(cachedKeystone, overviewClasses);
      writeLeafAttr(cachedKeystone, 'data-running', keystone.running ? 'true' : 'false');
      writeLeafAttr(cachedKeystone, 'data-locked', keystone.locked ? 'true' : 'false');
      writeLeafAttr(cachedKeystone, 'data-concurrency', String(keystone.activeCount));
      if (keystone.anomaly) writeLeafAttr(cachedKeystone, 'data-anomaly', keystone.anomaly);
      else removeLeafAttr(cachedKeystone, 'data-anomaly');
      if (keystone.phase) writeLeafAttr(cachedKeystone, 'data-phase', keystone.phase);
      else removeLeafAttr(cachedKeystone, 'data-phase');
      if (keystone.running) {
        const count = Math.min(
          4,
          Math.max(1, keystone.activeCount || (keystone.phase === 'parallel' ? 2 : 1)),
        );
        if (!cachedKeystoneDots) {
          const dots = doc.createElement('span');
          dots.className = 'hub-dots';
          dots.setAttribute('data-count', String(count));
          dots.setAttribute('aria-hidden', 'true');
          for (let i = 0; i < count; i++) {
            const dot = doc.createElement('i');
            dot.className = 'hub-dot';
            dots.appendChild(dot);
          }
          const shape =
            cachedKeystone.querySelector<HTMLElement>('.agy-hub-keystone-shape') || cachedKeystone;
          shape.appendChild(dots);
          cachedKeystoneDots = dots;
          leafWrites++;
        } else {
          writeLeafAttr(cachedKeystoneDots, 'data-count', String(count));
          while (cachedKeystoneDots.childElementCount < count) {
            const dot = doc.createElement('i');
            dot.className = 'hub-dot';
            cachedKeystoneDots.appendChild(dot);
            leafWrites++;
          }
          while (cachedKeystoneDots.childElementCount > count) {
            cachedKeystoneDots.lastElementChild?.remove();
            leafWrites++;
          }
        }
      } else if (cachedKeystoneDots) {
        cachedKeystoneDots.remove();
        cachedKeystoneDots = null;
        leafWrites++;
      }
      if (errorCount > 0) {
        if (!cachedKeystonePill) {
          const pill = doc.createElement('span');
          pill.className = 'agy-hub-err-pill';
          cachedKeystone.appendChild(pill);
          cachedKeystonePill = pill;
          leafWrites++;
        }
        writeLeafAttr(
          cachedKeystonePill,
          'aria-label',
          `${errorCount} ${errorCount === 1 ? 'error' : 'errors'}`,
        );
        writeLeafText(cachedKeystonePill, errorCount > 99 ? '99+' : String(errorCount));
      } else if (cachedKeystonePill) {
        cachedKeystonePill.remove();
        cachedKeystonePill = null;
        leafWrites++;
      }
      const disabledIds = snap.state?.disabledProviders ?? [];
      for (const leaf of cachedDockButtons) {
        const isUnifiedWorkbuddyLeaf =
          leaf.unifiedWorkbuddy === true ||
          ((snap.providers ?? []).some(
            (p) => p.id === WORKBUDDY_SOURCE_CN || p.id === WORKBUDDY_SOURCE_INTL,
          ) &&
            isHudWorkbuddyAlias(leaf.id));
        const provider = isUnifiedWorkbuddyLeaf
          ? ((snap.providers ?? []).find((p) => hudProviderIdsMatch(p.id, leaf.id)) ??
            (snap.providers ?? []).find((p) => isWorkbuddyProviderId(p.id)))
          : (snap.providers ?? []).find((p) => p.id === leaf.id) ||
            (snap.providers ?? []).find((p) => hudProviderIdsMatch(p.id, leaf.id));
        if (!provider) continue;
        const disabled =
          disabledIds.includes(provider.id) ||
          disabledIds.some((id) => hudProviderIdsMatch(id, provider.id));
        const label = isUnifiedWorkbuddyLeaf ? 'WorkBuddy' : provider.label || provider.id;
        const title = disabled ? `${label} (Disabled)` : label;
        writeLeafAttr(leaf.btn, 'title', title);
        writeLeafAttr(leaf.btn, 'aria-label', title);
        const isActive = isUnifiedWorkbuddyLeaf
          ? hudWorkbuddyGroupMatch(provider.id, selectedProviderId)
          : provider.id === selectedProviderId || hudProviderIdsMatch(provider.id, selectedProviderId);
        const btnClass =
          'agy-hub-dock-btn' +
          (isActive ? ' agy-hub-dock-btn--active' : '') +
          (disabled ? ' agy-hub-dock-btn--disabled' : '');
        writeLeafClassExact(leaf.btn, btnClass);
        const status = hudLookupProviderEntry(dockStatus, provider.id);
        if (status) {
          if (!leaf.dotEl) {
            const dot = doc.createElement('span');
            dot.className = `agy-hub-dock-dot agy-hub-dock-dot--${status}`;
            dot.setAttribute('aria-hidden', 'true');
            const wbAlert = leaf.btn.querySelector<HTMLElement>('.agy-hub-wb-alert-dot');
            if (wbAlert) leaf.btn.insertBefore(dot, wbAlert);
            else leaf.btn.appendChild(dot);
            leaf.dotEl = dot;
            leaf.status = status;
            leafWrites++;
          } else if (leaf.status !== status) {
            writeLeafClassExact(leaf.dotEl, `agy-hub-dock-dot agy-hub-dock-dot--${status}`);
            leaf.status = status;
          }
        } else if (leaf.dotEl) {
          leaf.dotEl.remove();
          leaf.dotEl = null;
          leaf.status = undefined;
          leafWrites++;
        }
      }
    }
    for (const leaf of cachedTaskRows) {
      if (leaf.kind === 'activity') {
        const activity = activities.find((a) => a && a.id === leaf.id);
        if (!activity) continue;
        const meta = computeActivityMetaText(activity, now);
        patchTaskMetaLeaf(leaf, meta);
        const rawStarted: unknown = activity.startedAt;
        leaf.startedAtMs =
          typeof rawStarted === 'number' ? rawStarted : Date.parse(String(rawStarted ?? ''));
        leaf.active = activity.status === 'running' || activity.status === 'waiting';
      } else {
        const task = (snap.state?.tasks ?? []).find((t) => t && t.taskId === leaf.id);
        if (!task) continue;
        patchTaskMetaLeaf(leaf, computeTaskMetaText(task, now));
        leaf.startedAtMs = Date.parse(task.startedAt ?? '');
        leaf.active = task.status === 'running' || task.status === 'queued';
      }
    }
  };

  const renderPopover = (options: { force?: boolean; background?: boolean } = {}): void => {
    renderPopoverCalls++;
    if (!popover) return;
    const isOpen = popover.classList.contains('agy-ds-pop-open');
    const now = nowFn();
    if (popoverRenderedOnce && !isOpen && closedPopoverRenderBudget <= 0) {
      popoverDirty = true;
      // Background pushes/ticks must leave the closed popover DOM untouched.
      if (options.background === true) return;
      if (mountedShell && mountedShell.isConnected && snapshot) {
        patchOpenPopoverValues(now);
        if (liveMotionAttachDirty) attachLiveMotionRoots();
      }
      return;
    }
    const visualState = getResolvedVisualState(now) ?? undefined;
    const sig = computePopoverStructureSig(now);
    if (popoverRenderedOnce && mountedShell && mountedShell.isConnected && sig === lastPopoverStructureSig) {
      patchOpenPopoverValues(now);
      if (liveMotionAttachDirty) attachLiveMotionRoots();
      popoverDirty = false;
      return;
    }
    const prevBody = popover.querySelector<HTMLElement>('.agy-hub-panel-body');
    const prevScrollTop = prevBody ? prevBody.scrollTop : 0;
    const cardDeps = {
      stats: latestStats,
      snapshot,
      subagentConfig,
      now,
      selectedProviderId,
      analyticsSeries,
      analyticsRange,
      analyticsMetric,
      analyticsLoading,
      statsExpanded,
      metricRange,
      iconUrls: iconHydrator.urls,
      taskDrawerHtml: snapshot
        ? renderTaskDrawer(
            snapshot,
            now,
            isWorkbuddyProviderId(selectedProviderId) ? activeWorkbuddySourceId() : selectedProviderId,
          )
        : '',
      workbuddySnapshot,
      workbuddySnapshots,
      activeWorkbuddySourceId: activeWorkbuddySourceId(),
      wbLoginStatusBySource,
      wbModelDropdownOpen,
      wbEditingModelId,
      wbLoginModalOpen,
      wbLoginStatus,
      wbLoginStatusKind,
      visualState,
      addProviderOpen,
      addProviderKind,
      addProviderDraft,
      priorityModalOpen,
    };
    let freshDockHtml = '';
    let freshPanelHtml = '';
    let shellHtml = '';
    popoverHtmlBuilds++;
    try {
      freshDockHtml = snapshot ? renderSourceRail(cardDeps) : '';
      freshPanelHtml = renderHubPanel(cardDeps);
      shellHtml =
        `<div class="agy-hub-shell">` +
        freshDockHtml +
        `<section class="agy-hub-panel">${freshPanelHtml}</section>` +
        `</div>`;
    } catch {
      popover.innerHTML = '';
      lastPanelHtml = null;
      lastDockHtml = null;
      clearPopoverLeafCaches();
      mountedShell = null;
      lastPopoverStructureSig = '';
      popoverDirty = false;
      popoverRenderedOnce = snapshot !== null;
      return;
    }

    const existingShell = mountedShell && mountedShell.isConnected ? mountedShell : popover.querySelector<HTMLElement>('.agy-hub-shell');
    const existingDock = existingShell?.querySelector<HTMLElement>('.agy-hub-dock');
    const existingKeystone = existingDock?.querySelector<HTMLElement>('button.agy-hub-keystone');
    const existingPanel = existingShell?.querySelector<HTMLElement>('section.agy-hub-panel');
    let patchedIncremental = false;
    let domChanged = false;
    const activeEl = doc.activeElement as HTMLElement | null;
    if (existingShell && existingPanel) {
      const tmp = doc.createElement('div');
      try {
        tmp.innerHTML = shellHtml;
      } catch {
        tmp.innerHTML = '';
      }
      const freshPanel = tmp.querySelector<HTMLElement>('section.agy-hub-panel');
      const freshDock = tmp.querySelector<HTMLElement>('.agy-hub-dock');
      const freshKeystone = freshDock?.querySelector<HTMLElement>('button.agy-hub-keystone');
      const canPatchDock =
        !snapshot || Boolean(existingDock && existingKeystone && freshDock && freshKeystone);
      if (freshPanel && canPatchDock) {
        if (snapshot) {
          if (lastDockHtml !== freshDockHtml) {
            patchMountedDock(
              existingDock!,
              existingKeystone!,
              freshDock!,
              freshKeystone!,
              activeEl,
            );
            lastDockHtml = freshDockHtml;
            domChanged = true;
          }
        } else if (existingDock) {
          existingDock.remove();
          lastDockHtml = '';
          domChanged = true;
        } else if (lastDockHtml !== '') {
          lastDockHtml = '';
        }
        if (patchMountedPanel(existingPanel, freshPanel, freshPanelHtml, options.background !== true)) {
          domChanged = true;
        }
        patchedIncremental = true;
      }
    }
    if (!patchedIncremental) {
      popover.innerHTML = shellHtml;
      lastPanelHtml = freshPanelHtml;
      lastDockHtml = freshDockHtml;
      domChanged = true;
    }
    const nextBody = popover.querySelector<HTMLElement>('.agy-hub-panel-body');
    if (nextBody && nextBody.scrollTop !== prevScrollTop) nextBody.scrollTop = prevScrollTop;
    if (domChanged) void iconHydrator.hydrate(popover);
    mountedShell = popover.querySelector<HTMLElement>('.agy-hub-shell');
    cachePopoverLeaves();
    lastPopoverStructureSig = sig;
    if (domChanged || liveMotionAttachDirty) {
      liveMotionAttachDirty = true;
      attachLiveMotionRoots();
    }
    popoverDirty = false;
    popoverRenderedOnce = snapshot !== null;
  };

  const renderAnalyticsWindow = (): void => {
    if (!analyticsPopover) return;
    const isGlobal = selectedProviderId === 'overview';
    const provider = snapshot?.providers.find((p) => p.id === selectedProviderId) || null;
    try {
      analyticsPopover.innerHTML = renderAnalyticsPopover({
        providerId: selectedProviderId,
        providerLabel: isGlobal ? 'Overview' : provider?.label || selectedProviderId,
        iconUrls: iconHydrator.urls,
        endpoint: provider?.endpoint,
        series: analyticsSeries,
        range: analyticsRange,
        metric: analyticsMetric,
        loading: analyticsLoading,
      });
    } catch {
      analyticsPopover.innerHTML = '';
    }
    if (popover) {
      const popoverZ = parseInt(popover.style.zIndex || '', 10) || 0;
      const badgeZ = badge ? parseInt(badge.style.zIndex || '', 10) || 0 : 0;
      analyticsPopover.style.zIndex = String(Math.max(HUD_ANALYTICS_Z_INDEX, popoverZ + 1, badgeZ + 1));
    } else {
      analyticsPopover.style.zIndex = String(HUD_ANALYTICS_Z_INDEX);
    }
    void iconHydrator.hydrate(analyticsPopover);
    bindChartHover(analyticsPopover);
    positionAnalyticsPopover(analyticsPopover, popover, win.innerWidth, win.innerHeight);
    const open = statsExpanded;
    analyticsPopover.classList.toggle('agy-ds-pop-open', open);
  };

  const render = (stats: Stats | null, background = false): void => {
    if (stopped || !stats || stats.success !== true) return;
    const show = stats.configured || !!stats.lastRequest || !!stats.balance || !!snapshot;
    if (!show) {
      removeBadge();
      return;
    }
    ensureBadge();
    const now = nowFn();
    if (!firstSeen) firstSeen = now;
    latestStats = stats;
    const renderKey = buildRenderKey(now);
    if (background && badge && renderKey === lastRenderKey) return;
    renderBadge();
    renderPopover({ background });
    positionBadge();
    lastRenderKey = renderKey;
  };

  /* --------------------------- live delta IPC --------------------------- */

  const getPreloadDeltaBridge = (): PreloadDeltaBridge | null => {
    const w = win as unknown as { __agyHubPreload?: PreloadDeltaBridge };
    return w.__agyHubPreload && typeof w.__agyHubPreload === 'object' ? w.__agyHubPreload : null;
  };

  const unsubscribeLiveDelta = (): void => {
    const unsub = deltaUnsubscribe;
    deltaUnsubscribe = null;
    deltaSubscribed = false;
    if (unsub) {
      try {
        unsub();
      } catch {
        /* ignore unsubscribe errors */
      }
    }
  };

  const applyLiveDelta = (raw: LiveDeltaPayload): void => {
    if (stopped || !raw || typeof raw !== 'object') return;
    const snap = snapshot;
    if (!snap) return;
    const revision =
      typeof raw.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : null;
    if (revision === null || revision <= lastLiveDeltaRevision) return;
    const snapRev = snapshotRevisionOf(snap);
    if (
      snapRev !== null &&
      typeof raw.snapshotRevision === 'number' &&
      Number.isFinite(raw.snapshotRevision) &&
      raw.snapshotRevision < snapRev
    ) {
      return;
    }
    const now = nowFn();
    const nextSnap: any = { ...snap };
    const nextState: any = snap.state ? { ...snap.state } : null;

    const hasVisualFields =
      raw.visualState !== undefined ||
      raw.phase !== undefined ||
      raw.activeCount !== undefined ||
      raw.anomalyLevel !== undefined ||
      raw.anomalyCount !== undefined ||
      raw.routingLocked !== undefined ||
      raw.hasPendingTodo !== undefined ||
      raw.degradedReason !== undefined ||
      raw.waitingSinceMs !== undefined ||
      raw.settledSeq !== undefined;
    if (hasVisualFields) {
      const fallback = getResolvedVisualState(now) ?? {
        phase: 'idle',
        activeCount: 0,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: false,
        hasPendingTodo: false,
      };
      let base: any;
      if (
        raw.visualState &&
        typeof raw.visualState === 'object' &&
        isCapsuleVisualPhase((raw.visualState as { phase?: unknown }).phase)
      ) {
        const rv = raw.visualState;
        base = {
          phase: rv.phase,
          activeCount: Number.isFinite(Number(rv.activeCount)) ? Math.max(0, Math.floor(Number(rv.activeCount))) : 0,
          anomalyLevel: Math.min(6, Math.max(0, Number.isFinite(Number(rv.anomalyLevel)) ? Math.floor(Number(rv.anomalyLevel)) : 0)),
          anomalyCount: Math.max(0, Number.isFinite(Number(rv.anomalyCount)) ? Math.floor(Number(rv.anomalyCount)) : 0),
          routingLocked: Boolean(rv.routingLocked),
          hasPendingTodo: Boolean(rv.hasPendingTodo),
        };
        if (rv.degradedReason !== undefined) base.degradedReason = rv.degradedReason;
        if (rv.waitingSinceMs !== undefined) base.waitingSinceMs = rv.waitingSinceMs;
        if (rv.settledSeq !== undefined) base.settledSeq = rv.settledSeq;
      } else {
        base = { ...fallback };
      }
      if (raw.phase !== undefined) base.phase = raw.phase;
      if (raw.activeCount !== undefined) base.activeCount = Math.max(0, Math.floor(Number(raw.activeCount) || 0));
      if (raw.anomalyLevel !== undefined) base.anomalyLevel = raw.anomalyLevel;
      if (raw.anomalyCount !== undefined) base.anomalyCount = Math.max(0, Number(raw.anomalyCount) || 0);
      if (raw.routingLocked !== undefined) base.routingLocked = Boolean(raw.routingLocked);
      if (raw.hasPendingTodo !== undefined) base.hasPendingTodo = Boolean(raw.hasPendingTodo);
      if (raw.degradedReason !== undefined) {
        if (raw.degradedReason === null) delete base.degradedReason;
        else base.degradedReason = raw.degradedReason;
      }
      if (raw.waitingSinceMs !== undefined) {
        if (raw.waitingSinceMs === null) delete base.waitingSinceMs;
        else base.waitingSinceMs = raw.waitingSinceMs;
      }
      if (raw.settledSeq !== undefined) {
        if (raw.settledSeq > 0) base.settledSeq = raw.settledSeq;
        else delete base.settledSeq;
      }
      const mergedVisual = base as HudVisualTelemetry;
      nextSnap.visualState = mergedVisual;
      if (nextState && (nextState as { visualState?: unknown }).visualState !== undefined) {
        nextState.visualState = mergedVisual;
      }
    }

    if (raw.tokensPerSec !== undefined) nextSnap.tokensPerSec = raw.tokensPerSec;
    if (raw.errorAgentCount !== undefined) nextSnap.errorAgentCount = raw.errorAgentCount;
    if (raw.lastSessionTopBurn !== undefined) {
      if (raw.lastSessionTopBurn === null) delete nextSnap.lastSessionTopBurn;
      else nextSnap.lastSessionTopBurn = { ...raw.lastSessionTopBurn };
    }

    if (raw.providerStats || raw.removedProviders) {
      const nextStats: Record<string, any> = { ...(snap.providerStats ?? {}) };
      if (raw.providerStats) {
        for (const id in raw.providerStats) {
          if (!Object.prototype.hasOwnProperty.call(raw.providerStats, id)) continue;
          const ps = raw.providerStats[id];
          if (ps) nextStats[id] = { ...ps };
        }
      }
      if (raw.removedProviders) {
        for (const id of raw.removedProviders) delete nextStats[id];
      }
      nextSnap.providerStats = nextStats;
    }

    if (raw.activeSubagents !== undefined) {
      nextSnap.activeSubagents = raw.activeSubagents;
    }

    if (raw.tasks !== undefined && nextState) {
      const existingTasks: any[] = snap.state?.tasks ?? [];
      const nextTasks: any[] = [];
      for (const summary of raw.tasks) {
        if (!summary || !summary.taskId) continue;
        let prevTask: any = null;
        for (let i = 0; i < existingTasks.length; i++) {
          const candidate = existingTasks[i];
          if (candidate && candidate.taskId === summary.taskId) {
            prevTask = candidate;
            break;
          }
        }
        const task: any = prevTask
          ? { ...prevTask }
          : {
              taskId: summary.taskId,
              tool: 'offload_fast_task',
              status: summary.status,
              startedAt: summary.startedAt ?? '',
              updatedAt: summary.updatedAt ?? summary.startedAt ?? '',
              logs: [],
            };
        task.taskId = summary.taskId;
        if (summary.status !== undefined) task.status = summary.status;
        if (summary.tool !== undefined) task.tool = summary.tool;
        if (summary.startedAt !== undefined) task.startedAt = summary.startedAt;
        if (summary.updatedAt !== undefined) task.updatedAt = summary.updatedAt;
        if (summary.provider !== undefined) task.provider = summary.provider;
        else delete task.provider;
        if (summary.model !== undefined) task.model = summary.model;
        else delete task.model;
        if (summary.spent !== undefined) task.spent = summary.spent;
        else delete task.spent;
        if (summary.spentCredits !== undefined) task.spentCredits = summary.spentCredits;
        else delete task.spentCredits;
        if (summary.endedAt !== undefined) task.endedAt = summary.endedAt;
        else delete task.endedAt;
        if (summary.error !== undefined) task.error = summary.error;
        else delete task.error;
        if (summary.totalTokens !== undefined) {
          const total = Math.max(0, Number(summary.totalTokens) || 0);
          const prevTokens = task.tokens && typeof task.tokens === 'object' ? task.tokens : null;
          if (prevTokens) {
            const input = Math.max(0, Number(prevTokens.input) || 0);
            const cached = Math.max(0, Number(prevTokens.cached) || 0);
            const reasoning = Math.max(0, Number(prevTokens.reasoning) || 0);
            const others = input + cached + reasoning;
            const output = total >= others ? total - others : 0;
            task.tokens = { ...prevTokens, input, output };
          } else {
            task.tokens = { input: 0, output: total };
          }
        } else {
          delete task.tokens;
        }
        nextTasks.push(task);
      }
      nextState.tasks = nextTasks;
    }

    if (raw.cooldowns !== undefined && nextState) {
      const nextCooldowns: Record<string, any> = {};
      if (raw.cooldowns) {
        for (const id in raw.cooldowns) {
          if (!Object.prototype.hasOwnProperty.call(raw.cooldowns, id)) continue;
          const entry = raw.cooldowns[id];
          if (entry) nextCooldowns[id] = { ...entry };
        }
      }
      nextState.cooldowns = nextCooldowns;
    }

    const tc = raw.tokenCounters;
    if (tc) {
      const dsStats: any =
        snap.deepseekStats && typeof snap.deepseekStats === 'object'
          ? { ...(snap.deepseekStats as any) }
          : null;
      let dsStatsChanged = false;
      const statsCopy: any = latestStats ? { ...(latestStats as any) } : null;
      let statsChanged = false;
      let windowStats: any = snap.windowStats ? { ...(snap.windowStats as any) } : null;
      let wsChanged = false;

      if (tc.balanceCny !== undefined) {
        if (nextState) {
          nextState.deepseek = {
            ...(nextState.deepseek ?? { selectedModel: '', thinkingLevel: 'off', balanceCny: null }),
            balanceCny: tc.balanceCny,
          };
        }
        if (typeof tc.balanceCny === 'number') {
          const nextTotal = String(tc.balanceCny);
          if (dsStats) {
            const prevBal = dsStats.balance && typeof dsStats.balance === 'object' ? dsStats.balance : {};
            dsStats.balance = { ...prevBal, totalBalance: nextTotal };
            dsStatsChanged = true;
          }
          if (statsCopy) {
            const prevBal =
              statsCopy.balance && typeof statsCopy.balance === 'object'
                ? statsCopy.balance
                : { isAvailable: true, currency: 'CNY' };
            statsCopy.balance = { ...prevBal, totalBalance: nextTotal };
            statsChanged = true;
          }
        } else if (tc.balanceCny === null) {
          if (dsStats && dsStats.balance && typeof dsStats.balance === 'object') {
            dsStats.balance = { ...dsStats.balance, isAvailable: false };
            delete dsStats.balance.totalBalance;
            delete dsStats.balance.total_balance;
            delete dsStats.balance.balance;
            dsStatsChanged = true;
          }
          if (statsCopy && statsCopy.balance && typeof statsCopy.balance === 'object') {
            statsCopy.balance = { ...statsCopy.balance, isAvailable: false };
            delete statsCopy.balance.totalBalance;
            delete statsCopy.balance.total_balance;
            delete statsCopy.balance.balance;
            statsChanged = true;
          }
        }
      }
      if (tc.workbuddyCredits !== undefined && nextState) {
        nextState.workbuddy = {
          ...(nextState.workbuddy ?? {}),
          officialCredits: tc.workbuddyCredits,
        } as any;
        if (nextState.workbuddySources && nextState.workbuddySources[WORKBUDDY_SOURCE_CN]) {
          nextState.workbuddySources = {
            ...nextState.workbuddySources,
            [WORKBUDDY_SOURCE_CN]: {
              ...nextState.workbuddySources[WORKBUDDY_SOURCE_CN],
              officialCredits: tc.workbuddyCredits,
            },
          };
        }
      }
      const costFieldsChanged =
        tc.costCnyToday !== undefined ||
        tc.costUsdToday !== undefined ||
        tc.creditsSpentToday !== undefined ||
        tc.window5hUnitsToday !== undefined;
      const todayCostChanged = tc.todayTokens !== undefined || costFieldsChanged;
      if (todayCostChanged) {
        if (windowStats) {
          const overall = windowStats.overall ? { ...windowStats.overall } : {};
          const today = overall.today
            ? { ...overall.today }
            : { tokens: 0, spendLabel: '\u2014' };
          if (tc.todayTokens !== undefined) today.tokens = tc.todayTokens;
          if (tc.costCnyToday !== undefined) today.costCny = tc.costCnyToday;
          if (tc.costUsdToday !== undefined) today.costUsd = tc.costUsdToday;
          if (tc.creditsSpentToday !== undefined) today.creditsSpent = tc.creditsSpentToday;
          if (tc.window5hUnitsToday !== undefined) today.window5hUnits = tc.window5hUnitsToday;
          if (costFieldsChanged) today.spendLabel = formatOverallSpendLabelLive(today);
          overall.today = today;
          windowStats.overall = overall;
          wsChanged = true;
        }
        if (tc.todayTokens !== undefined && statsCopy) {
          const prevToday = statsCopy.today && typeof statsCopy.today === 'object' ? statsCopy.today : {};
          statsCopy.today = { ...prevToday, totalTokens: tc.todayTokens };
          statsChanged = true;
        }
      }
      if (tc.sessionTokens !== undefined) {
        if (dsStats) {
          dsStats.session = { ...(dsStats.session ?? {}), totalTokens: tc.sessionTokens };
          dsStatsChanged = true;
        }
        if (statsCopy) {
          statsCopy.session = { ...(statsCopy.session ?? {}), totalTokens: tc.sessionTokens };
          statsChanged = true;
        }
      }
      if (tc.deepseekTodayTokens !== undefined) {
        if (dsStats) {
          dsStats.today = { ...(dsStats.today ?? {}), totalTokens: tc.deepseekTodayTokens };
          dsStatsChanged = true;
        }
        if (statsCopy) {
          statsCopy.today = { ...(statsCopy.today ?? {}), totalTokens: tc.deepseekTodayTokens };
          statsChanged = true;
        }
      }
      if (dsStats && dsStatsChanged) nextSnap.deepseekStats = dsStats;
      if (windowStats && wsChanged) nextSnap.windowStats = windowStats;
      if (statsCopy && statsChanged) latestStats = statsCopy;
    }

    if (nextState) nextSnap.state = nextState;
    snapshot = nextSnap;
    lastHubStateAt = now;
    lastLiveDeltaRevision = revision;
    liveDeltaApplied++;
    invalidateSnapshotDerivedCaches();
    lastRenderKey = '';
    if (statsFreshFromSnapshotAt > 0) statsFreshFromSnapshotAt = now;

    if (!badge) {
      const show =
        Boolean(snapshot) ||
        Boolean(latestStats && (latestStats.configured || latestStats.lastRequest || latestStats.balance));
      if (show) ensureBadge();
    }
    if (badge) {
      syncBadgeDom(now);
      if (popover && popover.classList.contains('agy-ds-pop-open') && popoverRenderedOnce) {
        const sig = computePopoverStructureSig(now);
        if (sig !== lastPopoverStructureSig) {
          renderPopover({ force: true });
        } else {
          patchOpenPopoverValues(now);
          if (liveMotionAttachDirty) attachLiveMotionRoots();
        }
      } else {
        popoverDirty = true;
      }
    }
  };

  const subscribeLiveDelta = (): void => {
    if (deltaSubscribed || stopped) return;
    const bridge = getPreloadDeltaBridge();
    if (!bridge || typeof bridge.onHubLiveDelta !== 'function') return;
    try {
      const unsub = bridge.onHubLiveDelta((delta) => {
        if (!stopped) applyLiveDelta(delta);
      });
      deltaUnsubscribe = typeof unsub === 'function' ? unsub : null;
      deltaSubscribed = true;
    } catch {
      deltaSubscribed = false;
      deltaUnsubscribe = null;
    }
  };

  /* ------------------------------ DOM setup ----------------------------- */

  function stopBodyMutationObserver(): void {
    mutationObserver?.disconnect();
    mutationObserver = null;
    if (observerTimer) {
      clearTimeout(observerTimer);
      observerTimer = undefined;
    }
  }

  // v28 T5: legacy-only body childList observer. Deferred until a
  // non-revisioned snapshot is known so modern push mode never installs it.
  function installBodyMutationObserver(): void {
    if (!MutationObserverCtor || stopped || revisionedHub || mutationObserver) return;
    mutationObserver = new MutationObserverCtor((records) => {
      if (stopped || !badge || revisionedHub) return;
      const hudRoots = [badge, popover, analyticsPopover].filter(Boolean) as Node[];
      const insideHud = (node: Node | null): boolean => {
        if (!node) return false;
        for (const root of hudRoots) {
          if (node === root || root.contains(node)) return true;
        }
        return false;
      };
      const list = records ?? [];
      // Ignore mutations originating inside HUD-owned nodes (badge/popovers)
      // so HUD self-updates do not loop back into positionBadge().
      if (list.length > 0 && list.every((record) => insideHud(record.target))) return;
      if (observerTimer) clearTimeout(observerTimer);
      observerTimer = setTimeout(() => {
        observerTimer = undefined;
        if (stopped || !badge || revisionedHub) return;
        positionBadge();
      }, 16);
    });
    mutationObserver.observe(doc.body, { childList: true, subtree: true });
  }

  function removeThemeMediaListener(): void {
    try {
      if (themeMq && themeMqHandler && typeof themeMq.removeEventListener === 'function') {
        themeMq.removeEventListener('change', themeMqHandler);
      }
    } catch {
      /* matchMedia may be unavailable in sandboxed contexts */
    }
    themeMq = null;
    themeMqHandler = null;
  }

  function ensureBadge(): void {
    if (MutationObserverCtor && !revisionedHub && snapshot !== null) {
      installBodyMutationObserver();
    }
    if (badge && popover) return;
    ensureHudStyle(doc);
    const AbortCtor = AbortControllerCtor;
    lifecycleAbort = AbortCtor ? new AbortCtor() : null;
    const signal = lifecycleAbort ? lifecycleAbort.signal : undefined;
    const manualListeners: Array<{
      target: EventTarget;
      type: string;
      listener: EventListenerOrEventListenerObject;
      options?: AddEventListenerOptions;
    }> = [];
    const bind = (
      target: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: AddEventListenerOptions,
    ): void => {
      if (signal) {
        try {
          target.addEventListener(type, listener, { ...(options ?? {}), signal });
          return;
        } catch {
          /* fall back to manual cleanup */
        }
      }
      target.addEventListener(type, listener, options);
      manualListeners.push({ target, type, listener, options });
    };

    badge = doc.createElement('div');
    badge.id = HUD_BADGE_ID;
    badge.classList.add('agy-ds-wait');
    popover = doc.createElement('div');
    popover.id = HUD_POPOVER_ID;
    doc.body.append(badge, popover);
    analyticsPopover = doc.createElement('div');
    analyticsPopover.id = HUD_ANALYTICS_POPOVER_ID;
    analyticsPopover.className = 'agy-hub-analytics-popover';
    doc.body.append(analyticsPopover);
    popoverDirty = true;
    popoverRenderedOnce = false;
    lastPanelHtml = null;
    lastDockHtml = null;
    lastCapsuleLabelHtml = null;
    lastThemeSampleKey = '';
    lastRenderKey = '';
    clearCapsuleCache();
    clearPopoverLeafCaches();
    mountedShell = null;
    lastPopoverStructureSig = '';
    liveMotionAttachDirty = true;
    invalidateSnapshotDerivedCaches();
    if (!liveMotion) {
      try {
        liveMotion = createLiveMotion({ win, doc, now: nowFn });
        liveMotion.setHidden(Boolean(doc.hidden));
        liveMotion.setFocused(windowFocused);
      } catch {
        liveMotion = null;
      }
    }
    subscribeLiveDelta();

    // v28 T4: single initial theme sample on mount; renderBadge never samples.
    applyTheme();

    if (MutationObserverCtor) {
      // Theme observer: debounced 250ms with attributeOldValue comparison and
      // connectivity guards; only reacts to real theme attribute changes.
      themeObserver = new MutationObserverCtor((records) => {
        if (stopped || !badge) return;
        const list = records ?? [];
        const interesting = list.some((record) => {
          const target = record.target as HTMLElement | null;
          if (!target || !target.isConnected) return false;
          if (target !== doc.documentElement && target !== doc.body) return false;
          const attr = record.attributeName;
          if (!attr) return false;
          if (attr !== 'class' && attr !== 'style' && attr !== 'data-theme' && attr !== 'data-color-scheme') {
            return false;
          }
          return record.oldValue !== target.getAttribute(attr);
        });
        if (!interesting) return;
        scheduleThemeRefresh();
      });
      const themeAttrOpts: MutationObserverInit = {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'],
        attributeOldValue: true,
      };
      if (doc.documentElement && doc.documentElement.isConnected) {
        themeObserver.observe(doc.documentElement, themeAttrOpts);
      }
      if (doc.body && doc.body.isConnected) {
        themeObserver.observe(doc.body, themeAttrOpts);
      }
    }

    const openPopover = (): void => {
      if (!popover || !badge) return;
      ensureHudStyle(doc);
      applyTheme();
      popover.classList.add('agy-ds-pop-open');
      badge.classList.add('agy-ds-open');
      liveMotionAttachDirty = true;
      if (popoverDirty || !popoverRenderedOnce) {
        renderPopover({ force: true });
      } else {
        attachLiveMotionRoots();
      }
      positionPopover();
      void loadSubagentConfig();
      void loadWorkbuddySnapshot();
      if (statsExpanded) renderAnalyticsWindow();
      // Legacy snapshots keep the 1s open cadence. Revisioned push mode only
      // falls back to a pull when no state has arrived for a full interval.
      const now = nowFn();
      lastLiveRefreshAt = now;
      if (!revisionedHub) {
        void pullHubState(true);
        poll(true);
      } else if (now - lastHubStateAt >= MODERN_FALLBACK_OPEN_MS) {
        lastHubStateAt = now;
        void pullHubState(true);
        poll(true);
      }
    };
    const hidePopover = (): void => {
      const wasOpen = !!popover?.classList.contains('agy-ds-pop-open');
      badge?.classList.remove('agy-ds-open');
      popover?.classList.remove('agy-ds-pop-open');
      statsExpanded = false;
      wbLoginModalOpen = false;
      analyticsPopover?.classList.remove('agy-ds-pop-open');
      if (wasOpen) {
        lastLiveRefreshAt = nowFn();
        liveMotionAttachDirty = true;
        if (popoverRenderedOnce) attachLiveMotionRoots();
      }
    };

    const dispatchHubControl = (
      control: string,
      value: string,
      rawValue?: string,
      sourceAttr?: string,
    ): void => {
      closedPopoverRenderBudget++;
      void onHubControl(control, value, rawValue, sourceAttr).finally(() => {
        closedPopoverRenderBudget = Math.max(0, closedPopoverRenderBudget - 1);
      });
    };

    badge.addEventListener('click', (event) => {
      event.stopPropagation();
      if (badge?.classList.contains('agy-ds-open')) hidePopover();
      else openPopover();
    });

    popover.addEventListener('change', (event) => {
      const target = event.target as HTMLSelectElement;
      event.stopPropagation();
      const legacy = target.dataset?.agyDsControl;
      if (legacy) {
        const value = target.value || null;
        if (legacy === 'subagent-model') void setSubagentModel(value);
        else if (legacy === 'subagent-effort') void setEffort('subagent', value);
        else void setEffort('orchestrator', value);
        return;
      }
      const control = target.dataset?.agyHubControl;
      if (!control) return;
      dispatchHubControl(control, target.value, target.dataset.agyHubValue, target.dataset?.agyHubSourceId);
    });

    popover.addEventListener('click', (event) => {
      // Duck-type `closest` instead of `instanceof HTMLElement` — the bundle
      // runs in a vm sandbox whose realm differs from the jsdom window realm.
      const raw = event.target as any;
      const target: HTMLElement | null =
        raw && typeof raw.closest === 'function' ? raw.closest('[data-agy-hub-control]') : null;
      if (!target || target.tagName === 'SELECT' || target.tagName === 'INPUT') return;
      event.stopPropagation();
      const control = target.dataset.agyHubControl!;
      const value = target.dataset.agyHubValue ?? '';
      dispatchHubControl(control, value, value, target.dataset?.agyHubSourceId);
    });

    analyticsPopover.addEventListener('click', (event) => {
      const raw = event.target as any;
      const target: HTMLElement | null =
        raw && typeof raw.closest === 'function' ? raw.closest('[data-agy-hub-control]') : null;
      if (!target || target.tagName === 'SELECT' || target.tagName === 'INPUT') return;
      event.stopPropagation();
      const control = target.dataset.agyHubControl!;
      const value = target.dataset.agyHubValue ?? '';
      dispatchHubControl(control, value, value);
    });
    bindChartHover(analyticsPopover);

    // contract_v2 §6 — floating hover tooltip for SVG chart bars.
    const findBar = (event: Event): HTMLElement | null => {
      const raw = event.target as any;
      if (!raw || typeof raw.closest !== 'function') return null;
      return raw.closest('[data-agy-chart-bar]') as HTMLElement | null;
    };
    const hideChartTooltip = (): void => {
      if (!popover) return;
      for (const el of Array.from(popover.querySelectorAll<HTMLElement>('.agy-hub-chart-tooltip'))) {
        el.classList.remove('agy-hub-tip-visible');
        el.style.left = '';
        el.style.top = '';
      }
    };
    void findBar;
    void hideChartTooltip;

    let lastRectKey = '';
    let lastOpacityCheck = 0;
    let lastOpacity: number | null = null;
    let observedComposer: HTMLElement | null = null;
    let hadComposer = false;

    bind(doc, 'click', (event) => {
      if (!badge?.classList.contains('agy-ds-open') || !popover) return;
      const target = (event as Event).target as Node;
      if (badge.contains(target) || popover.contains(target)) return;
      if (analyticsPopover?.contains(target)) return;
      hidePopover();
    });
    bind(doc, 'keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Escape' && wbLoginModalOpen) {
        wbLoginModalOpen = false;
        closedPopoverRenderBudget++;
        renderPopover();
        closedPopoverRenderBudget = Math.max(0, closedPopoverRenderBudget - 1);
      }
    });
    bind(win, 'resize', () => {
      lastComposerScanAt = 0;
      lastRectKey = '';
      positionBadge();
      if (badge?.classList.contains('agy-ds-open')) positionPopover();
      if (statsExpanded) positionAnalyticsPopover(analyticsPopover, popover, win.innerWidth, win.innerHeight);
    });
    bind(
      doc,
      'scroll',
      (event) => {
        const target = (event as Event).target as Node | null;
        if (popover && target && popover.contains(target)) return;
        if (analyticsPopover && target && analyticsPopover.contains(target)) return;
        positionBadge();
        if (badge?.classList.contains('agy-ds-open')) positionPopover();
        if (statsExpanded) positionAnalyticsPopover(analyticsPopover, popover, win.innerWidth, win.innerHeight);
      },
      { capture: true },
    );

    // v28 T4: debounced theme refresh via matchMedia; handler ref kept for cleanup.
    try {
      if (typeof win.matchMedia === 'function') {
        const mq = win.matchMedia('(prefers-color-scheme: dark)');
        if (mq && typeof mq.addEventListener === 'function') {
          const handler = (): void => {
            if (stopped || !badge) return;
            scheduleThemeRefresh();
          };
          themeMq = mq;
          themeMqHandler = handler;
          try {
            if (signal) mq.addEventListener('change', handler, { signal });
            else mq.addEventListener('change', handler);
          } catch {
            mq.addEventListener('change', handler);
          }
        }
      }
    } catch {
      themeMq = null;
      themeMqHandler = null;
    }

    const syncObservedComposer = (composer: HTMLElement | null): void => {
      if (observedComposer === composer) return;
      if (resizeObserver && observedComposer) {
        try {
          resizeObserver.unobserve(observedComposer);
        } catch {
          /* observer may already be disconnected */
        }
      }
      observedComposer = composer;
      if (resizeObserver && composer) {
        try {
          resizeObserver.observe(composer);
        } catch {
          /* best-effort */
        }
      }
    };

    const trackComposer = (forceScan = false): void => {
      if (stopped || !badge || doc.hidden || !windowFocused) return;
      const now = nowFn();
      const composer = getComposer(now, forceScan);
      if (composer !== observedComposer) {
        syncObservedComposer(composer);
        lastRectKey = '';
        lastOpacity = null;
      }
      if (!composer || !composer.isConnected) {
        // Only hide a composer that was previously tracked; hosts without any
        // composer element must not lose the badge.
        if (hadComposer) {
          if (badge.style.opacity !== '') badge.style.opacity = '';
          if (!badge.classList.contains('agy-ds-hidden')) badge.classList.add('agy-ds-hidden');
          hidePopover();
        }
        return;
      }
      hadComposer = true;

      if (lastOpacity === null || now - lastOpacityCheck >= OPACITY_CHECK_INTERVAL_MS) {
        lastOpacityCheck = now;
        let factor = 1;
        let node: HTMLElement | null = composer;
        for (let depth = 0; node && depth < 8; depth++) {
          const value = parseFloat(getComputedStyleFn(node).opacity);
          if (Number.isFinite(value)) factor *= value;
          if (factor < 0.02) break;
          node = node.parentElement;
        }
        const opacity = Math.max(0, Math.min(1, factor));
        if (lastOpacity === null || Math.abs(opacity - lastOpacity) > 0.001) {
          lastOpacity = opacity;
          const hidden = opacity < 0.05;
          if (badge.classList.contains('agy-ds-hidden') !== hidden) {
            badge.classList.toggle('agy-ds-hidden', hidden);
          }
          if (!hidden) {
            if (badge.classList.contains('agy-ds-wait')) badge.classList.remove('agy-ds-wait');
            const nextOpacity = String(opacity);
            if (badge.style.opacity !== nextOpacity) badge.style.opacity = nextOpacity;
          }
        }
        if (opacity < 0.05) {
          hidePopover();
          return;
        }
      } else if (lastOpacity < 0.05) {
        return;
      }

      const rect = composer.getBoundingClientRect();
      const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`;
      if (key !== lastRectKey) {
        lastRectKey = key;
        positionBadge();
        if (badge.classList.contains('agy-ds-open')) positionPopover();
      }
    };

    // Event-driven positioning: ResizeObserver on composer + HUD containers.
    if (ResizeObserverCtor) {
      try {
        resizeObserver = new ResizeObserverCtor(() => {
          if (stopped || !badge || doc.hidden || !windowFocused) return;
          lastRectKey = '';
          trackComposer();
          if (badge.classList.contains('agy-ds-open')) positionPopover();
          if (statsExpanded) {
            positionAnalyticsPopover(analyticsPopover, popover, win.innerWidth, win.innerHeight);
          }
        });
        resizeObserver.observe(badge);
        if (popover) resizeObserver.observe(popover);
        if (analyticsPopover) resizeObserver.observe(analyticsPopover);
        if (cachedComposer && cachedComposer.isConnected) syncObservedComposer(cachedComposer);
      } catch {
        resizeObserver = null;
      }
    }

    const startTracker = (): void => {
      if (stopped || !badge || doc.hidden || !windowFocused) return;
      if (trackerTimer) return;
      trackerTimer = setInterval(() => {
        if (stopped || !badge || doc.hidden || !windowFocused) return;
        trackComposer();
      }, TRACKER_INTERVAL_MS);
    };
    const stopTracker = (): void => {
      if (trackerTimer) {
        clearInterval(trackerTimer);
        trackerTimer = undefined;
      }
    };

    const resumeUi = (): void => {
      if (stopped || !badge) return;
      windowFocused = !doc.hidden;
      liveMotion?.setHidden(Boolean(doc.hidden));
      liveMotion?.setFocused(windowFocused);
      if (doc.hidden) {
        stopTracker();
        return;
      }
      lastComposerScanAt = 0;
      cachedComposer = getComposer(nowFn(), true);
      syncObservedComposer(cachedComposer);
      lastRectKey = '';
      lastOpacity = null;
      lastOpacityCheck = 0;
      startTracker();
      positionBadge();
      if (badge.classList.contains('agy-ds-open')) positionPopover();
      if (statsExpanded) {
        positionAnalyticsPopover(analyticsPopover, popover, win.innerWidth, win.innerHeight);
      }
      if (!revisionedHub) return;
      const now = nowFn();
      if (now - lastResumeRefreshAt < 500) return;
      lastResumeRefreshAt = now;
      lastHubStateAt = now;
      void pullHubState(true);
      poll(true);
    };

    bind(win, 'blur', () => {
      windowFocused = false;
      liveMotion?.setFocused(false);
      stopTracker();
    });
    bind(win, 'focus', () => {
      if (stopped || !badge) return;
      windowFocused = true;
      liveMotion?.setFocused(true);
      resumeUi();
    });
    bind(doc, 'visibilitychange', () => {
      if (stopped || !badge) return;
      if (doc.hidden) {
        windowFocused = false;
        liveMotion?.setHidden(true);
        liveMotion?.setFocused(false);
        stopTracker();
        return;
      }
      windowFocused = true;
      liveMotion?.setHidden(false);
      resumeUi();
    });

    // Manual cleanup fallback for environments without AbortController.
    manualLifecycleCleanup = () => {
      for (const entry of manualListeners) {
        try {
          entry.target.removeEventListener(entry.type, entry.listener, entry.options);
        } catch {
          /* best-effort */
        }
      }
      manualListeners.length = 0;
    };

    startTracker();
  }

  function removeBadge(): void {
    unsubscribeLiveDelta();
    if (liveMotion) {
      lastAnimationFrames = liveMotion.diagnostics.framesRendered;
      try {
        liveMotion.destroy();
      } catch {
        /* ignore live-motion destroy errors */
      }
      liveMotion = null;
      lastLiveMotionPausedReason = 'destroyed';
    } else if (stopped) {
      lastLiveMotionPausedReason = 'destroyed';
    }
    try {
      lifecycleAbort?.abort();
    } catch {
      /* ignore abort errors */
    }
    lifecycleAbort = null;
    if (manualLifecycleCleanup) {
      manualLifecycleCleanup();
      manualLifecycleCleanup = null;
    }
    removeThemeMediaListener();
    stopBodyMutationObserver();
    themeObserver?.disconnect();
    themeObserver = null;
    if (themeTimer) {
      clearTimeout(themeTimer);
      themeTimer = undefined;
    }
    if (trackerTimer) {
      clearInterval(trackerTimer);
      trackerTimer = undefined;
    }
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch {
        /* ignore */
      }
      resizeObserver = null;
    }
    if (badge) badge.remove();
    if (popover) popover.remove();
    if (analyticsPopover) analyticsPopover.remove();
    badge = null;
    popover = null;
    analyticsPopover = null;
    popoverDirty = true;
    popoverRenderedOnce = false;
    lastPanelHtml = null;
    lastDockHtml = null;
    lastCapsuleLabelHtml = null;
    lastThemeSampleKey = '';
    lastRenderKey = '';
    clearCapsuleCache();
    clearPopoverLeafCaches();
    mountedShell = null;
    lastPopoverStructureSig = '';
    liveMotionAttachDirty = false;
    closedPopoverRenderBudget = 0;
    invalidateSnapshotDerivedCaches();
    statsFreshFromSnapshotAt = 0;
    cachedComposer = null;
    lastComposerScanAt = Number.NEGATIVE_INFINITY;
    composerLayerCache = null;
    activeCooldownKeyLast = '';
    windowFocused = true;
    lastResumeRefreshAt = 0;
    clearIconCache();
    doc.getElementById('agy-deepseek-hud-style')?.remove();
  }

  /* ------------------------------ ipc bridge ---------------------------- */

  function setEffort(role: 'orchestrator' | 'subagent', effort: string | null): Promise<void> {
    if (stopped) return Promise.resolve();
    const channel = role === 'subagent' ? 'deepseek:set-subagent-effort' : 'deepseek:set-orchestrator-effort';
    return ipc
      .invoke(channel, effort)
      .then(() => poll())
      .catch(() => undefined);
  }

  function setSubagentModel(name: string | null): Promise<void> {
    if (stopped) return Promise.resolve();
    return ipc
      .invoke('deepseek:set-subagent-model', name)
      .then(() => {
        configFetchedAt = 0;
        void loadSubagentConfig(true);
        return poll();
      })
      .catch(() => undefined);
  }

  function loadSubagentConfig(force = false): Promise<void> {
    if (stopped) return Promise.resolve();
    if (!force && subagentConfig && nowFn() - configFetchedAt < 30_000) return Promise.resolve();
    return ipc
      .invoke('deepseek:get-subagent-config')
      .then((config: SubagentConfig) => {
        if (config?.success) {
          subagentConfig = config;
          configFetchedAt = nowFn();
          renderPopover();
        }
      })
      .catch(() => undefined);
  }

  function refresh(): Promise<void> {
    if (stopped) return Promise.resolve();
    return ipc
      .invoke('deepseek:refresh-balance')
      .then(() => poll())
      .catch(() => undefined);
  }

  function poll(background = false): void {
    if (stopped || statsInFlight) return;
    if (background && snapshotHasFreshDeepseekStats()) return;
    statsInFlight = true;
    ipc
      .invoke('deepseek:get-stats')
      .then((stats: Stats) => {
        statsInFlight = false;
        if (stopped) return;
        render(stats, background);
        const r = stats?.lastRequest;
        if (r) {
          const key = `${r.timestamp}|${r.totalTokens}`;
          if (key !== lastRequestKey) {
            lastRequestKey = key;
            if (nowFn() - lastAutoRefresh > 10000) {
              lastAutoRefresh = nowFn();
              void refresh();
            }
          }
        }
      })
      .catch(() => {
        statsInFlight = false;
      });
  }

  /** contract_v2 §6 — fetch analytics for a provider (or `all`) + range. */
  function loadAnalytics(providerId: string, range: AnalyticsRange): Promise<void> {
    if (stopped) return Promise.resolve();
    const seq = ++analyticsRequestSeq;
    analyticsLoading = true;
    renderPopover();
    return ipc
      .invoke(hubIpcChannel('get-analytics'), providerId, range)
      .then((result: { success?: boolean; series?: AnalyticsSeries }) => {
        if (seq !== analyticsRequestSeq) return;
        analyticsLoading = false;
        if (result?.success && result.series) {
          analyticsSeries = result.series;
        } else {
          analyticsSeries = null;
        }
        renderPopover();
        renderAnalyticsWindow();
      })
      .catch(() => {
        if (seq !== analyticsRequestSeq) return;
        analyticsLoading = false;
        analyticsSeries = null;
        renderPopover();
        renderAnalyticsWindow();
      });
  }

  function loadWorkbuddySnapshot(
    sourceIdOverride?: WorkbuddySourceId,
    options: { render?: boolean } = {},
  ): Promise<void> {
    if (stopped) return Promise.resolve();
    const targetSource = sourceIdOverride ?? activeWorkbuddySourceId();
    const includeSource = wbIncludeSource(targetSource);
    const request = includeSource
      ? ipc.invoke(hubIpcChannel('workbuddy-snapshot'), { sourceId: targetSource })
      : ipc.invoke(hubIpcChannel('workbuddy-snapshot'));
    return request
      .then((res: WorkbuddyV2Snapshot) => {
        if (applyWorkbuddyV2Snapshot(targetSource, res)) {
          if (options.render !== false) renderPopover();
        }
      })
      .catch(() => undefined);
  }

  async function launchWorkbuddySourceLogin(sourceId: WorkbuddySourceId): Promise<void> {
    wbLoginModalOpen = false;
    wbModelDropdownOpen = false;
    wbEditingModelId = null;
    resetWbLoginStatusForSource(sourceId);
    const edition = editionForHudWorkbuddySource(sourceId);
    wbLoginPendingEditionBySource = { ...wbLoginPendingEditionBySource, [sourceId]: edition };
    setWbLoginStatusForSource(sourceId, '\u6b63\u5728\u8df3\u8f6c\u7f51\u9875\u767b\u5f55\u2026', 'pending', 15_000);
    const loginRes = (await ipc.invoke(hubIpcChannel('open-provider-login'), {
      providerId: sourceId,
      sourceId,
      edition,
    })) as { ok?: boolean; loggedIn?: boolean; edition?: WorkbuddyEdition; message?: string } | undefined;
    if (loginRes?.loggedIn === true) {
      const resolvedEd = normalizeWorkbuddyEdition(loginRes.edition ?? edition);
      const nextPending = { ...wbLoginPendingEditionBySource };
      delete nextPending[sourceId];
      wbLoginPendingEditionBySource = nextPending;
      if (sourceId === WORKBUDDY_SOURCE_CN) wbLoginPendingEdition = null;
      setWbLoginStatusForSource(
        sourceId,
        `\u2713 WorkBuddy \u767b\u5f55\u6210\u529f\uff08${getWorkbuddyEditionLabel(resolvedEd)}\uff09`,
        'success',
        8000,
      );
      void pullHubState();
      void loadWorkbuddySnapshot(sourceId);
    } else if (loginRes && loginRes.ok === false) {
      setWbLoginStatusForSource(sourceId, loginRes.message || 'WorkBuddy \u767b\u5f55\u5931\u8d25', 'error', 6000);
    }
  }

  function analyticsTarget(): string {
    return selectedProviderId === 'overview' ? 'all' : selectedProviderId;
  }

  function readPopoverInput(selector: string): string {
    const el = popover?.querySelector<HTMLInputElement>(selector);
    return el ? el.value.trim() : '';
  }

  function captureAddProviderDraft(): void {
    const nameEl = popover?.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-name"]');
    const baseEl = popover?.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-base-url"]');
    const modelEl = popover?.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-default-model"]');
    if (nameEl) addProviderDraft = { ...addProviderDraft, name: nameEl.value };
    if (baseEl) addProviderDraft = { ...addProviderDraft, baseUrl: baseEl.value };
    if (modelEl) addProviderDraft = { ...addProviderDraft, defaultModel: modelEl.value };
  }

  function blurPopoverFocus(): void {
    const active = doc.activeElement as HTMLElement | null;
    if (active && popover?.contains(active) && typeof active.blur === 'function') active.blur();
  }

  async function onHubControl(
    control: string,
    value: string,
    rawValue?: string,
    sourceAttr?: string,
  ): Promise<void> {
    const id = rawValue ?? value;
    const sourceAttrSource = normalizeHudWorkbuddySourceId(sourceAttr);
    const wbSourceFor = (): WorkbuddySourceId => sourceAttrSource ?? activeWorkbuddySourceId();
    try {
      switch (control) {
        case 'wb-source-switch': {
          const switchedSource =
            sourceAttrSource ??
            normalizeHudWorkbuddySourceId(value) ??
            WORKBUDDY_SOURCE_CN;
          selectedProviderId = switchedSource;
          wbLoginModalOpen = false;
          wbModelDropdownOpen = false;
          wbEditingModelId = null;
          blurPopoverFocus();
          renderPopover();
          await ipc.invoke(hubIpcChannel('set-workbuddy'), { sourceId: switchedSource });
          void loadWorkbuddySnapshot(switchedSource);
          void pullHubState();
          renderPopover();
          return;
        }
        case 'routing':
        case 'routing-mode': {
          const currentTarget = String(snapshot?.state?.routing?.lockedTarget ?? '').trim();
          const normalizedTarget = currentTarget.toLowerCase().replace(/^tier:/, '');
          const currentIsTier =
            normalizedTarget === 'free_first' ||
            normalizedTarget === 'cheap_workhorse' ||
            normalizedTarget === 'workbuddy_cli';
          const currentIsSpecificTarget = Boolean(currentTarget) && normalizedTarget !== 'auto' && !currentIsTier;
          let patch: { allowAgentPickEngine: boolean; lockedTarget?: string };
          if (value === 'auto') {
            patch = { allowAgentPickEngine: true };
          } else if (currentIsSpecificTarget) {
            patch = { allowAgentPickEngine: false, lockedTarget: currentTarget };
          } else if (currentIsTier) {
            patch = {
              allowAgentPickEngine: false,
              lockedTarget: currentTarget.toLowerCase().replace(/^tier:/, '') === 'free_first' ? 'free_first' : 'cheap_workhorse',
            };
          } else {
            patch = { allowAgentPickEngine: false, lockedTarget: 'free_first' };
          }
          await ipc.invoke(hubIpcChannel('set-routing'), patch);
          break;
        }
        case 'tier': {
          const normalizedTier = String(value ?? '').trim().toLowerCase().replace(/^tier:/, '');
          const lockedTarget =
            normalizedTier === 'free_first'
              ? 'free_first'
              : normalizedTier === 'cheap_workhorse' || normalizedTier === 'workbuddy_cli'
                ? 'cheap_workhorse'
                : null;
          if (!lockedTarget) break;
          await ipc.invoke(hubIpcChannel('set-routing'), { allowAgentPickEngine: false, lockedTarget });
          break;
        }
        case 'toggle-add-provider': {
          addProviderOpen = !addProviderOpen;
          if (addProviderOpen) {
            addProviderDraft = {};
            addProviderKind = 'api';
          }
          blurPopoverFocus();
          renderPopover();
          return;
        }
        case 'open-priority-modal': {
          priorityModalOpen = true;
          blurPopoverFocus();
          renderPopover();
          return;
        }
        case 'priority-modal-close': {
          priorityModalOpen = false;
          blurPopoverFocus();
          renderPopover();
          return;
        }
        case 'priority-toggle': {
          const currentEnabled = snapshot?.state?.providerPriority?.enabled === true;
          const order = getMergedPriorityOrder();
          const res = await ipc.invoke(hubIpcChannel('set-provider-priority'), {
            enabled: !currentEnabled,
            order,
          });
          if (res?.state && snapshot) {
            snapshot = { ...snapshot, state: res.state };
            invalidateSnapshotDerivedCaches();
          }
          blurPopoverFocus();
          renderPopover();
          return;
        }
        case 'priority-move-up':
        case 'priority-move-down': {
          const currentEnabled = snapshot?.state?.providerPriority?.enabled === true;
          const order = getMergedPriorityOrder();
          const idx = order.indexOf(value);
          const swapIdx = control === 'priority-move-up' ? idx - 1 : idx + 1;
          if (idx >= 0 && swapIdx >= 0 && swapIdx < order.length) {
            const nextOrder = [...order];
            [nextOrder[idx], nextOrder[swapIdx]] = [nextOrder[swapIdx], nextOrder[idx]];
            const res = await ipc.invoke(hubIpcChannel('set-provider-priority'), {
              enabled: currentEnabled,
              order: nextOrder,
            });
            if (res?.state && snapshot) {
              snapshot = { ...snapshot, state: res.state };
              invalidateSnapshotDerivedCaches();
            }
            blurPopoverFocus();
            renderPopover();
          }
          return;
        }
        case 'add-provider-kind': {
          captureAddProviderDraft();
          addProviderKind = value === 'local' ? 'local' : 'api';
          blurPopoverFocus();
          renderPopover();
          return;
        }
        case 'add-provider-submit': {
          const label = readPopoverInput('[data-agy-hub-input="add-provider-name"]');
          const baseUrl = readPopoverInput('[data-agy-hub-input="add-provider-base-url"]');
          const apiKey = readPopoverInput('[data-agy-hub-input="add-provider-api-key"]');
          const defaultModel = readPopoverInput('[data-agy-hub-input="add-provider-default-model"]');
          if (!label || !baseUrl) return;
          const payload: Record<string, unknown> = {
            label,
            kind: addProviderKind,
            baseUrl,
            ...(addProviderKind === 'api' && apiKey ? { apiKey } : {}),
            ...(defaultModel ? { defaultModel } : {}),
          };
          const res = await ipc.invoke(hubIpcChannel('add-provider'), payload);
          if (!res || res.success !== false) {
            addProviderOpen = false;
            addProviderDraft = {};
            addProviderKind = 'api';
          }
          blurPopoverFocus();
          break;
        }
        case 'save-provider-config': {
          const apiKeyEl = popover?.querySelector<HTMLInputElement>(
            '[data-agy-hub-input="provider-api-key"]',
          );
          const apiKey = apiKeyEl ? apiKeyEl.value.trim() : '';
          const baseUrlEl = popover?.querySelector<HTMLInputElement>('[data-agy-hub-input="provider-base-url"]');
          const baseUrl = baseUrlEl ? baseUrlEl.value.trim() : '';
          const originalBaseUrl = baseUrlEl ? (baseUrlEl.dataset.agyOriginalBaseUrl || '').trim() : '';
          const patch: Record<string, unknown> = {};
          if (apiKey) patch.apiKey = apiKey;
          if (baseUrl && baseUrl !== originalBaseUrl) patch.baseUrl = baseUrl;
          if (Object.keys(patch).length === 0) {
            if (!baseUrl) return;
            patch.baseUrl = baseUrl;
          }
          await ipc.invoke(hubIpcChannel('update-provider-config'), id, patch);
          // Match the old full-panel re-render: clear the secret field and
          // restore the base URL input to the value currently configured.
          if (apiKeyEl) apiKeyEl.value = '';
          if (baseUrlEl) baseUrlEl.value = originalBaseUrl;
          blurPopoverFocus();
          break;
        }
        case 'pin': {
          const current = snapshot?.state.ui?.pinnedSlots ?? [];
          let next: string[];
          if (isWorkbuddyProviderId(id) || isHudWorkbuddyAlias(id)) {
            const hasPinnedWorkbuddy = current.some((slot) => isHudWorkbuddyAlias(slot));
            if (hasPinnedWorkbuddy) {
              next = current.filter((slot) => !isHudWorkbuddyAlias(slot));
            } else {
              const canonicalSource = activeWorkbuddySourceId();
              next = current.includes(canonicalSource)
                ? current
                : [...current, canonicalSource].slice(-MAX_DOCK_PRESETS);
            }
          } else {
            next = current.includes(id)
              ? current.filter((x) => x !== id)
              : [...current, id].slice(-MAX_DOCK_PRESETS);
          }
          await ipc.invoke(hubIpcChannel('set-pinned-slots'), next);
          break;
        }
        case 'select-provider':
        case 'select-provider-menu': {
          selectedProviderId = id;
          if (!isWorkbuddyProviderId(id)) wbLoginModalOpen = false;
          if (id === 'overview' || statsExpanded) {
            void loadAnalytics(id === 'overview' ? 'all' : id, analyticsRange);
          }
          if (isWorkbuddyProviderId(id)) {
            wbLoginModalOpen = false;
            wbModelDropdownOpen = false;
            wbEditingModelId = null;
            void loadWorkbuddySnapshot(activeWorkbuddySourceId());
          }
          renderPopover();
          renderAnalyticsWindow();
          return;
        }
        case 'refresh-hub': {
          await Promise.allSettled([ipc.invoke(hubIpcChannel('refresh-quota')), ipc.invoke('deepseek:refresh-balance')]);
          break;
        }
        case 'toggle-stats': {
          statsExpanded = !statsExpanded;
          if (statsExpanded) {
            void loadAnalytics(analyticsTarget(), analyticsRange);
          }
          renderPopover();
          renderAnalyticsWindow();
          return;
        }
        case 'metric-range': {
          const next = value === 'yesterday' || value === '7d' || value === '30d' ? value : 'today';
          metricRange = next as HudMetricRange;
          blurPopoverFocus();
          renderPopover();
          return;
        }
        case 'close-analytics': {
          statsExpanded = false;
          renderPopover();
          renderAnalyticsWindow();
          return;
        }
        case 'analytics-range': {
          analyticsRange = value as AnalyticsRange;
          void loadAnalytics(analyticsTarget(), analyticsRange);
          renderAnalyticsWindow();
          return;
        }
        case 'analytics-metric': {
          analyticsMetric = value as AnalyticsMetric;
          renderPopover();
          renderAnalyticsWindow();
          return;
        }
        case 'provider-model':
          await ipc.invoke(hubIpcChannel('set-provider-setting'), id, { selectedModel: value || undefined });
          break;
        case 'provider-thinking':
          await ipc.invoke(hubIpcChannel('set-provider-setting'), id, { thinkingLevel: value });
          break;
        case 'wb-model': {
          const src = wbSourceFor();
          await ipc.invoke(
            hubIpcChannel('set-workbuddy'),
            wbIncludeSource(src) ? { selectedModel: value, sourceId: src } : { selectedModel: value },
          );
          break;
        }
        case 'wb-auto': {
          const src = wbSourceFor();
          await ipc.invoke(
            hubIpcChannel('set-workbuddy'),
            wbIncludeSource(src)
              ? { allowAutoModelSwitch: value === 'true', sourceId: src }
              : { allowAutoModelSwitch: value === 'true' },
          );
          break;
        }
        case 'wb-edition': {
          const src = wbSourceFor();
          await ipc.invoke(
            hubIpcChannel('set-workbuddy'),
            wbIncludeSource(src)
              ? { edition: normalizeWorkbuddyEdition(value), sourceId: src }
              : { edition: normalizeWorkbuddyEdition(value) },
          );
          break;
        }
        case 'wb-install-cli':
          await ipc.invoke(hubIpcChannel('install-workbuddy-cli'));
          break;
        case 'wb-scope': {
          const src = wbSourceFor();
          await ipc.invoke(
            hubIpcChannel('set-workbuddy'),
            wbIncludeSource(src)
              ? { autoSwitchScope: value as 'per_task' | 'overwrite_default', sourceId: src }
              : { autoSwitchScope: value as 'per_task' | 'overwrite_default' },
          );
          break;
        }
        case 'wb-max-turns': {
          const parsed = Number(value);
          if (Number.isFinite(parsed) && parsed >= 1) {
            const src = wbSourceFor();
            const maxTurns = Math.min(100, Math.floor(parsed));
            await ipc.invoke(
              hubIpcChannel('set-workbuddy'),
              wbIncludeSource(src) ? { maxTurns, sourceId: src } : { maxTurns },
            );
          }
          break;
        }
        case 'wb-credits': {
          const parsed = Number(value);
          if (Number.isFinite(parsed) && parsed >= 0) {
            const src = wbSourceFor();
            await ipc.invoke(
              hubIpcChannel('set-workbuddy'),
              wbIncludeSource(src) ? { creditFuseLimit: parsed, sourceId: src } : { creditFuseLimit: parsed },
            );
          }
          break;
        }
        case 'wb-reconcile': {
          const inputEl = popover?.querySelector<HTMLInputElement>('[data-agy-hub-input="wb-reconcile-credits"]');
          const raw = inputEl ? inputEl.value.trim() : value.trim();
          const parsed = raw !== '' ? Number(raw) : NaN;
          if (Number.isFinite(parsed) && parsed >= 0) {
            const src = wbSourceFor();
            await ipc.invoke(
              hubIpcChannel('reconcile-workbuddy-credits'),
              wbIncludeSource(src) ? { remainingCredits: parsed, sourceId: src } : { remainingCredits: parsed },
            );
            void loadWorkbuddySnapshot(src);
          }
          break;
        }
        case 'wb-picker-toggle': {
          wbModelDropdownOpen = !wbModelDropdownOpen;
          wbEditingModelId = null;
          const src = wbSourceFor();
          if (
            wbModelDropdownOpen &&
            !workbuddySnapshots[src] &&
            !(src === WORKBUDDY_SOURCE_CN && workbuddySnapshot)
          ) {
            void loadWorkbuddySnapshot(src);
          }
          renderPopover();
          return;
        }
        case 'wb-models-refresh': {
          const src = wbSourceFor();
          const res = (wbIncludeSource(src)
            ? await ipc.invoke(hubIpcChannel('workbuddy-action'), 'models-refresh', { sourceId: src })
            : await ipc.invoke(hubIpcChannel('workbuddy-action'), 'models-refresh')) as WorkbuddyV2Snapshot;
          applyWorkbuddyV2Snapshot(src, res);
          renderPopover();
          return;
        }
        case 'wb-models-select': {
          const src = wbSourceFor();
          const res = (wbIncludeSource(src)
            ? await ipc.invoke(hubIpcChannel('workbuddy-action'), 'models-select', {
                modelId: value,
                sourceId: src,
              })
            : await ipc.invoke(hubIpcChannel('workbuddy-action'), 'models-select', {
                modelId: value,
              })) as WorkbuddyV2Snapshot;
          applyWorkbuddyV2Snapshot(src, res);
          wbModelDropdownOpen = false;
          wbEditingModelId = null;
          break;
        }
        case 'wb-edit-mult': {
          wbEditingModelId = value;
          renderPopover();
          return;
        }
        case 'wb-save-mult': {
          const inputEl = popover?.querySelector<HTMLInputElement>('[data-agy-hub-input="wb-mult-edit"]');
          const parsed = inputEl ? Number(inputEl.value.trim()) : NaN;
          if (Number.isFinite(parsed) && parsed >= 0) {
            const src = wbSourceFor();
            const payload = wbIncludeSource(src)
              ? { modelId: id, patch: { multiplier: parsed }, sourceId: src }
              : { modelId: id, patch: { multiplier: parsed } };
            const res = (await ipc.invoke(
              hubIpcChannel('workbuddy-action'),
              'models-override',
              payload,
            )) as WorkbuddyV2Snapshot;
            applyWorkbuddyV2Snapshot(src, res);
          }
          wbEditingModelId = null;
          renderPopover();
          return;
        }
        case 'wb-checkin-dismiss': {
          const src = wbSourceFor();
          const payload = wbIncludeSource(src) ? { source: 'hud', sourceId: src } : { source: 'hud' };
          const res = (await ipc.invoke(
            hubIpcChannel('workbuddy-action'),
            'checkin-dismiss-today',
            payload,
          )) as WorkbuddyV2Snapshot;
          applyWorkbuddyV2Snapshot(src, res);
          renderPopover();
          return;
        }
        case 'wb-checkin-mark': {
          // Legacy control kept for safety: maps to the same local dismiss action.
          const src = wbSourceFor();
          const payload = wbIncludeSource(src) ? { source: 'hud', sourceId: src } : { source: 'hud' };
          const res = (await ipc.invoke(
            hubIpcChannel('workbuddy-action'),
            'checkin-dismiss-today',
            payload,
          )) as WorkbuddyV2Snapshot;
          applyWorkbuddyV2Snapshot(src, res);
          renderPopover();
          return;
        }
        case 'wb-checkin-claim': {
          const src = wbSourceFor();
          if (wbIncludeSource(src)) {
            await launchWorkbuddySourceLogin(src);
          } else {
            await ipc.invoke(hubIpcChannel('open-provider-login'), 'workbuddy');
          }
          return;
        }
        case 'wb-health-reset': {
          const src = wbSourceFor();
          const res = (wbIncludeSource(src)
            ? await ipc.invoke(hubIpcChannel('workbuddy-action'), 'health-reset', { sourceId: src })
            : await ipc.invoke(hubIpcChannel('workbuddy-action'), 'health-reset')) as WorkbuddyV2Snapshot;
          applyWorkbuddyV2Snapshot(src, res);
          renderPopover();
          return;
        }
        case 'free-quota-reset-day': {
          const src = wbSourceFor();
          const payload = wbIncludeSource(src) ? { modelId: id, sourceId: src } : { modelId: id };
          const res = (await ipc.invoke(
            hubIpcChannel('workbuddy-action'),
            'free-quota-reset-day',
            payload,
          )) as WorkbuddyV2Snapshot;
          if (!applyWorkbuddyV2Snapshot(src, res)) void loadWorkbuddySnapshot(src);
          void pullHubState();
          renderPopover();
          return;
        }
        case 'abort':
          await ipc.invoke(hubIpcChannel('abort-task'), id);
          break;
        case 'abort-activity':
          await ipc.invoke(hubIpcChannel('abort-activity'), id);
          break;
        case 'recover-activity':
          await ipc.invoke(hubIpcChannel('recover-activity'), id);
          break;
        case 'set-active-subagent':
          await ipc.invoke(hubIpcChannel('set-active-subagent'), { providerId: id, lockRouting: true });
          break;
        case 'subagent-override': {
          const existingTarget = snapshot?.state?.subagentOverrides?.[id]?.target;
          let policy: { mode: 'lock'; target?: string } | { mode: 'free_then_cheap' } | null = null;
          if (value === 'inherit') {
            policy = null;
          } else if (value === 'free_then_cheap') {
            policy = { mode: 'free_then_cheap' };
          } else if (value === 'lock' || value === 'fixed') {
            policy = existingTarget ? { mode: 'lock', target: existingTarget } : { mode: 'lock' };
          } else if (value.startsWith('lock:') || value.startsWith('fixed:')) {
            const suffix = value.slice(value.indexOf(':') + 1);
            const target = suffix || existingTarget;
            policy = target ? { mode: 'lock', target } : { mode: 'lock' };
          }
          await ipc.invoke(hubIpcChannel('set-subagent-override'), id, policy);
          break;
        }
        case 'apply-free-cheap-fast': {
          await ipc.invoke(hubIpcChannel('set-subagent-override'), 'offload_fast_task', { mode: 'free_then_cheap' });
          await ipc.invoke(hubIpcChannel('set-subagent-override'), 'research', { mode: 'free_then_cheap' });
          break;
        }
        case 'open-login': {
          if (isWorkbuddyProviderId(id)) {
            const isLegacyNonPerSource = id === 'workbuddy' && !shouldUsePerSourceWorkbuddy();
            if (isLegacyNonPerSource) {
              resetWbLoginStatusForSource(activeWorkbuddySourceId());
              wbLoginModalOpen = true;
              renderPopover();
              return;
            }
            const sourceId =
              id === WORKBUDDY_SOURCE_CN || id === WORKBUDDY_SOURCE_INTL
                ? id
                : sourceAttrSource ?? activeWorkbuddySourceId();
            await launchWorkbuddySourceLogin(sourceId);
            return;
          }
          await ipc.invoke(hubIpcChannel('open-provider-login'), id);
          return;
        }
        case 'wb-login-cancel': {
          wbLoginModalOpen = false;
          renderPopover();
          return;
        }
        case 'wb-login-region': {
          const isLegacyRegion =
            !shouldUsePerSourceWorkbuddy() &&
            (selectedProviderId === 'workbuddy' || selectedProviderId === 'workbuddy_cli') &&
            !sourceAttrSource;
          if (isLegacyRegion) {
            const edition = normalizeWorkbuddyEdition(value);
            wbLoginModalOpen = false;
            const targetSource = activeWorkbuddySourceId();
            wbLoginPendingEdition = edition;
            wbLoginPendingEditionBySource = { ...wbLoginPendingEditionBySource, [targetSource]: edition };
            setWbLoginStatusForSource(targetSource, '正在跳转网页登录…', 'pending', 15_000);
            const loginRes = (await ipc.invoke(hubIpcChannel('open-provider-login'), {
              providerId: 'workbuddy',
              edition,
            })) as { ok?: boolean; loggedIn?: boolean; edition?: WorkbuddyEdition; message?: string } | undefined;
            if (loginRes?.loggedIn === true) {
              const resolvedEd = normalizeWorkbuddyEdition(loginRes.edition ?? edition);
              wbLoginPendingEdition = null;
              setWbLoginStatusForSource(
                targetSource,
                `\u2713 WorkBuddy 登录成功（${getWorkbuddyEditionLabel(resolvedEd)}）`,
                'success',
                8000,
              );
              void pullHubState();
              void loadWorkbuddySnapshot(targetSource);
            } else if (loginRes && loginRes.ok === false) {
              setWbLoginStatusForSource(targetSource, loginRes.message || 'WorkBuddy 登录失败', 'error', 6000);
            }
            return;
          }
          const regionValueSource = normalizeHudWorkbuddySourceId(value);
          const targetSource =
            sourceAttrSource ??
            regionValueSource ??
            (normalizeWorkbuddyEdition(value) === 'intl' ? WORKBUDDY_SOURCE_INTL : activeWorkbuddySourceId());
          await launchWorkbuddySourceLogin(targetSource);
          return;
        }
        case 'toggle-provider-disabled': {
          const currentlyDisabled = (snapshot?.state?.disabledProviders ?? []).includes(id);
          await ipc.invoke(hubIpcChannel('set-provider-disabled'), id, !currentlyDisabled);
          break;
        }
        case 'wb-verify':
        case 'wb-logout':
        case 'wb-switch-account': {
          const src = wbSourceFor();
          const action =
            control === 'wb-verify'
              ? 'verify'
              : control === 'wb-logout'
                ? 'logout'
                : 'login';
          const payload =
            action === 'login'
              ? { sourceId: src, forceReauth: true }
              : { sourceId: src };
          try {
            if (action === 'verify') {
              setWbLoginStatusForSource(src, '正在测试连接…', 'pending', 15_000);
            } else if (action === 'login') {
              resetWbLoginStatusForSource(src);
              setWbLoginStatusForSource(src, '正在切换账号…', 'pending', 15_000);
            } else {
              setWbLoginStatusForSource(src, '正在断开登录…', 'pending', 15_000);
            }
            const res = (await ipc.invoke(
              hubIpcChannel('workbuddy-action'),
              action,
              payload,
            )) as
              | (WorkbuddyV2Snapshot & {
                  ok?: boolean;
                  error?: string;
                  message?: string;
                  result?: { error?: string; message?: string };
                })
              | undefined;
            const ok = Boolean(
              res && res.ok !== false && (res as { success?: boolean }).success !== false,
            );
            if (ok) {
              if (!applyWorkbuddyV2Snapshot(src, res)) void loadWorkbuddySnapshot(src);
              if (action === 'verify') {
                setWbLoginStatusForSource(src, '✓ 连接正常', 'success', 6000);
              } else if (action === 'logout') {
                setWbLoginStatusForSource(src, '已断开登录', 'success', 6000);
              } else {
                setWbLoginStatusForSource(src, '✓ 切换账号成功', 'success', 8000);
              }
            } else {
              void loadWorkbuddySnapshot(src);
              const errorText =
                res?.message ||
                res?.error ||
                res?.result?.error ||
                res?.result?.message ||
                '操作失败';
              setWbLoginStatusForSource(src, errorText, 'error', 6000);
            }
            await pullHubState();
            renderPopover();
          } catch (error) {
            const msg =
              error instanceof Error && error.message
                ? error.message
                : String(error || '操作失败');
            setWbLoginStatusForSource(src, msg, 'error', 6000);
          }
          return;
        }
        default:
          return;
      }
      await pullHubState();
    } catch {
      /* hub unavailable — legacy path still works */
    }
  }

  function applySnapshot(next: HubPublicSnapshot | null, background = false): void {
    const nextRev = snapshotRevisionOf(next);
    const currentRev = snapshotRevisionOf(snapshot);
    if (next && next.state && nextRev !== null && currentRev !== null && nextRev < currentRev) {
      // Drop out-of-order stale revisions.
      return;
    }
    snapshot = next && next.state ? next : null;
    invalidateSnapshotDerivedCaches();
    if (snapshot) {
      lastHubStateAt = nowFn();
      subscribeLiveDelta();
      if (nextRev !== null) {
        revisionedHub = true;
        stopBodyMutationObserver();
      }
    }
    const ds = snapshot?.deepseekStats as Partial<Stats> | undefined;
    if (ds && typeof ds === 'object' && ds.session && ds.today) {
      latestStats = ds as Stats;
      statsFreshFromSnapshotAt = nowFn();
    } else {
      statsFreshFromSnapshotAt = 0;
    }
    if (
      snapshot &&
      selectedProviderId !== 'overview' &&
      !snapshot.providers.some(
        (p) => p.id === selectedProviderId || hudProviderIdsMatch(p.id, selectedProviderId),
      ) &&
      !(
        isWorkbuddyProviderId(selectedProviderId) &&
        (snapshot.providers.some((p) => isWorkbuddyProviderId(p.id)) ||
          snapshot.workbuddySources ||
          snapshot.state?.workbuddySources ||
          snapshot.workbuddyQuad ||
          snapshot.workbuddyModels ||
          snapshot.workbuddyActiveSource ||
          snapshot.state?.workbuddy ||
          snapshot.state?.workbuddyActiveSource)
      )
    ) {
      selectedProviderId = primaryProviderId(snapshot);
    }
    const show =
      Boolean(snapshot) ||
      Boolean(latestStats && (latestStats.configured || latestStats.lastRequest || latestStats.balance));
    if (!show) {
      if (badge) removeBadge();
      return;
    }
    ensureBadge();
    const now = nowFn();
    if (!firstSeen) firstSeen = now;
    const renderKey = buildRenderKey(now);
    if (badge && renderKey === lastRenderKey) return;
    renderBadge();
    renderPopover({ background });
    positionBadge();
    lastRenderKey = renderKey;
  }

  function pullHubState(background = false): Promise<void> {
    if (stopped) return Promise.resolve();
    if (hubStateInFlight) return hubStatePromise ?? Promise.resolve();
    hubStateInFlight = true;
    let invokePromise: Promise<any>;
    try {
      invokePromise = ipc.invoke(hubIpcChannel('get-state'));
    } catch {
      hubStateInFlight = false;
      return Promise.resolve();
    }
    const request = Promise.resolve(invokePromise)
      .then((snap: HubPublicSnapshot) => {
        hubStateInFlight = false;
        hubStatePromise = null;
        if (stopped) return;
        if (snap && snap.state) {
          lastHubStateAt = nowFn();
          applySnapshot(snap, background);
        }
      })
      .catch(() => {
        hubStateInFlight = false;
        hubStatePromise = null;
      });
    hubStatePromise = request;
    return request;
  }

  function setSnapshot(next: HubPublicSnapshot | null): void {
    applySnapshot(next, false);
  }

  function clearWbLoginTimerForSource(sourceId: WorkbuddySourceId): void {
    const timer = wbLoginTimers[sourceId];
    if (timer) {
      clearTimeout(timer);
      const next = { ...wbLoginTimers };
      delete next[sourceId];
      wbLoginTimers = next;
    }
    if (sourceId === WORKBUDDY_SOURCE_CN && wbLoginStatusTimer) {
      clearTimeout(wbLoginStatusTimer);
      wbLoginStatusTimer = undefined;
    }
  }

  function resetWbLoginStatusForSource(sourceId: WorkbuddySourceId): void {
    clearWbLoginTimerForSource(sourceId);
    const next = { ...wbLoginStatusBySource };
    delete next[sourceId];
    wbLoginStatusBySource = next;
    if (sourceId === WORKBUDDY_SOURCE_CN) {
      wbLoginStatus = null;
      wbLoginStatusKind = null;
      wbLoginStatusTimer = undefined;
    }
  }

  function setWbLoginStatusForSource(
    sourceId: WorkbuddySourceId,
    text: string | null,
    kind: 'pending' | 'success' | 'error' | null,
    durationMs = 0,
  ): void {
    clearWbLoginTimerForSource(sourceId);
    wbLoginStatusBySource = { ...wbLoginStatusBySource, [sourceId]: { text, kind } };
    if (sourceId === WORKBUDDY_SOURCE_CN) {
      wbLoginStatus = text;
      wbLoginStatusKind = kind;
    }
    if (text && durationMs > 0) {
      const timer = setTimeout(() => {
        const nextTimers = { ...wbLoginTimers };
        delete nextTimers[sourceId];
        wbLoginTimers = nextTimers;
        const nextStatus = { ...wbLoginStatusBySource };
        delete nextStatus[sourceId];
        wbLoginStatusBySource = nextStatus;
        if (sourceId === WORKBUDDY_SOURCE_CN) {
          wbLoginStatus = null;
          wbLoginStatusKind = null;
          wbLoginStatusTimer = undefined;
        }
        if (!stopped) renderPopover();
      }, durationMs);
      wbLoginTimers = { ...wbLoginTimers, [sourceId]: timer };
      if (sourceId === WORKBUDDY_SOURCE_CN) wbLoginStatusTimer = timer;
    }
    if (!stopped) renderPopover();
  }

  function setWbLoginStatus(
    text: string | null,
    kind: 'pending' | 'success' | 'error' | null,
    durationMs = 0,
  ): void {
    setWbLoginStatusForSource(WORKBUDDY_SOURCE_CN, text, kind, durationMs);
  }

  function resolveWorkbuddySourceForFlash(
    event: HubFlashEvent,
    targetProvider?: string,
  ): WorkbuddySourceId {
    const explicit = normalizeHudWorkbuddySourceId((event as { sourceId?: unknown }).sourceId);
    if (explicit) return explicit;
    if (targetProvider === WORKBUDDY_SOURCE_CN || targetProvider === WORKBUDDY_SOURCE_INTL) {
      return targetProvider;
    }
    if (targetProvider && isWorkbuddyProviderId(targetProvider)) {
      if (!shouldUsePerSourceWorkbuddy()) return activeWorkbuddySourceId();
      if (event.edition !== undefined) {
        const ed = normalizeWorkbuddyEdition(event.edition);
        if (ed === 'intl') return WORKBUDDY_SOURCE_INTL;
        if (ed === 'cn') return WORKBUDDY_SOURCE_CN;
      }
      return WORKBUDDY_SOURCE_CN;
    }
    if (event.edition !== undefined) {
      const ed = normalizeWorkbuddyEdition(event.edition);
      if (ed === 'intl') return WORKBUDDY_SOURCE_INTL;
      if (ed === 'cn') return WORKBUDDY_SOURCE_CN;
    }
    return activeWorkbuddySourceId();
  }

  function flash(event: HubFlashEvent): void {
    flashEvent = { ...event, timestamp: event.timestamp ?? nowFn() };
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashTimer = undefined;
      if (stopped) return;
      flashEvent = null;
      renderBadge();
    }, FLASH_DURATION_MS);
    const targetProvider = event.providerId ?? event.provider;
    const isWbFlash = !targetProvider || isWorkbuddyProviderId(targetProvider);
    const applyLoginSuccess = (loginEdition?: WorkbuddyEdition): void => {
      const sourceId = resolveWorkbuddySourceForFlash(event, targetProvider);
      const pendingEd =
        wbLoginPendingEditionBySource[sourceId] ??
        (sourceId === WORKBUDDY_SOURCE_CN ? wbLoginPendingEdition : undefined);
      const resolvedEd = normalizeWorkbuddyEdition(
        event.edition ??
          pendingEd ??
          (sourceId === WORKBUDDY_SOURCE_INTL ? 'intl' : snapshot?.state?.workbuddy?.edition ?? 'cn'),
      );
      const nextPending = { ...wbLoginPendingEditionBySource };
      delete nextPending[sourceId];
      wbLoginPendingEditionBySource = nextPending;
      if (sourceId === WORKBUDDY_SOURCE_CN) wbLoginPendingEdition = null;
      void loginEdition;
      setWbLoginStatusForSource(
        sourceId,
        `\u2713 WorkBuddy 登录成功（${getWorkbuddyEditionLabel(resolvedEd)}）`,
        'success',
        8000,
      );
      void pullHubState();
      void loadWorkbuddySnapshot(sourceId);
    };
    if (event.kind === 'login_success' && isWbFlash) {
      applyLoginSuccess();
    } else if (event.kind === 'login_status' && isWbFlash) {
      const sourceId = resolveWorkbuddySourceForFlash(event, targetProvider);
      if (event.status === 'success') {
        applyLoginSuccess();
      } else if (event.status === 'error') {
        setWbLoginStatusForSource(sourceId, event.message || event.text || 'WorkBuddy 登录失败', 'error', 6000);
      } else if (event.status === 'pending' && (event.message || event.text)) {
        setWbLoginStatusForSource(sourceId, event.message || event.text, 'pending', 15_000);
      }
    }
    renderBadge();
  }

  /* --------------------------- push subscriptions ----------------------- */

  // Electron `ipcRenderer.on(ch, fn)` invokes `fn(event, payload)`, whereas unit
  // test mocks may invoke `fn(payload)` directly. Support both safely.
  const onStatePush = (...args: unknown[]): void => {
    const snap = (args.length >= 2 ? args[1] : args[0]) as HubPublicSnapshot | null | undefined;
    if (snap && typeof snap === 'object' && 'state' in snap) {
      lastHubStateAt = nowFn();
      // Revisioned pushes are background renders so a closed popover is not
      // rebuilt; revision-less legacy fixtures keep their synchronous behavior.
      applySnapshot(snap, isRevisionedSnapshot(snap));
    }
  };
  const onFlashPush = (...args: unknown[]): void => {
    const ev = (args.length >= 2 ? args[1] : args[0]) as HubFlashEvent | null | undefined;
    if (ev && typeof ev === 'object' && 'kind' in ev) flash(ev);
  };
  ipc.on('hub:state', onStatePush);
  ipc.on('hub:flash', onFlashPush);
  ipc.on('deepseek:dump-overlays', dumpOverlays);

  const replaceTrailingAge = (text: string, ageSec: number): string => {
    const match = text.match(/(^| · )(\d+)s$/);
    if (match) {
      if (Number(match[2]) === ageSec) return text;
      const base = text.slice(0, text.length - match[0].length);
      return ageSec > 0 ? `${base}${match[1]}${ageSec}s` : base;
    }
    if (ageSec <= 0) return text;
    return text ? `${text} · ${ageSec}s` : `${ageSec}s`;
  };

  const updateMetaAge = (metaEl: HTMLElement, startedAtMs: number, now: number): void => {
    if (!Number.isFinite(startedAtMs)) return;
    const ageSec = Math.max(0, Math.round((now - startedAtMs) / 1000));
    if (metaEl.childElementCount === 0) {
      const current = metaEl.textContent ?? '';
      const next = replaceTrailingAge(current, ageSec);
      if (next !== current) metaEl.textContent = next;
      return;
    }
    const textNode = Array.from(metaEl.childNodes).find((n) => n.nodeType === 3) as Text | undefined;
    if (!textNode) return;
    const current = textNode.nodeValue ?? '';
    const next = replaceTrailingAge(current, ageSec);
    if (next !== current) textNode.nodeValue = next;
  };

  // v28 T1/T2: lightweight 1s text updates (countdowns + active elapsed ages)
  // without re-rendering badge/popover DOM.
  const updateLiveText = (now: number): void => {
    const snap = snapshot;
    if (!snap || !popover || !popoverRenderedOnce || !popover.classList.contains('agy-ds-pop-open')) {
      return;
    }
    const state = snap.state as
      | {
          cooldowns?: Record<string, { until?: string }>;
          quotas?: Record<string, { cooldownUntil?: string }>;
        }
      | undefined;
    const cooldowns = state?.cooldowns ?? {};
    const quotas = state?.quotas ?? {};
    for (let i = 0; i < cachedProviderRows.length; i++) {
      const leaf = cachedProviderRows[i];
      const until = cooldowns[leaf.id]?.until ?? quotas[leaf.id]?.cooldownUntil;
      if (!until || !isCoolingDown(until, now)) continue;
      writeLeafText(leaf.statusEl, `cooldown ${formatCountdown(until, now)}`.trim());
    }
    for (let i = 0; i < cachedTaskRows.length; i++) {
      const leaf = cachedTaskRows[i];
      if (!leaf.active || !Number.isFinite(leaf.startedAtMs)) continue;
      const ageSec = Math.max(0, Math.round((now - leaf.startedAtMs) / 1000));
      if (ageSec === leaf.lastAgeSec) continue;
      const next = formatMetaWithAge(leaf.ageBase, leaf.ageSep, ageSec) + leaf.ageSuffix;
      if (leaf.metaTarget.nodeType === 3) {
        writeLeafTextNode(leaf.metaTarget as Text, next);
      } else {
        writeLeafText(leaf.metaTarget as HTMLElement, next);
      }
      leaf.lastAgeSec = ageSec;
    }
  };

  const modernUiTick = (now: number): void => {
    if (!snapshot || !badge) return;
    let phase: string | undefined;
    let settledSeq: string | null = null;
    try {
      const visual = getResolvedVisualState(now);
      phase = visual?.phase;
      settledSeq = visual && typeof visual.settledSeq === 'number' ? String(visual.settledSeq) : null;
    } catch {
      phase = undefined;
    }
    const capsule = capsuleCache?.capsule ?? badge.querySelector<HTMLElement>('.ag-capsule');
    const currentPhase = capsule?.getAttribute('data-state') ?? null;
    const currentSettled = capsule?.getAttribute('data-settled-seq') ?? null;
    const cooldownSig = getActiveCooldownSignature(now);
    const cooldownChanged = cooldownSig !== activeCooldownKeyLast;
    const phaseChanged = phase !== undefined && currentPhase !== null && phase !== currentPhase;
    const settledChanged = phase === 'settled' && settledSeq !== null && currentSettled !== settledSeq;
    if (phaseChanged || settledChanged || cooldownChanged) {
      renderBadge();
      if (popover && popover.classList.contains('agy-ds-pop-open')) renderPopover();
      return;
    }
    updateLiveText(now);
  };

  const LIVE_REFRESH_OPEN_MS = 1000;
  const LIVE_REFRESH_CLOSED_MS = 5000;

  // Live tick: revisioned push mode only patches time-dependent text locally
  // and uses low-frequency fallback pulls; revision-less legacy snapshots keep
  // the v27 polling cadence.
  liveRefreshTimer = setInterval(() => {
    if (stopped || doc.hidden) return;
    const now = nowFn();
    const open = Boolean(popover?.classList.contains('agy-ds-pop-open'));
    if (revisionedHub) {
      if (!windowFocused) return;
      modernUiTick(now);
      const fallbackMs = open ? MODERN_FALLBACK_OPEN_MS : MODERN_FALLBACK_CLOSED_MS;
      if (now - lastHubStateAt >= fallbackMs) {
        lastHubStateAt = now;
        void pullHubState(true);
        poll(true);
      }
      if (open) lastLiveRefreshAt = now;
      return;
    }
    const anyCooldown = hasActiveCooldown(now);
    if (anyCooldown || cooldownActiveLast) {
      renderBadge();
      if (open) renderPopover();
    }
    cooldownActiveLast = anyCooldown;
    if (open) {
      lastLiveRefreshAt = now;
      void pullHubState(true);
      poll(true);
      return;
    }
    if (now - lastLiveRefreshAt >= LIVE_REFRESH_CLOSED_MS) {
      lastLiveRefreshAt = now;
      void pullHubState(true);
      poll(true);
    }
  }, LIVE_REFRESH_OPEN_MS);

  /* ------------------------------ overlays ------------------------------ */

  function dumpOverlays(): void {
    try {
      const composer = findComposer();
      const composerRect = composer?.getBoundingClientRect() ?? null;
      const vw = win.innerWidth;
      const vh = win.innerHeight;
      const badgeRect = badge?.getBoundingClientRect() ?? null;
      const overlays: unknown[] = [];
      for (const el of Array.from(doc.querySelectorAll<HTMLElement>('body *'))) {
        const cs = getComputedStyleFn(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 40 || rect.height < 16) continue;
        const z = parseInt(cs.zIndex || '0', 10);
        const cls = typeof el.className === 'string' ? (el.className as string).slice(0, 160) : '';
        overlays.push({
          tag: el.tagName.toLowerCase(),
          id: el.id || undefined,
          role: el.getAttribute('role') || undefined,
          cls,
          position: cs.position,
          zIndex: z,
          rect: {
            top: Math.round(rect.top),
            left: Math.round(rect.left),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            bottom: Math.round(rect.bottom),
            right: Math.round(rect.right),
          },
        });
      }
      overlays.sort((a, b) => (b as { zIndex: number }).zIndex - (a as { zIndex: number }).zIndex);
      ipc.send(
        'deepseek:overlays-result',
        JSON.stringify({
          at: nowFn(),
          viewport: { vw, vh },
          composer: composerRect
            ? {
                top: Math.round(composerRect.top),
                left: Math.round(composerRect.left),
                width: Math.round(composerRect.width),
                height: Math.round(composerRect.height),
                bottom: Math.round(composerRect.bottom),
              }
            : null,
          badge: badgeRect
            ? {
                top: Math.round(badgeRect.top),
                left: Math.round(badgeRect.left),
                width: Math.round(badgeRect.width),
                height: Math.round(badgeRect.height),
                bottom: Math.round(badgeRect.bottom),
              }
            : null,
          count: overlays.length,
          overlays,
        }),
      );
    } catch (error) {
      ipc.send('deepseek:overlays-result', JSON.stringify({ error: String(error) }));
    }
  }

  /* ------------------------------ lifecycle ----------------------------- */

  // Initial paint: legacy stats path always; hub state is fetched once and
  // then kept fresh by pushes plus the 1s live refresh loop.
  poll();
  void pullHubState();

  const destroy = (): void => {
    stopped = true;
    unsubscribeLiveDelta();
    if (liveRefreshTimer) clearInterval(liveRefreshTimer);
    liveRefreshTimer = undefined;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = undefined;
    if (wbLoginStatusTimer) clearTimeout(wbLoginStatusTimer);
    wbLoginStatusTimer = undefined;
    for (const timerKey of Object.keys(wbLoginTimers) as WorkbuddySourceId[]) {
      const timer = wbLoginTimers[timerKey];
      if (timer) clearTimeout(timer);
    }
    wbLoginTimers = {};
    wbLoginStatusBySource = {};
    wbLoginPendingEditionBySource = {};
    wbLoginStatus = null;
    wbLoginStatusKind = null;
    wbLoginPendingEdition = null;
    wbLoginModalOpen = false;
    wbModelDropdownOpen = false;
    wbEditingModelId = null;
    workbuddySnapshot = null;
    workbuddySnapshots = {};
    if (observerTimer) clearTimeout(observerTimer);
    observerTimer = undefined;
    if (themeTimer) clearTimeout(themeTimer);
    themeTimer = undefined;
    if (trackerTimer) clearInterval(trackerTimer);
    trackerTimer = undefined;
    try {
      rootAbort?.abort();
    } catch {
      /* ignore abort errors */
    }
    rootAbort = null;
    ipc.removeListener?.('hub:state', onStatePush);
    ipc.removeListener?.('hub:flash', onFlashPush);
    ipc.removeListener?.('deepseek:dump-overlays', dumpOverlays);
    removeBadge();
    snapshot = null;
    latestStats = null;
    flashEvent = null;
    lastLiveDeltaRevision = 0;
    capsuleCache = null;
    mountedShell = null;
    lastPopoverStructureSig = '';
    liveMotionAttachDirty = false;
    clearPopoverLeafCaches();
    invalidateSnapshotDerivedCaches();
    revisionedHub = false;
    lastHubStateAt = 0;
    lastResumeRefreshAt = 0;
    lastRenderKey = '';
    lastThemeSampleKey = '';
    currentTheme = 'light';
    firstSeen = 0;
    lastRequestKey = '';
    lastAutoRefresh = 0;
    cooldownActiveLast = false;
  };

  rootAbort = AbortControllerCtor ? new AbortControllerCtor() : null;
  if (rootAbort) {
    win.addEventListener('pagehide', destroy, { once: true, signal: rootAbort.signal });
  } else {
    win.addEventListener('pagehide', destroy, { once: true });
  }

  return {
    setStats: (stats) => render(stats),
    setSnapshot,
    flash,
    loadSubagentConfig,
    poll,
    destroy,
    get badge() {
      return badge;
    },
    get popover() {
      return popover;
    },
    get diagnostics() {
      return {
        positionBadgeCalls,
        renderBadgeCalls,
        renderPopoverCalls,
        iconUrls: iconHydrator.urls.size,
        iconAttempted: iconHydrator.attemptedCount,
        iconInFlight: iconHydrator.inFlightCount,
        liveDeltaApplied,
        leafWrites,
        popoverHtmlBuilds,
        animationFrames: liveMotion ? liveMotion.diagnostics.framesRendered : lastAnimationFrames,
        animationPausedReason: liveMotion
          ? liveMotion.diagnostics.pausedReason
          : lastLiveMotionPausedReason,
      };
    },
  };
}

function patchMountedKeystone(oldEl: HTMLElement, freshEl: HTMLElement): void {
  const nextClass = freshEl.getAttribute('class') || '';
  if ((oldEl.getAttribute('class') || '') !== nextClass) {
    oldEl.setAttribute('class', nextClass);
  }
  for (const attr of [
    'data-running',
    'data-locked',
    'data-anomaly',
    'data-phase',
    'data-concurrency',
  ]) {
    const value = freshEl.getAttribute(attr);
    if (value === null) {
      if (oldEl.hasAttribute(attr)) oldEl.removeAttribute(attr);
    } else if (oldEl.getAttribute(attr) !== value) {
      oldEl.setAttribute(attr, value);
    }
  }
  const oldDots = oldEl.querySelector<HTMLElement>('.hub-dots');
  const freshDots = freshEl.querySelector<HTMLElement>('.hub-dots');
  if (freshDots) {
    if (!oldDots) {
      const mount =
        oldEl.querySelector<HTMLElement>('.agy-hub-keystone-shape') ||
        oldEl.querySelector<HTMLElement>('.orb-core') ||
        oldEl;
      mount.appendChild(freshDots);
    } else {
      const nextCount = freshDots.getAttribute('data-count') || '';
      if (
        oldDots.getAttribute('data-count') !== nextCount ||
        oldDots.childElementCount !== freshDots.childElementCount
      ) {
        oldDots.setAttribute('data-count', nextCount);
        oldDots.innerHTML = freshDots.innerHTML;
      }
    }
  } else if (oldDots) {
    oldDots.remove();
  }
  const oldPill = oldEl.querySelector<HTMLElement>('.agy-hub-err-pill');
  const freshPill = freshEl.querySelector<HTMLElement>('.agy-hub-err-pill');
  if (freshPill) {
    if (!oldPill) {
      oldEl.appendChild(freshPill);
    } else if (oldPill.outerHTML !== freshPill.outerHTML) {
      oldPill.replaceWith(freshPill);
    }
  } else if (oldPill) {
    oldPill.remove();
  }
  const oldGlyph = oldEl.querySelector<HTMLElement>('.hub-glyph');
  const freshGlyph = freshEl.querySelector<HTMLElement>('.hub-glyph');
  if (oldGlyph && freshGlyph) {
    const oldSrc = oldGlyph.querySelector('img.agy-hub-icon-img')?.getAttribute('src') || '';
    const freshSrc = freshGlyph.querySelector('img.agy-hub-icon-img')?.getAttribute('src') || '';
    if (oldSrc !== freshSrc) {
      oldGlyph.innerHTML = freshGlyph.innerHTML;
    }
  }
}

function stableClassSignature(el: Element): string {
  const raw = el.getAttribute('class') || '';
  const out: string[] = [];
  for (const token of raw.split(/\s+/)) {
    if (!token) continue;
    if (
      token === 'agy-hub-active' ||
      token === 'agy-hub-cooldown' ||
      token === 'agy-hub-open' ||
      token === 'agy-hub-done'
    ) {
      continue;
    }
    const idx = token.indexOf('--');
    const base = idx > 0 ? token.slice(0, idx) : token;
    if (!out.includes(base)) out.push(base);
  }
  out.sort();
  return out.join('.');
}

function elementMatchKey(el: Element): string {
  const tag = el.tagName;
  const id = el.getAttribute('id');
  if (id) return `${tag}#${id}`;
  const control = el.getAttribute('data-agy-hub-control');
  if (control) {
    const input = el.getAttribute('data-agy-hub-input') ?? '';
    const value = el.getAttribute('data-agy-hub-value') ?? '';
    const provider = el.getAttribute('data-agy-hub-provider') ?? '';
    const providerId = el.getAttribute('data-agy-hub-provider-id') ?? '';
    const source = el.getAttribute('data-agy-hub-source-id') ?? '';
    const edition = el.getAttribute('data-agy-hub-edition') ?? '';
    return `${tag}|c:${control}|i:${input}|v:${value}|p:${provider}|pid:${providerId}|s:${source}|e:${edition}`;
  }
  const input = el.getAttribute('data-agy-hub-input');
  if (input)
    return `${tag}|i:${input}|p:${el.getAttribute('data-agy-hub-provider') ?? ''}|s:${el.getAttribute('data-agy-hub-source-id') ?? ''}`;
  const legacy = el.getAttribute('data-agy-ds-control');
  if (legacy) return `${tag}|ds:${legacy}`;
  const modelId = el.getAttribute('data-agy-wb-model-id');
  if (modelId)
    return `${tag}|wm:${modelId}|s:${el.getAttribute('data-agy-hub-source-id') ?? ''}`;
  const card = el.getAttribute('data-agy-hub-card');
  if (card) return `${tag}|card:${card}`;
  const loginModal = el.getAttribute('data-agy-wb-login-modal');
  if (loginModal) return `${tag}|wlm:${loginModal}`;
  const iconId = el.getAttribute('data-agy-icon-id');
  if (iconId) {
    return `${tag}|icon:${iconId}|${el.getAttribute('data-agy-icon-endpoint') ?? ''}`;
  }
  if (tag === 'LABEL') {
    const field = el.querySelector(
      '[data-agy-hub-input], [data-agy-hub-control], [data-agy-ds-control]',
    );
    if (field) return `LABEL|field:${elementMatchKey(field)}`;
  }
  const provider = el.getAttribute('data-agy-hub-provider');
  const cls = stableClassSignature(el);
  if (provider || cls) return `${tag}|p:${provider ?? ''}|cls:${cls}`;
  return tag;
}

function canMatchDomNodes(oldNode: Node, freshNode: Node): boolean {
  if (oldNode.nodeType !== freshNode.nodeType) return false;
  if (oldNode.nodeType === 3 || oldNode.nodeType === 8) return true;
  if (oldNode.nodeType !== 1) return false;
  const oldEl = oldNode as Element;
  const freshEl = freshNode as Element;
  if (oldEl.tagName !== freshEl.tagName) return false;
  return elementMatchKey(oldEl) === elementMatchKey(freshEl);
}

function syncAttributesFromFresh(oldEl: Element, freshEl: Element): void {
  const isInputLike = oldEl.tagName === 'INPUT' || oldEl.tagName === 'TEXTAREA';
  const isDetails = oldEl.tagName === 'DETAILS';
  for (const attr of Array.from(freshEl.attributes)) {
    const name = attr.name;
    if (isInputLike && name === 'value') continue;
    if (oldEl.getAttribute(name) !== attr.value) oldEl.setAttribute(name, attr.value);
  }
  for (const attr of Array.from(oldEl.attributes)) {
    const name = attr.name;
    if (isInputLike && name === 'value') continue;
    if (isDetails && name === 'open' && !freshEl.hasAttribute('open')) continue;
    if (!freshEl.hasAttribute(name)) oldEl.removeAttribute(name);
  }
}

function patchInputElement(
  oldEl: HTMLInputElement,
  freshEl: HTMLInputElement,
  isActive: boolean,
  resetDirty: boolean,
): void {
  const oldAttr = oldEl.getAttribute('value');
  const freshAttr = freshEl.getAttribute('value');
  const oldProp = oldEl.value;
  syncAttributesFromFresh(oldEl, freshEl);
  const type = (freshEl.getAttribute('type') || oldEl.getAttribute('type') || 'text').toLowerCase();
  if (type === 'checkbox' || type === 'radio') {
    if (freshAttr === null) {
      if (oldAttr !== null) oldEl.removeAttribute('value');
    } else if (oldAttr !== freshAttr) {
      oldEl.setAttribute('value', freshAttr);
    }
    const freshChecked = freshEl.hasAttribute('checked');
    if (!isActive && oldEl.checked !== freshChecked) oldEl.checked = freshChecked;
    return;
  }
  if (freshAttr === null) {
    if (oldAttr !== null) oldEl.removeAttribute('value');
  } else if (oldAttr !== freshAttr) {
    oldEl.setAttribute('value', freshAttr);
  }
  if (isActive) return;
  if (resetDirty) {
    const nextValue = freshAttr ?? '';
    if (oldEl.value !== nextValue) oldEl.value = nextValue;
    return;
  }
  if ((freshAttr ?? '') !== (oldAttr ?? '') && oldProp === (oldAttr ?? '')) {
    oldEl.value = freshAttr ?? '';
  }
}

function patchDomNode(
  oldNode: Node,
  freshNode: Node,
  activeEl: Element | null,
  resetUnfocusedInputs: boolean,
): void {
  if (oldNode.nodeType === 3 || oldNode.nodeType === 8) {
    if (oldNode.nodeValue !== freshNode.nodeValue) oldNode.nodeValue = freshNode.nodeValue;
    return;
  }
  if (oldNode.nodeType !== 1 || freshNode.nodeType !== 1) return;
  const oldEl = oldNode as Element;
  const freshEl = freshNode as Element;
  const tag = oldEl.tagName;
  if (tag === 'INPUT') {
    patchInputElement(
      oldEl as HTMLInputElement,
      freshEl as HTMLInputElement,
      activeEl === oldEl,
      resetUnfocusedInputs,
    );
    return;
  }
  if (tag === 'TEXTAREA') {
    const oldArea = oldEl as HTMLTextAreaElement;
    const freshArea = freshEl as HTMLTextAreaElement;
    const oldProp = oldArea.value;
    const oldDefault = oldArea.textContent ?? '';
    const freshDefault = freshArea.textContent ?? '';
    syncAttributesFromFresh(oldEl, freshEl);
    morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
    if (activeEl !== oldEl) {
      if (resetUnfocusedInputs) {
        if (oldArea.value !== freshDefault) oldArea.value = freshDefault;
      } else if (freshDefault !== oldDefault && oldProp === oldDefault) {
        oldArea.value = freshDefault;
      }
    }
    return;
  }
  if (tag === 'SELECT') {
    const oldSelect = oldEl as HTMLSelectElement;
    const freshSelect = freshEl as HTMLSelectElement;
    const isActive = activeEl === oldEl;
    const prevValue = oldSelect.value;
    syncAttributesFromFresh(oldEl, freshEl);
    morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
    if (isActive) {
      if (oldSelect.value !== prevValue) oldSelect.value = prevValue;
      return;
    }
    const freshOptions = Array.from(freshSelect.querySelectorAll('option'));
    const selected =
      freshOptions.find((option) => option.hasAttribute('selected')) || freshOptions[0];
    const desired = selected ? selected.getAttribute('value') ?? selected.textContent ?? '' : '';
    if (oldSelect.value !== desired) oldSelect.value = desired;
    return;
  }
  if (tag === 'DETAILS') {
    const wasOpen = (oldEl as HTMLDetailsElement).open;
    syncAttributesFromFresh(oldEl, freshEl);
    morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
    if (wasOpen && !freshEl.hasAttribute('open')) (oldEl as HTMLDetailsElement).open = true;
    return;
  }
  syncAttributesFromFresh(oldEl, freshEl);
  morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
}

function morphChildren(
  oldParent: Node,
  freshParent: Node,
  activeEl: Element | null,
  resetUnfocusedInputs = false,
): void {
  const oldChildren = Array.from(oldParent.childNodes);
  const freshChildren = Array.from(freshParent.childNodes);
  const used = new Array<boolean>(oldChildren.length).fill(false);
  const desired: Node[] = [];
  for (let index = 0; index < freshChildren.length; index++) {
    const freshNode = freshChildren[index];
    let matchIndex = -1;
    if (
      index < oldChildren.length &&
      !used[index] &&
      canMatchDomNodes(oldChildren[index], freshNode)
    ) {
      matchIndex = index;
    } else {
      for (let candidate = 0; candidate < oldChildren.length; candidate++) {
        if (used[candidate]) continue;
        if (canMatchDomNodes(oldChildren[candidate], freshNode)) {
          matchIndex = candidate;
          break;
        }
      }
    }
    if (matchIndex !== -1) {
      used[matchIndex] = true;
      patchDomNode(oldChildren[matchIndex], freshNode, activeEl, resetUnfocusedInputs);
      desired.push(oldChildren[matchIndex]);
    } else {
      desired.push(freshNode);
    }
  }
  for (let index = 0; index < oldChildren.length; index++) {
    if (!used[index]) oldParent.removeChild(oldChildren[index]);
  }
  const desiredSet = new Set<Node>(desired);
  for (const child of Array.from(oldParent.childNodes)) {
    if (!desiredSet.has(child)) oldParent.removeChild(child);
  }
  let next: Node | null = oldParent.firstChild;
  for (const node of desired) {
    if (node === next) {
      next = next.nextSibling;
    } else {
      oldParent.insertBefore(node, next);
    }
  }
  while (next) {
    const after = next.nextSibling;
    oldParent.removeChild(next);
    next = after;
  }
}

function patchMountedDock(
  existingDock: HTMLElement,
  existingKeystone: HTMLElement,
  freshDock: HTMLElement,
  freshKeystone: HTMLElement,
  activeEl: Element | null,
): void {
  syncAttributesFromFresh(existingDock, freshDock);
  patchMountedKeystone(existingKeystone, freshKeystone);
  const pools = new Map<string, HTMLElement[]>();
  for (const child of Array.from(existingDock.children)) {
    if (child === existingKeystone) continue;
    const childEl = child as HTMLElement;
    const key = elementMatchKey(childEl);
    const list = pools.get(key);
    if (list) list.push(childEl);
    else pools.set(key, [childEl]);
  }
  const desired: Node[] = [existingKeystone];
  for (const freshChild of Array.from(freshDock.children)) {
    if (freshChild === freshKeystone) continue;
    const key = elementMatchKey(freshChild);
    const pool = pools.get(key);
    const match = pool && pool.length > 0 ? pool.shift()! : null;
    if (match && match.tagName === freshChild.tagName) {
      patchDomNode(match, freshChild, activeEl, false);
      desired.push(match);
    } else {
      desired.push(freshChild);
    }
  }
  const desiredSet = new Set<Node>(desired);
  for (const child of Array.from(existingDock.childNodes)) {
    if (!desiredSet.has(child)) existingDock.removeChild(child);
  }
  let next: Node | null = existingDock.firstChild;
  for (const node of desired) {
    if (node === next) {
      next = next.nextSibling;
    } else {
      existingDock.insertBefore(node, next);
    }
  }
  while (next) {
    const after = next.nextSibling;
    existingDock.removeChild(next);
    next = after;
  }
}
