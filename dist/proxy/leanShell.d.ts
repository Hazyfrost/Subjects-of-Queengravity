/**
 * DeepSeek-only "lean shell": collapse verbose tool descriptions on the outgoing
 * Gemini body before it is translated to the OpenAI format. Only the function
 * `description` is shortened; `name` and `parameters` (including `required`) are
 * preserved because the provider and the reply translator need them to validate
 * tool calls. This keeps the fixed context prefix byte-stable per session so the
 * DeepSeek disk cache still hits.
 */
import type { GeminiBody } from './requestOptions';
export declare function slimDeepseekTools(body: GeminiBody): GeminiBody;
//# sourceMappingURL=leanShell.d.ts.map