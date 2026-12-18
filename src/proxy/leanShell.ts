/**
 * DeepSeek-only "lean shell": collapse verbose tool descriptions on the outgoing
 * Gemini body before it is translated to the OpenAI format. Only the function
 * `description` is shortened; `name` and `parameters` (including `required`) are
 * preserved because the provider and the reply translator need them to validate
 * tool calls. This keeps the fixed context prefix byte-stable per session so the
 * DeepSeek disk cache still hits.
 */
import type { GeminiBody } from './requestOptions';

const MAX_DESCRIPTION_CHARS = 160;

function collapseDescription(value: unknown): string {
  if (typeof value !== 'string') return '';
  const oneLine = value.split('\n')[0].replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_DESCRIPTION_CHARS
    ? `${oneLine.slice(0, MAX_DESCRIPTION_CHARS)}\u2026`
    : oneLine;
}

export function slimDeepseekTools(body: GeminiBody): GeminiBody {
  const tools = body.tools;
  if (!Array.isArray(tools) || tools.length === 0) return body;
  const slimmed = tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool;
    const group = tool as { functionDeclarations?: unknown };
    if (!Array.isArray(group.functionDeclarations)) return tool;
    const declarations = group.functionDeclarations.map((declaration) => {
      if (!declaration || typeof declaration !== 'object') return declaration;
      const record = declaration as Record<string, unknown>;
      return { ...record, description: collapseDescription(record.description) };
    });
    return { ...(tool as Record<string, unknown>), functionDeclarations: declarations };
  });
  return { ...body, tools: slimmed };
}
