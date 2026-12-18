# Subjects of Queengravity

[English](#english) | [中文](#中文)

---

## English

A **Subagent Hub** and floating HUD addon for Antigravity Desktop (2.41.x). If a DeepSeek model is already configured, its usage data is shown in both the capsule and floating HUD. It routes subagent workloads across DeepSeek, WorkBuddy CLI, OpenRouter, Ollama, or custom OpenAI-compatible APIs with live token/cost telemetry, DPAPI-encrypted API key storage, priority ordering, and automatic context compaction.

### Requirements & Dependencies

- **OS**: Windows 10/11 (primary target; macOS/Linux scripts included for core patch)
- **Antigravity Desktop**: 2.41.x
- **Node.js**: >= 20
- **Optional (WorkBuddy CLI)**: `@tencent-ai/codebuddy-code` (`npm i -g @tencent-ai/codebuddy-code`)

Runtime npm dependencies are declared in `package.json` (`@electron/asar`, `electron-to-chromium`, etc. — installed automatically via `npm install`).

### Quick Start

```bash
npm install
npm run build
npx vitest run
```

Close Antigravity, then install the patch and verify:

```bash
node scripts/deploy.mjs
node scripts/hash_check.mjs   # expects first line: MATCH
```

Reopen Antigravity. Click the floating capsule in the bottom-left corner to open **Subagent Hub**, configure your provider API keys (stored via OS-encrypted `safeStorage`, never plaintext) or sign in to WorkBuddy CLI via **Connection → Login ↗**.

### Required Global Rules (Antigravity)

For the main agent to route subagent work through this Hub instead of draining parent model quota, add the following to your Antigravity Global Rules (the bundled plugin `plugin/antigravity-subagent-hub/rules/AGENTS.md` is also synced automatically on deploy):

```markdown
# Subagent Hub Routing Rules
- The main Agent is the core reasoning and decision-making authority: requirement interpretation, architecture/approach design, task decomposition, risk judgment, result review, acceptance, and final decisions MUST be done by the main Agent itself. Never outsource primary reasoning or core decisions to subagents; subagents are execution arms only for well-bounded concrete tasks and return results for the main Agent to review and decide.
- The main Agent MUST use this project's `antigravity-subagent-hub` to control ALL subagents. All subagent dispatch/control MUST go through `subagent-hub` MCP tools (`mcp_subagent-hub_*`: `offload_fast_task` / `delegate_heavy_subagent` / `abort_subagent`), never bypassing this project.
- Outside Solo Mode (`AGY_SOLO=1` or explicit user request), ALL delegated/execution tasks (coding, editing, debugging, testing, research, file handling) MUST be dispatched through `subagent-hub` MCP tools (`mcp_subagent-hub_*`): heavy multi-step or multi-file write work → `delegate_heavy_subagent`; short read-only text work → `offload_fast_task`.
- Never use native `invoke_subagent` for execution/coding/file tasks: it cannot route WorkBuddy `cli_subagent` candidates, and `inherit` / `pro` / `flash` / `flash_lite` consume the parent model's quota. The only exception is `invoke_subagent(TypeName: "browser")` for browser UI tasks.
- Never call `define_subagent`. Never use DeepSeek as a subagent (`Model: "deepseek"`, any `deepseek-*` provider, or saved DeepSeek custom models); WorkBuddy routing through the Hub MCP follows normal rules.
- Respect HUD Routing Lock and model/thinking settings; reuse `session_id` on follow-ups; never run parallel delegations writing the same `cwd`.
- When the main Agent itself has user-granted permission and needs a Hub MCP subagent to run shell/write operations, it MUST pass `permission_mode` (e.g. `"bypassPermissions"`) in the Hub MCP call; never grant more than the main Agent's own permissions; default `acceptEdits` only allows file edits.
- Always prefix subagent `Role`/labels with their provider/route (e.g. `[WorkBuddy] Auth Fixer`, `[WorkBuddy] Code Reviewer`).
```

### License

Apache License 2.0 — see [LICENSE](./LICENSE).

---

## 中文

Antigravity Desktop（2.41.x）**Subagent Hub** 与悬浮 HUD 附加层。如已配置 DeepSeek 模型，其用量会同时显示在胶囊和悬浮窗。可将子智能体任务统一路由到 DeepSeek、WorkBuddy CLI、OpenRouter、Ollama 或自定义 OpenAI 兼容接口，并提供悬浮胶囊/面板、供应商优先顺序调度、实时速率与消耗统计、系统级 DPAPI 密钥加密存储及四层自动上下文压缩。

### 运行环境与依赖

- **系统**：Windows 10/11（主力支持；核心补丁含 macOS/Linux 脚本）
- **Antigravity Desktop**：2.41.x
- **Node.js**：>= 20
- **可选（WorkBuddy CLI）**：`@tencent-ai/codebuddy-code`（`npm i -g @tencent-ai/codebuddy-code`）

其余 Node 依赖均定义在 `package.json` 中，执行 `npm install` 自动安装。

### 安装与部署

```bash
npm install
npm run build
npx vitest run
```

关闭 Antigravity 后执行部署并校验：

```bash
node scripts/deploy.mjs
node scripts/hash_check.mjs   # 首行输出 MATCH 即部署一致
```

重新打开 Antigravity，点击左下角悬浮胶囊即可打开 **Subagent Hub**。在各供应商卡片底部的 **Connection** 中填写 API Key（经系统 `safeStorage` 加密保存，不落明文）或点击 **Login ↗** 完成 WorkBuddy CLI 无头登录。

### 正常运行所需的全局规则

为避免主智能体绕过本 Hub 直接消耗主模型额度，请在 Antigravity 全局规则中加入以下约束（部署时也会自动同步内置插件规则 `plugin/antigravity-subagent-hub/rules/AGENTS.md`）：

```markdown
# Subagent Hub 路由规则
- 主 Agent 是核心思考与决策主体：需求理解、架构/方案设计、任务拆解、风险判断、结果审阅、验收与最终决策必须由主 Agent 亲自完成，不得把主要思考或核心决策外包给 subagent；subagent 只作为执行臂完成边界清晰的具体任务，并返回结果由主 Agent 审阅决策。
- 主 Agent 必须使用本项目 `antigravity-subagent-hub` 控制所有 subagents：所有子智能体派发/控制必须走 `subagent-hub` MCP 工具（`mcp_subagent-hub_*`：`offload_fast_task` / `delegate_heavy_subagent` / `abort_subagent`），禁止绕过本项目。
- 非单人模式（`AGY_SOLO=1` 或用户明确要求自己写）下，所有委派/执行任务（编码、改文件、调试、测试、调研、文件处理）必须通过 `subagent-hub` MCP 工具（`mcp_subagent-hub_*`）派发：重任务/多步写文件用 `delegate_heavy_subagent`，短小只读文本用 `offload_fast_task`。
- 禁止用原生 `invoke_subagent` 派发执行/编码/文件任务：它无法路由 WorkBuddy `cli_subagent` 候选，且 `inherit` / `pro` / `flash` / `flash_lite` 会消耗父模型额度；唯一保留例外：`invoke_subagent(TypeName: "browser")` 用于浏览器 UI 任务。
- 禁止 `define_subagent`；禁止直接指定 `Model: "deepseek"`、`deepseek-*` provider 或已保存的 DeepSeek 自定义模型（Hub MCP 的 WorkBuddy 路由按正常规则使用）。
- 遵守 HUD 路由锁与模型/思考档位设置；追问时沿用 `session_id` 续用；同一 `cwd` 不并行执行会写文件的委派。
- 当主 Agent 本身已获得用户授予的权限、且需要 Hub MCP 子智能体执行 shell/写文件操作时，必须在 Hub MCP 调用中传入 `permission_mode`（如 `"bypassPermissions"`）；不得授予超过主 Agent 自身的权限；默认 `acceptEdits` 仅允许文件编辑。
- 所有子智能体 `Role`/标签统一带供应商/路由前缀（如 `[WorkBuddy] Auth Fixer`、`[WorkBuddy] Code Reviewer`），便于一眼区分。
```

### 开源协议

本项目采用 **Apache License 2.0** 协议，详见 [LICENSE](./LICENSE)。
