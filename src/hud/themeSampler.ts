/**
 * Contract UI v2 §1 — Antigravity-native theme sampling (v28 cached/prioritized).
 *
 * Reads root/body `--vscode-*` CSS variables and explicit `data-theme` markers
 * first so the common path costs only two `getComputedStyle` calls. If those
 * are absent it checks the body/root background and then walks at most
 * MAX_ANCESTOR_DEPTH ancestors from the composer. Results are cached per
 * document keyed by the attributes that can change the host theme; unchanged
 * host attributes return the cached value without re-sampling.
 */

export interface SampledTheme {
  mode: 'light' | 'dark';
  panelBg?: string;
  surfaceBg?: string;
  border?: string;
  text?: string;
  muted?: string;
  accent?: string;
}

type GetStyle = (el: Element) => CSSStyleDeclaration;

const MAX_ANCESTOR_DEPTH = 16;

interface CachedSample {
  key: string;
  sampled: SampledTheme;
}

const sampleCache = new WeakMap<Document, CachedSample>();

function parseColor(raw: string | null | undefined): { r: number; g: number; b: number; a: number } | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === 'transparent') return null;
  let m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/.exec(s);
  if (m) {
    return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  }
  m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    let hex = m[1];
    if (hex.length === 3 || hex.length === 4) hex = hex.split('').map((c) => c + c).join('');
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  return null;
}

function luminance(c: { r: number; g: number; b: number }): number {
  return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
}

function readVar(style: CSSStyleDeclaration | null, name: string): string | undefined {
  if (!style) return undefined;
  const v = style.getPropertyValue(name);
  return v && v.trim() ? v.trim() : undefined;
}

function elementSig(el: Element | null): string {
  if (!el) return '-';
  return `${el.tagName}#${el.getAttribute('id') || ''}.${el.getAttribute('class') || ''}|${el.getAttribute('style') || ''}|${el.getAttribute('data-theme') || ''}|${el.getAttribute('data-color-scheme') || ''}|${el.getAttribute('data-mode') || ''}`;
}

function ancestrySig(composer: Element | null): string {
  if (!composer) return '-';
  let out = '';
  let el: Element | null = composer;
  let depth = 0;
  while (el && depth < MAX_ANCESTOR_DEPTH) {
    out += `${elementSig(el)}>`;
    el = el.parentElement;
    depth += 1;
  }
  return out;
}

function readExplicitMode(el: Element | null): 'light' | 'dark' | undefined {
  if (!el) return undefined;
  const raw =
    el.getAttribute('data-theme') ||
    el.getAttribute('data-color-scheme') ||
    el.getAttribute('data-mode') ||
    '';
  const v = raw.trim().toLowerCase();
  if (!v) return undefined;
  if (v.includes('dark')) return 'dark';
  if (v.includes('light')) return 'light';
  return undefined;
}

/**
 * Sample the host IDE theme. Shows an explicit `data-theme` / root+body
 * `--vscode-*` variables / body background fast path, and only falls back to a
 * bounded composer ancestor walk when no other signal exists.
 */
