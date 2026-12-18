import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import { HUD_CSS } from '../hud/styles';
import {
  createIconHydrator,
  ICON_HYDRATOR_MAX_URLS,
  type IconHydratorIpc,
} from '../hud/iconHydrator';

/* ------------------------------------------------------------------ */
/* Minimal CSS cascade evaluator for regression assertions            */
/* ------------------------------------------------------------------ */

interface CssDecl {
  prop: string;
  value: string;
  important: boolean;
}

interface CssRule {
  selector: string;
  decls: CssDecl[];
  order: number;
  media: string | null;
  specificity: [number, number, number];
}

interface StyleNode {
  tag: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  parent?: StyleNode;
}

function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === sep && depth === 0) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function calcSpecificity(selector: string): [number, number, number] {
  let a = 0;
  let b = 0;
  let c = 0;
  let s = selector;
  s = s.replace(/:not\(([^()]*)\)/g, (_match, inner: string) => {
    const [ia, ib, ic] = calcSpecificity(inner);
    a += ia;
    b += ib;
    c += ic;
    return '';
  });
  s = s.replace(/::(?:before|after)/g, () => {
    c += 1;
    return '';
  });
  a += (s.match(/#[A-Za-z0-9_-]+/g) ?? []).length;
  b += (s.match(/\.[A-Za-z0-9_-]+/g) ?? []).length;
  b += (s.match(/\[[^\]]+\]/g) ?? []).length;
  const cleaned = s.replace(/#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|\[[^\]]+\]/g, ' ');
  for (const part of cleaned.split(/\s+/)) {
    if (/^[a-zA-Z][A-Za-z0-9-]*$/.test(part)) c += 1;
  }
  return [a, b, c];
}

function parseDeclarations(body: string): CssDecl[] {
  const decls: CssDecl[] = [];
  for (const raw of splitTopLevel(body, ';')) {
    const part = raw.trim();
    if (!part) continue;
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    let value = part.slice(colon + 1).trim();
    let important = false;
    if (/!important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!important\s*$/i, '').trim();
    }
    decls.push({ prop, value, important });
  }
  return decls;
}

function parseCss(css: string): CssRule[] {
  const rules: CssRule[] = [];
  let order = 0;
  function scan(text: string, media: string | null) {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open === -1) break;
      const prelude = text
        .slice(i, open)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .trim();
      if (!prelude) {
        i = open + 1;
        continue;
      }
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (prelude.startsWith('@keyframes')) {
        // keyframe blocks are asserted separately on raw CSS.
      } else if (prelude.startsWith('@media')) {
        const cond = media ? `${media} and ${prelude}` : prelude;
        scan(body, cond);
      } else {
        const decls = parseDeclarations(body);
        if (decls.length > 0) {
          for (const rawSelector of splitTopLevel(prelude, ',')) {
            const selector = rawSelector.trim();
            if (!selector) continue;
            rules.push({
              selector,
              decls,
              order: order++,
              media,
              specificity: calcSpecificity(selector),
            });
          }
        }
      }
      i = j;
    }
  }
  scan(css, null);
  return rules;
}

