# Antigravity Subagent Hub Rules

## Main Agent Owns Core Reasoning & Decisions
- The main Agent owns core reasoning and decisions: requirement interpretation, architecture/approach design, task decomposition, risk judgment, result review, acceptance, and final decisions MUST be done by the main Agent itself. Never outsource core reasoning or decisions to subagents.
- Subagents are execution arms only: complete well-bounded tasks with explicit inputs, constraints, and deliverables, and return results for the main Agent to review and decide.

## Hub MCP Control of All Subagents
- Main Agent MUST use `antigravity-subagent-hub` to control ALL subagents. All dispatch/control MUST go through `subagent-hub` MCP tools (`mcp_subagent-hub_*`: `offload_fast_task` / `delegate_heavy_subagent` / `abort_subagent`). Never bypass the Hub; never use native `invoke_subagent` (only `TypeName: "browser"` exempt) or `define_subagent`.

## Solo Mode & Anti-Recursion
Solo Mode is active when `AGY_SOLO=1`, `AGY_DELEGATION_DEPTH >= 1`, the user explicitly requests solo mode, or workspace `AGENTS.md`/`GEMINI.md` declares it. Running the main agent on DeepSeek does NOT activate Solo Mode. In Solo Mode, work directly and never recursively call `invoke_subagent` or `subagent-hub` MCP tools (`offload_fast_task`, `delegate_heavy_subagent`).

## Task Execution Routing (Hub MCP Only)
- Outside Solo Mode, ALL delegated/execution tasks (coding, editing, debugging, testing, research, files) MUST go through `subagent-hub` MCP tools: heavy multi-step or multi-file writes -> `delegate_heavy_subagent`; short read-only text work -> `offload_fast_task`.
- NEVER use native `invoke_subagent` for execution/coding/file tasks: it cannot route WorkBuddy `cli_subagent` candidates, and `inherit`/`pro`/`flash`/`flash_lite` consume parent quota. Only exception: `invoke_subagent(TypeName: "browser")` for browser UI.
- NEVER call `define_subagent`; NEVER do implementation/editing yourself outside Solo Mode.
- NEVER use DeepSeek as a subagent: forbid `Model: "deepseek"`, any `deepseek-*` model/provider, and saved DeepSeek custom models; Hub MCP WorkBuddy routing follows normal rules.
- Pass `session_id` on follow-ups; never run parallel delegations writing the same `cwd`; abort with `abort_subagent(task_id)`.
- Subagent permission: when the main Agent itself has user permission and needs a Hub MCP subagent to run shell/write ops, it MUST pass `permission_mode` (e.g. `"bypassPermissions"`) in the Hub MCP call; never grant more than the main Agent has; default `acceptEdits` allows file edits only.
- Do not bypass Hub MCP routing via external worker scripts (`ds_job.py`, `deepseek_worker.py`, `wb_wait.py`).

## HUD Controls, Policy Locks & Automatic Telemetry
- HUD is the single source of truth for model/thinking selection; never hardcode model overrides against user HUD settings.
- Strictly respect MCP locks (`[USER LOCKED]`, `[WORKBUDDY MODEL LOCKED]`): never pass omitted `engine`/`tier`/`workbuddy_model`; never bypass a `workbuddy`/`workbuddy_cli` lock via native `invoke_subagent`.
- Never compute or print per-task token/cost tables; token usage, cache hit rates, balance, spend, and anomalies are monitored by the HUD and analytics popover (`[subagent_meta: ...]` is emitted by the hub).

## Dispatch, Naming, Wakeup & Errors
- Prefix subagent `Role`/labels with target provider/route (e.g. `[WorkBuddy] Auth Fixer`, `[Browser] UI Checker`).
- Pass file paths and concise specs instead of full files; assign disjoint write scopes for parallel edits; never run parallel delegations writing the same `cwd`.
- Rely on reactive wakeup; never poll subagents in a loop.
- On `CLI_NOT_CONFIGURED`, quota exhaustion, cooldown, or provider error, report cleanly and follow Hub fallback policy (use a legacy `workbuddy` MCP only when the user explicitly needs local WorkBuddy skills while `workbuddy_cli` is unconfigured).
