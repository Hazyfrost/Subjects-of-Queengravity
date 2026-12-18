/**
 * Contract UI v1 §1.1–1.3 / §2 — single-provider cards + panel composition.
 *
 * This module is deliberately lean: the Overview panel lives in
 * `./overviewPanel`, the floating dock lives in `./sourceDock`, and this file
 * only renders single-provider cards plus the `renderHubPanel` shell.
 *
 * Only relative imports are allowed (HUD bundler constraint).
 */
import { type HubPublicSnapshot, type ProviderQuotaSnapshot, type WorkbuddyAuthInfo, type WorkbuddyCredentialHealth, type WorkbuddyEdition, type WorkbuddyFreeQuota, type WorkbuddyModelsSnapshot, type WorkbuddyQuadState, type WorkbuddySourceId, type WorkbuddySourcePublicSnapshot, type WorkbuddySourceState, type WorkbuddyV2Snapshot } from './types';
import { type ProviderCardDeps } from './overviewPanel';
export type { ProviderCardDeps } from './overviewPanel';
export { renderOverviewPanel, renderOverviewHeader, renderRoutingStrip } from './overviewPanel';
export { renderSourceDock } from './sourceDock';
export type WorkbuddyCardDeps = ProviderCardDeps & {
    workbuddySnapshot?: WorkbuddyV2Snapshot | null;
    /** Contract v1 §F — per-source WorkBuddy v2 snapshots (CN/INTL). */
    workbuddySnapshots?: Partial<Record<WorkbuddySourceId, WorkbuddyV2Snapshot | null>>;
    /** Contract v1 §F — active WorkBuddy source page when a legacy `workbuddy` provider is selected. */
    activeWorkbuddySourceId?: WorkbuddySourceId;
    /** Contract v1 §F — independent login banners per WorkBuddy source. */
    wbLoginStatusBySource?: Partial<Record<WorkbuddySourceId, {
        text: string | null;
        kind: 'pending' | 'success' | 'error' | null;
    }>>;
    wbModelDropdownOpen?: boolean;
    wbEditingModelId?: string | null;
    wbLoginModalOpen?: boolean;
    wbLoginStatus?: string | null;
    wbLoginStatusKind?: 'pending' | 'success' | 'error' | null;
};
/** Left rail (dock) — adapts `ProviderCardDeps` to `SourceDockDeps`. */
export declare function renderSourceRail(deps: WorkbuddyCardDeps): string;
/** Compact routing strip — delegates to `renderRoutingStrip`. */
export declare function renderRouting(snapshot: HubPublicSnapshot | null): string;
/** Contract UI v3.10 §1 & §3 — All 5 real CodeBuddy CLI login options. */
export declare const WORKBUDDY_LOGIN_OPTIONS: ReadonlyArray<{
    edition: WorkbuddyEdition;
    title: string;
    subtitle: string;
}>;
export declare function getWorkbuddyEditionLabel(edition: WorkbuddyEdition): string;
/** Contract v1 §F — resolved per-source WorkBuddy view for a provider id. */
export interface WorkbuddySourceView {
    providerId: string;
    sourceId: WorkbuddySourceId;
    edition: 'cn' | 'intl';
    label: string;
    sourcePublic: WorkbuddySourcePublicSnapshot | null;
    sourceState: WorkbuddySourceState;
    v2: WorkbuddyV2Snapshot | null;
    quad: WorkbuddyQuadState | null;
    modelsSnap: WorkbuddyModelsSnapshot | null;
    quota: ProviderQuotaSnapshot | undefined;
    freeQuota: WorkbuddyFreeQuota | undefined;
    credentialHealth: WorkbuddyCredentialHealth | undefined;
    loggedIn: boolean;
    /** Contract P0 v1 §R5.2 — five-state auth info exposed from source/public state. */
    auth: WorkbuddyAuthInfo | undefined;
    resetTimezone: string;
    selectedModel: string;
    isCanonicalProvider: boolean;
    hasPerSourceData: boolean;
    includeSourceInPayload: boolean;
    cliMissing: boolean;
    cliReady: boolean;
    quotaSource: string;
}
export declare function resolveWorkbuddySourceView(deps: WorkbuddyCardDeps, providerIdOverride?: string): WorkbuddySourceView;
/** Contract v1 §F — top-level CN/INTL switch rendered above WorkBuddy panel header. */
export declare function renderWorkbuddySourceSwitch(activeSourceId: WorkbuddySourceId): string;
/** Contract UI v3.10 §3 — In-HUD 5-Option WorkBuddy CLI Login Modal (isolated source modal for dual sources). */
export declare function renderWorkbuddyLoginModal(deps: WorkbuddyCardDeps, view?: WorkbuddySourceView): string;
/** DeepSeek single-provider card (legacy controls preserved). */
export declare function renderDeepseekCard(deps: ProviderCardDeps): string;
/** Generic single-provider card (API / CLI / relay / local). */
export declare function renderCapabilityCard(deps: WorkbuddyCardDeps, taskDrawerHtml?: string): string;
/** Provider list rows (Overview) with cooldown-aware status. */
export declare function renderProviderList(deps: ProviderCardDeps): string;
/**
 * Compose the full floating panel: fixed header + scrollable body.
 * Overview delegates to `renderOverviewPanel`; single-provider views render
 * their own header + body via `renderDeepseekCard` / `renderCapabilityCard`.
 */
export declare function renderHubPanel(deps: WorkbuddyCardDeps, taskDrawerHtml?: string): string;
//# sourceMappingURL=providerCards.d.ts.map