function splitDescendant(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (/\s/.test(ch) && depth === 0) {
      const part = selector.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = selector.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function matchesCompound(compound: string, node: StyleNode): boolean {
  const attrs = node.attrs ?? {};
  const classes = new Set(node.classes ?? []);
  let rest = compound.trim();
  if (!rest) return false;
  if (rest.startsWith('*')) rest = rest.slice(1);
  while (rest.length > 0) {
    let m: RegExpExecArray | null;
    if ((m = /^([a-zA-Z][A-Za-z0-9-]*)/.exec(rest))) {
      if (node.tag.toLowerCase() !== m[1].toLowerCase()) return false;
      rest = rest.slice(m[0].length);
    } else if ((m = /^#([A-Za-z0-9_-]+)/.exec(rest))) {
      if (node.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if ((m = /^\.([A-Za-z0-9_-]+)/.exec(rest))) {
      if (!classes.has(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if ((m = /^\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/.exec(rest))) {
      const key = m[1];
      if (!(key in attrs)) return false;
      if (m[2] !== undefined && attrs[key] !== m[2]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(':not(')) {
      let depth = 0;
      let end = -1;
      for (let i = rest.indexOf('('); i < rest.length; i++) {
        if (rest[i] === '(') depth++;
        else if (rest[i] === ')') {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end === -1) return false;
      const inner = rest.slice(5, end);
      if (matchesCompound(inner, node)) return false;
      rest = rest.slice(end + 1);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(selector: string, node: StyleNode, pseudo?: string): boolean {
  let foundPseudo: string | undefined;
  const stripped = selector.replace(/::(before|after)$/, (_match, p: string) => {
    foundPseudo = p;
    return '';
  });
  if ((foundPseudo ?? undefined) !== (pseudo ?? undefined)) return false;
  const chunks = splitDescendant(stripped);
  if (chunks.length === 0) return false;
  if (!matchesCompound(chunks[chunks.length - 1], node)) return false;
  let ancestor = node.parent;
  for (let i = chunks.length - 2; i >= 0; i--) {
    let matched = false;
    while (ancestor) {
      if (matchesCompound(chunks[i], ancestor)) {
        matched = true;
        ancestor = ancestor.parent;
        break;
      }
      ancestor = ancestor.parent;
    }
    if (!matched) return false;
  }
  return true;
}

function compareSpecificity(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function computeStyle(
  rules: CssRule[],
  node: StyleNode,
  ctx: { pseudo?: string; reducedMotion?: boolean } = {},
): Record<string, string> {
  const winners = new Map<
    string,
    { value: string; important: boolean; specificity: [number, number, number]; order: number }
  >();
  for (const rule of rules) {
    if (rule.media) {
      if (!(ctx.reducedMotion && /prefers-reduced-motion:\s*reduce/i.test(rule.media))) continue;
    }
    if (!matchesSelector(rule.selector, node, ctx.pseudo)) continue;
    for (const decl of rule.decls) {
      const prev = winners.get(decl.prop);
      let wins = false;
      if (!prev) wins = true;
      else if (decl.important !== prev.important) wins = decl.important;
      else {
        const cmp = compareSpecificity(rule.specificity, prev.specificity);
        if (cmp > 0) wins = true;
        else if (cmp === 0 && rule.order >= prev.order) wins = true;
      }
      if (wins) {
        winners.set(decl.prop, {
          value: decl.value,
          important: decl.important,
          specificity: rule.specificity,
          order: rule.order,
        });
      }
    }
  }
  const out: Record<string, string> = {};
  for (const [prop, win] of winners) out[prop] = win.value;
  return out;
}

const CSS_RULES = parseCss(HUD_CSS);

function node(
  tag: string,
  opts: { id?: string; classes?: string[]; attrs?: Record<string, string>; parent?: StyleNode } = {},
): StyleNode {
  return { tag, ...opts };
}

function styleOf(
  el: StyleNode,
  ctx: { pseudo?: string; reducedMotion?: boolean } = {},
): Record<string, string> {
  return computeStyle(CSS_RULES, el, ctx);
}

function hudRoot(classes: string[] = [], attrs: Record<string, string> = {}): StyleNode {
  return node('div', { id: 'agy-deepseek-hud', classes: ['agy-ds-v32', ...classes], attrs });
}

function capsuleFixture(state: string) {
  const root = hudRoot([], { 'data-visual-state': state });
  const cap = node('div', {
    classes: ['ag-capsule'],
    attrs: { 'data-state': state },
    parent: root,
  });
  return {
    root,
    cap,
    rainbow: node('span', { classes: ['ag-cap-rainbow'], parent: cap }),
    track: node('path', { classes: ['cap-track'], parent: cap }),
    sweep: node('path', { classes: ['cap-sweep'], parent: cap }),
  };
}

function keystoneFixture(attrs: Record<string, string>): StyleNode {
  return node('button', {
    classes: ['agy-hub-dock-btn', 'agy-hub-keystone'],
    attrs,
  });
}

function orbLayer(keystone: StyleNode, className: string): StyleNode {
  return node('span', { classes: [className], parent: keystone });
}

/* ------------------------------------------------------------------ */
/* CSS / GPU budget regressions (v29)                                  */
/* ------------------------------------------------------------------ */

describe('HUD v29 GPU budget CSS', () => {
  it('removes nested backdrop blur everywhere and keeps translucent surface backgrounds', () => {
    expect(HUD_BASE_CSS).not.toMatch(/backdrop-filter/i);
    expect(HUD_CSS).not.toMatch(/backdrop-filter/i);

    const openPopover = node('div', { id: 'agy-deepseek-popover', classes: ['agy-ds-pop-open'] });
    const openAnalytics = node('div', { id: 'agy-hub-analytics-popover', classes: ['agy-ds-pop-open'] });
    const panel = styleOf(node('div', { classes: ['agy-hub-panel'], parent: openPopover }));
    expect(panel['background']).toContain('var(--agy-panel-bg)');
    expect(panel['backdrop-filter']).toBeUndefined();

    const analytics = styleOf(openAnalytics);
    expect(analytics['background']).toContain('var(--agy-panel-bg)');
    expect(analytics['backdrop-filter']).toBeUndefined();

    const dockShape = styleOf(node('span', { classes: ['agy-hub-dock-shape'], parent: openPopover }));
    expect(dockShape['background']).toContain('var(--agy-dock-surface');
    expect(dockShape['backdrop-filter']).toBeUndefined();

    const modalBackdrop = styleOf(
      node('div', { classes: ['agy-hub-wb-modal-backdrop'], parent: panel }),
    );
    expect(modalBackdrop['background']).toContain('rgba(');
    expect(modalBackdrop['backdrop-filter']).toBeUndefined();

    expect(HUD_BASE_CSS).toContain('--agy-panel-bg:rgba(255,255,255,.97)');
    expect(HUD_BASE_CSS).toContain('--agy-panel-bg:rgba(24,24,27,.96)');
  });

  it('removes permanent will-change from idle layers and scopes promotion to active states', () => {
    const idleCap = capsuleFixture('idle');
    expect(styleOf(idleCap.rainbow, { pseudo: 'before' })['will-change']).toBe('auto');

    const idleKeystone = keystoneFixture({ 'data-running': 'false' });
    for (const cls of [
      'orb-glow-bloom',
      'orb-glow-spotlight',
      'orb-glow-rainbow',
      'orb-rainbow-ring',
      'orb-anomaly-ring',
      'orb-anomaly-orbit-glow',
    ]) {
      expect(styleOf(orbLayer(idleKeystone, cls))['will-change']).toBe('auto');
    }

    const runningCap = capsuleFixture('running');
    expect(styleOf(runningCap.rainbow, { pseudo: 'before' })['will-change']).toBe('transform');

    const runningKeystone = keystoneFixture({ 'data-running': 'true' });
    expect(styleOf(orbLayer(runningKeystone, 'orb-glow-bloom'))['will-change']).toBe('opacity');
    expect(styleOf(orbLayer(runningKeystone, 'orb-glow-spotlight'))['will-change']).toBe('transform');
    expect(styleOf(orbLayer(runningKeystone, 'orb-glow-rainbow'))['will-change']).toBe('transform');
    expect(styleOf(orbLayer(runningKeystone, 'orb-rainbow-ring'))['will-change']).toBe('transform');
    expect(styleOf(orbLayer(runningKeystone, 'orb-anomaly-ring'))['will-change']).toBe('auto');
    expect(styleOf(orbLayer(runningKeystone, 'orb-anomaly-orbit-glow'))['will-change']).toBe('auto');

    const anomalyKeystone = keystoneFixture({
      'data-running': 'true',
      'data-anomaly': 'high',
    });
    expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-bloom'))['will-change']).toBe('auto');
    expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-spotlight'))['will-change']).toBe('auto');
    expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-rainbow'))['will-change']).toBe('auto');
    expect(styleOf(orbLayer(anomalyKeystone, 'orb-rainbow-ring'))['will-change']).toBe('auto');
    expect(styleOf(orbLayer(anomalyKeystone, 'orb-anomaly-ring'))['will-change']).toBe(
      'opacity,transform',
    );
    expect(styleOf(orbLayer(anomalyKeystone, 'orb-anomaly-orbit-glow'))['will-change']).toBe(
      'opacity,transform',
    );
  });

  it('hides inactive rainbow/glow/orb layers so their conic/mask layers are not built', () => {
    const idleCap = capsuleFixture('idle');
    expect(styleOf(idleCap.rainbow)['display']).toBe('none');
    expect(styleOf(idleCap.rainbow)['animation']).toBeUndefined();
    const idleBefore = styleOf(idleCap.rainbow, { pseudo: 'before' });
    expect(idleBefore['content']).toBe('none');
    expect(idleBefore['display']).toBe('none');
    expect(idleBefore['animation']).toBe('none');

    for (const state of ['running', 'parallel']) {
      const cap = capsuleFixture(state);
      expect(styleOf(cap.rainbow)['display']).toBe('block');
      expect(styleOf(cap.rainbow)['opacity']).toBe('1');
      const before = styleOf(cap.rainbow, { pseudo: 'before' });
      expect(before['content']).toBe('""');
      expect(before['display']).toBe('block');
      expect(before['animation']).toContain('ag-cap-rainbow-spin 3s linear infinite');
      expect(before['will-change']).toBe('transform');
    }

    const idleKeystone = keystoneFixture({ 'data-running': 'false' });
    expect(styleOf(orbLayer(idleKeystone, 'orb-glow-bloom'))['display']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-glow-bloom'))['filter']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-glow-spotlight'))['display']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-glow-spotlight'))['animation']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-glow-rainbow'))['display']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-glow-rainbow'))['animation']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-rainbow-ring'))['display']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-rainbow-ring'))['animation']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-anomaly-ring'))['display']).toBe('none');
    expect(styleOf(orbLayer(idleKeystone, 'orb-anomaly-orbit-glow'))['display']).toBe('none');

    const runningKeystone = keystoneFixture({ 'data-running': 'true' });
    const bloom = styleOf(orbLayer(runningKeystone, 'orb-glow-bloom'));
    expect(bloom['display']).toBe('block');
    expect(bloom['filter']).toBe('none');
    expect(bloom['opacity']).toBe('0.92');
    const spotlight = styleOf(orbLayer(runningKeystone, 'orb-glow-spotlight'));
    expect(spotlight['display']).toBe('block');
    expect(spotlight['animation']).toContain('orb-spin-cw 2s linear infinite');
    const glowRainbow = styleOf(orbLayer(runningKeystone, 'orb-glow-rainbow'));
    expect(glowRainbow['display']).toBe('block');
    expect(glowRainbow['animation']).toContain('orb-spin-ccw 4s linear infinite');
    const ring = styleOf(orbLayer(runningKeystone, 'orb-rainbow-ring'));
    expect(ring['display']).toBe('block');
    expect(ring['animation']).toContain('orb-spin-cw 4s linear infinite');
    expect(styleOf(orbLayer(runningKeystone, 'orb-anomaly-ring'))['display']).toBe('none');
    expect(styleOf(orbLayer(runningKeystone, 'orb-anomaly-orbit-glow'))['display']).toBe('none');

    for (const level of ['low', 'high']) {
      const anomalyKeystone = keystoneFixture({ 'data-running': 'true', 'data-anomaly': level });
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-bloom'))['display']).toBe('none');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-bloom'))['filter']).toBe('none');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-bloom'))['opacity']).toBe('0');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-spotlight'))['display']).toBe('none');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-spotlight'))['animation']).toBe('none');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-rainbow'))['display']).toBe('none');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-rainbow'))['animation']).toBe('none');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-rainbow-ring'))['display']).toBe('none');
      expect(styleOf(orbLayer(anomalyKeystone, 'orb-rainbow-ring'))['animation']).toBe('none');
      const anomalyRing = styleOf(orbLayer(anomalyKeystone, 'orb-anomaly-ring'));
      expect(anomalyRing['display']).toBe('block');
      expect(anomalyRing['opacity']).toBe('1');
      expect(anomalyRing['animation']).toContain('orb-anomaly-breathe 2.4s ease-in-out infinite');
      const anomalyOrbit = styleOf(orbLayer(anomalyKeystone, 'orb-anomaly-orbit-glow'));
      expect(anomalyOrbit['display']).toBe('block');
      expect(anomalyOrbit['opacity']).toBe('1');
      expect(anomalyOrbit['animation']).toContain('orb-spin-cw 2.2s linear infinite');
    }
  });

  it('keeps the glow bloom unblurred in every keystone state (pre-baked sprite path)', () => {
    const idleKeystone = keystoneFixture({ 'data-running': 'false' });
    expect(styleOf(orbLayer(idleKeystone, 'orb-glow-bloom'))['filter']).toBe('none');

    const runningKeystone = keystoneFixture({ 'data-running': 'true' });
    expect(styleOf(orbLayer(runningKeystone, 'orb-glow-bloom'))['filter']).toBe('none');

    const anomalyKeystone = keystoneFixture({ 'data-running': 'true', 'data-anomaly': 'high' });
    expect(styleOf(orbLayer(anomalyKeystone, 'orb-glow-bloom'))['filter']).toBe('none');
  });

  it('gates box-shadow and SVG stroke infinite animations to active states', () => {
    const idleCap = capsuleFixture('idle');
    expect(styleOf(idleCap.cap)['animation']).toBeUndefined();
    expect(styleOf(idleCap.track)['animation']).toBeUndefined();
    expect(styleOf(idleCap.sweep)['animation']).toBeUndefined();

    const waitingCap = capsuleFixture('waiting');
    expect(styleOf(waitingCap.track)['animation']).toContain('ag-cap-breathe 2.4s ease-in-out infinite');
    expect(HUD_BASE_CSS).toContain('@keyframes ag-cap-breathe{0%,100%{opacity:.35;}50%{opacity:1;}}');

    const degradedCap = capsuleFixture('degraded');
    expect(styleOf(degradedCap.track)['animation']).toContain('ag-cap-degraded-drift 6s linear infinite');

    const runningCap = capsuleFixture('running');
    expect(styleOf(runningCap.track)['animation']).toBeUndefined();
    expect(styleOf(runningCap.sweep)['animation']).toBe('none');

    const anomalyCap = capsuleFixture('anomaly_high');
    expect(styleOf(anomalyCap.cap)['animation']).toContain('ag-cap-alert-pulse 2.6s ease-in-out infinite');

    const settledCap = capsuleFixture('settled');
    expect(styleOf(settledCap.sweep)['animation']).toContain('ag-cap-settled-sweep 850ms ease-out 1 both');

    const idleKeystone = keystoneFixture({ 'data-running': 'false' });
    const idleShape = node('span', { classes: ['agy-hub-keystone-shape'], parent: idleKeystone });
    expect(styleOf(idleShape)['animation']).toBeUndefined();
    const anomalyKeystone = keystoneFixture({ 'data-running': 'true', 'data-anomaly': 'high' });
    const anomalyShape = node('span', { classes: ['agy-hub-keystone-shape'], parent: anomalyKeystone });
    expect(styleOf(anomalyShape)['animation']).toContain('agy-hub-keystone-glow 2.6s ease-in-out infinite');

    const plainHud = hudRoot();
    expect(styleOf(plainHud)['animation']).toBeUndefined();
    const alertHud = hudRoot(['agy-hub-alert-red']);
    expect(styleOf(alertHud)['animation']).toContain('agy-hub-alert-red-pulse 1s ease-in-out infinite');

    const idleLane = node('i', {
      parent: node('span', { classes: ['ag-cap-lanes'], parent: capsuleFixture('idle').cap }),
    });
    expect(styleOf(idleLane)['animation']).toBe('none');
    const parallelCap = capsuleFixture('parallel');
    const parallelLane = node('i', {
      parent: node('span', { classes: ['ag-cap-lanes'], parent: parallelCap.cap }),
    });
    expect(styleOf(parallelLane)['animation']).toContain('ag-cap-lane-pulse 1.6s ease-in-out infinite');

    const idleDot = node('span', { classes: ['agy-ds-dot'], parent: hudRoot() });
    expect(styleOf(idleDot)['animation']).toBe('none');
    const lowDot = node('span', { classes: ['agy-ds-dot'], parent: hudRoot(['agy-ds-low']) });
    expect(styleOf(lowDot)['animation']).toContain('agy-ds-pulse 2s infinite');
    const hiddenDot = node('span', {
      classes: ['agy-ds-dot'],
      parent: hudRoot(['agy-ds-low', 'agy-ds-hidden']),
    });
    expect(styleOf(hiddenDot)['animation']).toBe('none');

    const dockDot = node('span', { classes: ['agy-hub-dock-dot'] });
    expect(styleOf(dockDot)['animation']).toBeUndefined();
    const runningDockDot = node('span', { classes: ['agy-hub-dock-dot', 'agy-hub-dock-dot--running'] });
    expect(styleOf(runningDockDot)['animation']).toContain('agy-ds-pulse 1.4s infinite');
  });

  it('adds prefers-reduced-motion handling that stops motion and layer promotion', () => {
    expect(HUD_CSS).toContain('@media (prefers-reduced-motion: reduce)');

    const runningCap = capsuleFixture('running');
    expect(styleOf(runningCap.rainbow, { pseudo: 'before', reducedMotion: true })['animation']).toBe(
      'none',
    );
    expect(styleOf(runningCap.rainbow, { pseudo: 'before', reducedMotion: true })['will-change']).toBe(
      'auto',
    );
    expect(styleOf(capsuleFixture('idle').rainbow, { pseudo: 'before' })['animation']).toBe('none');

    const runningKeystone = keystoneFixture({ 'data-running': 'true' });
    expect(styleOf(orbLayer(runningKeystone, 'orb-glow-spotlight'), { reducedMotion: true })['animation']).toBe(
      'none',
    );
    expect(styleOf(orbLayer(runningKeystone, 'orb-glow-spotlight'), { reducedMotion: true })['will-change']).toBe(
      'auto',
    );
    const lowDot = node('span', { classes: ['agy-ds-dot'], parent: hudRoot(['agy-ds-low']) });
    expect(styleOf(lowDot, { reducedMotion: true })['animation']).toBe('none');
  });

  it('keeps v27 closed-state convergence and gates hidden overlays off', () => {
    const closedPopover = node('div', { id: 'agy-deepseek-popover' });
    const openPopover = node('div', { id: 'agy-deepseek-popover', classes: ['agy-ds-pop-open'] });
    const closedAnalytics = node('div', { id: 'agy-hub-analytics-popover' });
    const openAnalytics = node('div', { id: 'agy-hub-analytics-popover', classes: ['agy-ds-pop-open'] });

    expect(styleOf(closedPopover)['display']).toBe('none');
    expect(styleOf(closedAnalytics)['display']).toBe('none');
    expect(styleOf(openAnalytics)['display']).toBe('flex');
    expect(styleOf(openPopover)['display']).not.toBe('none');

    expect(HUD_BASE_CSS).toContain('#agy-deepseek-popover:not(.agy-ds-pop-open){display:none;}');
    expect(HUD_BASE_CSS).toContain('#agy-hub-analytics-popover:not(.agy-ds-pop-open){display:none;}');
    expect(HUD_BASE_CSS).toContain('.ag-cap-rainbow::before{animation:none;}');
    expect(HUD_BASE_CSS).toContain('.orb-glow-spotlight,.orb-glow-rainbow{animation:none;}');
    expect(HUD_BASE_CSS).toContain('.ag-cap-lanes i{animation:none;}');
    expect(HUD_BASE_CSS).toContain('.agy-hub-keystone .hub-dots .hub-dot{animation:none;}');
  });
});

