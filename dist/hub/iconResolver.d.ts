/**
 * Online brand icon resolver (Contract UI v1 §1.4, upgraded per Contract UI v2 §3).
 *
 * Fetches provider icons from trusted HTTPS sources in the Electron main
 * process and caches them as `data:` URLs in memory. No image files are ever
 * written to disk. All network access is HTTPS-only, size-capped, MIME-checked
 * and SSRF-guarded; SVG payloads are sanitized and theme-normalized before
 * being returned.
 */
import { type WorkbuddyEdition } from './types';
export declare const PRESET_DOCK_PROVIDER_IDS: readonly ["deepseek", "google_gemini", "openai", "anthropic", "openrouter_free", "openrouter", "zhipu", "dashscope", "minimax", "workbuddy-cn", "workbuddy-intl", "workbuddy", "ollama"];
export type PresetDockProviderId = (typeof PRESET_DOCK_PROVIDER_IDS)[number];
/** Strict HTTPS allowlist of official login/API-key URLs per provider. */
/** Contract UI v3.10 §1 — WorkBuddy official login URLs by CLI environment. */
export declare const WORKBUDDY_LOGIN_URLS: Record<WorkbuddyEdition, string>;
export type WorkbuddyLoginEdition = WorkbuddyEdition;
export declare function getWorkbuddyLoginUrl(edition?: unknown): string;
export declare const PROVIDER_LOGIN_URLS: Record<string, string>;
/** Returns the official HTTPS login/console URL for `providerId`, or undefined. */
export declare function getProviderLoginUrl(providerId: string, edition?: unknown): string | undefined;
export type IconTheme = 'light' | 'dark';
/** Ordered LobeHub slugs for WorkBuddy before falling back to Tencent Cloud. */
export declare const WORKBUDDY_ICON_SLUGS: readonly ["workbuddy-color", "work-buddy-color", "tencentcloud-color"];
/** LobeHub colored slug for Subagent Hub / Overview icon. */
export declare const OVERVIEW_ICON_SLUG = "antigravity-color";
export interface IconResolverOptions {
    fetchFn?: typeof fetch;
    getAppIcon?: () => Promise<string | null>;
    now?: () => number;
    successTtlMs?: number;
    failTtlMs?: number;
    timeoutMs?: number;
    maxBytes?: number;
}
export interface IconResolver {
    resolve(providerId: string, endpoint?: string, theme?: IconTheme): Promise<string | null>;
    clearCache(): void;
}
/** Returns the ordered list of trusted CDN mirror URLs for a preset icon slug. */
export declare function resolvePresetIconUrls(slug: string): string[];
/**
 * SSRF guard: accepts only public, non-loopback, non-private hostnames.
 * Rejects IP literals (v4/v6), localhost-style names and non-public suffixes.
 */
export declare function isSafePublicHost(host: string): boolean;
/**
 * Strips dangerous constructs from SVG markup and applies theme-aware contrast
 * normalization. Security stripping: `<script>`, `<foreignObject>`, `on*=`
 * event handlers, `javascript:` URIs and external `href`/`xlink:href`.
 */
export declare function sanitizeSvg(svg: string, theme?: IconTheme): string;
export declare function createIconResolver(options?: IconResolverOptions): IconResolver;
//# sourceMappingURL=iconResolver.d.ts.map