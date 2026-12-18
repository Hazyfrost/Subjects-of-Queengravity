"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.slimDeepseekTools = slimDeepseekTools;
const MAX_DESCRIPTION_CHARS = 160;
function collapseDescription(value) {
    if (typeof value !== 'string')
        return '';
    const oneLine = value.split('\n')[0].replace(/\s+/g, ' ').trim();
    return oneLine.length > MAX_DESCRIPTION_CHARS
        ? `${oneLine.slice(0, MAX_DESCRIPTION_CHARS)}\u2026`
        : oneLine;
}
function slimDeepseekTools(body) {
    const tools = body.tools;
    if (!Array.isArray(tools) || tools.length === 0)
        return body;
    const slimmed = tools.map((tool) => {
        if (!tool || typeof tool !== 'object')
            return tool;
        const group = tool;
        if (!Array.isArray(group.functionDeclarations))
            return tool;
        const declarations = group.functionDeclarations.map((declaration) => {
            if (!declaration || typeof declaration !== 'object')
                return declaration;
            const record = declaration;
            return { ...record, description: collapseDescription(record.description) };
        });
        return { ...tool, functionDeclarations: declarations };
    });
    return { ...body, tools: slimmed };
}
//# sourceMappingURL=leanShell.js.map