/* ------------------------------------------------------------------ */
/* Icon hydrator regressions (v29)                                     */
/* ------------------------------------------------------------------ */

function makeIconRoot(ids: string[]) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  const root = doc.createElement('div');
  root.innerHTML = ids.map((id) => `<span data-agy-icon-id="${id}"></span>`).join('');
  doc.body.appendChild(root);
  return { dom, doc, root };
}

describe('iconHydrator v29 cache and lifecycle', () => {
  it('limits the resolved URL cache to 64 entries and evicts the oldest', async () => {
    expect(ICON_HYDRATOR_MAX_URLS).toBe(64);
    const total = 76;
    const ids = Array.from({ length: total }, (_, i) => `icon-${i}`);
    const ipc: IconHydratorIpc = {
      invoke: vi.fn(async (_channel: string, iconId: string) => ({
        success: true,
        providerId: iconId,
        dataUrl: `data:image/png;base64,${iconId}`,
      })),
    };
    const hydrator = createIconHydrator(ipc);
    const { root, dom } = makeIconRoot(ids);

    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(total);
    expect(hydrator.urls.size).toBe(64);
    expect(hydrator.urls.has('icon-0')).toBe(false);
    expect(hydrator.urls.has('icon-75')).toBe(true);
    expect(hydrator.inFlightCount).toBe(0);
    dom.window.close();
  });

  it('clears caches on destroy and keeps late completions inert', async () => {
    const { root, doc, dom } = makeIconRoot(['late-1']);
    let resolveInvoke: ((value: unknown) => void) | undefined;
    const ipc: IconHydratorIpc = {
      invoke: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveInvoke = resolve;
          }),
      ),
    };
    const hydrator = createIconHydrator(ipc);
    const hydration = hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(hydrator.inFlightCount).toBe(1);

    hydrator.destroy();
    expect(hydrator.urls.size).toBe(0);
    expect(hydrator.attemptedCount).toBe(0);
    expect(hydrator.inFlightCount).toBe(0);

    resolveInvoke?.({ success: true, dataUrl: 'data:image/png;base64,AAAA' });
    await hydration;
    expect(hydrator.urls.size).toBe(0);
    expect(doc.querySelector('img.agy-hub-icon-img')).toBeNull();

    // A fresh hydration after destroy/rebuild starts clean rather than reusing
    // the stale completing promise or its poisoned caches.
    ipc.invoke = vi.fn(async (_channel: string, iconId: string) => ({
      success: true,
      providerId: iconId,
      dataUrl: `data:image/png;base64,${iconId}`,
    }));
    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(doc.querySelector('img.agy-hub-icon-img')).toBeTruthy();
    expect(hydrator.urls.size).toBe(1);

    hydrator.destroy();
    expect(hydrator.urls.size).toBe(0);
    expect(hydrator.attemptedCount).toBe(0);
    expect(hydrator.inFlightCount).toBe(0);
    dom.window.close();
  });

  it('clears populated caches on destroy after a successful hydration', async () => {
    const { root, dom } = makeIconRoot(['ok-1', 'bad-1']);
    const ipc: IconHydratorIpc = {
      invoke: vi.fn(async (_channel: string, iconId: string) =>
        iconId === 'bad-1'
          ? { success: false, providerId: iconId, dataUrl: null }
          : { success: true, providerId: iconId, dataUrl: `data:image/png;base64,${iconId}` },
      ),
    };
    const hydrator = createIconHydrator(ipc);
    await hydrator.hydrate(root);
    expect(hydrator.urls.size).toBe(1);
    expect(hydrator.attemptedCount).toBe(1);

    hydrator.destroy();
    expect(hydrator.urls.size).toBe(0);
    expect(hydrator.attemptedCount).toBe(0);
    expect(hydrator.inFlightCount).toBe(0);
    dom.window.close();
  });

  it('hydrates incrementally: dedupes concurrent calls, preserves existing images, picks up appended slots', async () => {
    const { root, doc, dom } = makeIconRoot(['icon-a']);
    const ipc: IconHydratorIpc = {
      invoke: vi.fn(async (_channel: string, iconId: string) => ({
        success: true,
        providerId: iconId,
        dataUrl: `data:image/png;base64,${iconId}`,
      })),
    };
    const hydrator = createIconHydrator(ipc);

    await Promise.all([hydrator.hydrate(root), hydrator.hydrate(root)]);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    const firstImg = root.querySelector('img.agy-hub-icon-img');
    expect(firstImg).toBeTruthy();

    const appended = doc.createElement('span');
    appended.setAttribute('data-agy-icon-id', 'icon-b');
    root.appendChild(appended);
    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    expect(root.querySelector('img.agy-hub-icon-img')).toBe(firstImg);
    expect(appended.querySelector('img.agy-hub-icon-img')).toBeTruthy();

    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    dom.window.close();
  });

  it('re-hydrates previously hydrated slots after a theme change', async () => {
    const { root, dom } = makeIconRoot(['icon-a']);
    const ipc: IconHydratorIpc = {
      invoke: vi.fn(async (_channel: string, iconId: string, _endpoint: unknown, theme: string) => ({
        success: true,
        providerId: iconId,
        dataUrl: `data:image/png;base64,${iconId}-${theme}`,
      })),
    };
    const hydrator = createIconHydrator(ipc);
    await hydrator.hydrate(root);
    const slot = root.querySelector<HTMLElement>('[data-agy-icon-id]')!;
    const lightImg = slot.querySelector('img.agy-hub-icon-img')!;
    expect(lightImg.getAttribute('src')).toContain('-light');
    expect(ipc.invoke).toHaveBeenCalledTimes(1);

    hydrator.setTheme('dark');
    expect(hydrator.urls.size).toBe(0);
    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    expect(ipc.invoke).toHaveBeenLastCalledWith(
      expect.anything(),
      'icon-a',
      undefined,
      'dark',
    );
    const darkImg = slot.querySelector('img.agy-hub-icon-img')!;
    expect(darkImg).not.toBe(lightImg);
    expect(darkImg.getAttribute('src')).toContain('-dark');
    dom.window.close();
  });
});
