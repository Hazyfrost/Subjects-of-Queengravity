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
/**
 * Sample the host IDE theme. Shows an explicit `data-theme` / root+body
 * `--vscode-*` variables / body background fast path, and only falls back to a
 * bounded composer ancestor walk when no other signal exists.
 */
export declare function sampleAntigravityTheme(doc: Document, win: Window, composer: Element | null, getComputedStyleFn: GetStyle): SampledTheme;
/** Apply the sampled theme to HUD elements via `data-agy-theme` + CSS vars. */
export declare function applySampledTheme(elements: Array<HTMLElement | null>, sampled: SampledTheme): void;
export {};
//# sourceMappingURL=themeSampler.d.ts.map