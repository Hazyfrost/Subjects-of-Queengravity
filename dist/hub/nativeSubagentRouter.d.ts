/**
 * Native `invoke_subagent` → Hub routing bridge (Contract Native-Hub v1 §2).
 *
 * A native subagent selector may be a built-in Gemini tier (`inherit` / `flash`
 * / `pro` / `flash_lite`), a saved custom-model name, the `deepseek` alias, or a
 * Hub routing target (`auto`, `free_first`, `cheap_workhorse`,
 * `free_then_cheap`, `tier:<id>`, `<providerId>`, `<providerId>:<modelId>`).
 * This module resolves every one of those through the same policy guard,
 * routing lock, subagent overrides, and fallback router the Hub MCP tools use,
 * so HUD settings actually reach the IDE's native subagents.
 */
import type { CustomModel } from '../proxy';
import { type WorkbuddyRoutingModelsInput } from './costRouter';
import { type HubState, type ProviderConfig, type ProvidersConfigFile, type TiersConfigFile } from './types';
export interface NativeSubagentResolveInput {
    state: HubState;
    configs: {
        providers: ProvidersConfigFile;
        tiers: TiersConfigFile;
    };
    customModels: CustomModel[];
    selector: string;
    typeName?: string;
    role?: string;
    preferredDeepseek?: string | null;
    nowMs?: number;
    /** Live WorkBuddy routing metadata (per-source map or legacy snapshot). */
    workbuddyModels?: WorkbuddyRoutingModelsInput;
    /** Override for the broad-tier fallback when no API custom model matched. */
    nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
}
export interface NativeSubagentResolveResult {
    allowed: boolean;
    reason?: string;
    modelName?: string;
    resolvedTarget?: string;
    source: 'policy_block' | 'hub_lock' | 'hub_override' | 'hub_target' | 'custom_model' | 'passthrough';
    /** Set when an explicit HUD lock overrides an exhausted free-quota stoploss. */
    warning?: string;
}
/**
 * Trim a trailing slash and any API path so `base_url` and a saved custom-model
 * URL compare on the same origin/prefix (`https://api.deepseek.com`).
 */
export declare function normalizeHubEndpoint(url: string | undefined | null): string;
/**
 * Map one fallback-router candidate (provider + upstream model id) onto an
 * enabled saved custom model. DeepSeek honours the HUD's selected model first;
 * otherwise name matches win over endpoint matches, which win over aliases.
 */
export declare function matchHubCandidateToCustomModel(customModels: CustomModel[], provider: ProviderConfig | undefined, modelId: string | undefined, preferredDeepseek?: string | null): CustomModel | undefined;
/**
 * Resolve any Hub routing target (`deepseek`, a tier, a bare provider id, a
 * `provider:model` node key, or a saved model name) to an enabled custom model.
 * Providers in cooldown are skipped by the fallback router's candidate list.
 */
export declare function resolveTargetToCustomModel(target: string, input: Pick<NativeSubagentResolveInput, 'state' | 'configs' | 'customModels' | 'preferredDeepseek' | 'nowMs' | 'workbuddyModels'>): CustomModel | undefined;
/**
 * Full native-subagent resolution, converged on the unified routing plan:
 * policy/CLI locks → HUD lock / override / default → explicit Hub target →
 * built-in tier passthrough → saved custom model.
 */
export declare function resolveNativeSubagentToCustomModel(input: NativeSubagentResolveInput): NativeSubagentResolveResult;
//# sourceMappingURL=nativeSubagentRouter.d.ts.map