export function sampleAntigravityTheme(
  doc: Document,
  win: Window,
  composer: Element | null,
  getComputedStyleFn: GetStyle,
): SampledTheme {
  const root = doc.documentElement;
  const body = doc.body;

  let mqMatches = false;
  try {
    const mq = win && typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-color-scheme: dark)') : null;
    mqMatches = Boolean(mq && mq.matches);
  } catch {
    mqMatches = false;
  }

  const cacheKey = `${elementSig(root)}||${elementSig(body)}||${ancestrySig(composer)}||${mqMatches ? 'dark' : 'light'}`;
  const cached = sampleCache.get(doc);
  if (cached && cached.key === cacheKey) {
    return { ...cached.sampled };
  }

  const rootStyle = root ? getComputedStyleFn(root) : null;
  const bodyStyle = body ? getComputedStyleFn(body) : null;

  const editorBg = readVar(rootStyle, '--vscode-editor-background') || readVar(bodyStyle, '--vscode-editor-background');
  const sideBg = readVar(rootStyle, '--vscode-sideBar-background') || readVar(bodyStyle, '--vscode-sideBar-background');
  const fg = readVar(rootStyle, '--vscode-foreground') || readVar(bodyStyle, '--vscode-foreground');
  const border = readVar(rootStyle, '--vscode-widget-border') || readVar(bodyStyle, '--vscode-widget-border');
  const accent = readVar(rootStyle, '--vscode-focusBorder') || readVar(bodyStyle, '--vscode-focusBorder');

  const explicitMode = readExplicitMode(root) || readExplicitMode(body);
  const hasVarColors = Boolean(parseColor(editorBg) || parseColor(sideBg));

  let opaqueBg: string | undefined;
  const bodyBg = bodyStyle?.backgroundColor;
  const bodyBgParsed = parseColor(bodyBg);
  if (bodyBgParsed && bodyBgParsed.a > 0.5) {
    opaqueBg = bodyBg;
  } else {
    const rootBg = rootStyle?.backgroundColor;
    const rootBgParsed = parseColor(rootBg);
    if (rootBgParsed && rootBgParsed.a > 0.5) {
      opaqueBg = rootBg;
    }
  }

  // Only walk the composer ancestor chain when no explicit theme, no VSCode
  // CSS variables, and no opaque body/root background were found.
  if (!opaqueBg && !hasVarColors && !explicitMode && composer) {
    let el: Element | null = composer;
    let depth = 0;
    while (el && depth < MAX_ANCESTOR_DEPTH) {
      let style: CSSStyleDeclaration | null;
      if (el === body && bodyStyle) style = bodyStyle;
      else if (el === root && rootStyle) style = rootStyle;
      else style = getComputedStyleFn(el);
      const bg = style?.backgroundColor;
      const parsed = parseColor(bg);
      if (parsed && parsed.a > 0.5) {
        opaqueBg = bg;
        break;
      }
      el = el.parentElement;
      depth += 1;
    }
  }

  let mode: 'light' | 'dark';
  if (explicitMode) {
    mode = explicitMode;
  } else {
    const modeSource = parseColor(opaqueBg) || parseColor(editorBg) || parseColor(sideBg);
    if (modeSource) {
      mode = luminance(modeSource) < 128 ? 'dark' : 'light';
    } else {
      mode = mqMatches ? 'dark' : 'light';
    }
  }

  const isDark = mode === 'dark';
  const panelBg = opaqueBg || editorBg || sideBg || (isDark ? '#18181b' : '#ffffff');
  const surfaceBg = sideBg || editorBg || (isDark ? '#252526' : '#f3f3f3');
  const text = fg || (isDark ? '#f4f4f5' : '#18181b');
  const muted = isDark ? '#a1a1aa' : '#52525b';

  const sampled: SampledTheme = {
    mode,
    panelBg,
    surfaceBg,
    border: border || (isDark ? 'rgba(255,255,255,0.16)' : 'rgba(24,24,27,0.14)'),
    text,
    muted,
    accent: accent || (isDark ? '#54a8ff' : '#0066ff'),
  };
  sampleCache.set(doc, { key: cacheKey, sampled });
  return { ...sampled };
}

/** Apply the sampled theme to HUD elements via `data-agy-theme` + CSS vars. */
export function applySampledTheme(elements: Array<HTMLElement | null>, sampled: SampledTheme): void {
  for (const el of elements) {
    if (!el || !el.style) continue;
    if (el.getAttribute('data-agy-theme') !== sampled.mode) {
      el.setAttribute('data-agy-theme', sampled.mode);
    }
    const set = (name: string, value: string | undefined): void => {
      if (!value) return;
      if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
    };
    set('--agy-panel-bg', sampled.panelBg);
    set('--agy-surface-bg', sampled.surfaceBg);
    set('--agy-border', sampled.border);
    set('--agy-text', sampled.text);
    set('--agy-muted', sampled.muted);
    set('--agy-accent', sampled.accent);
  }
}
