# Cline tool names: legacy extension vs SDK runtime

Last verified: 2026-12-18 against this fork (`apps/vscode` 4.0.13-patched,
`sdk/` 0.0.51, `apps/cli` 3.0.29) and upstream `cline/cline` `main`
(extension v4.1.30, CLI v3.0.77, SDK v0.2.3).

Cline ships **two tool vocabularies**. Which one a model sees depends on the
runtime, not on the version number alone.

| Runtime | Where it runs | Tool vocabulary |
|---|---|---|
| VS Code extension ≤ 4.0.x (this fork: 4.0.13-patched) | Worklab VS Code 1.98.2 | **Legacy** |
| VS Code extension 4.1.x, legacy half of the A/B VSIX | upstream only | **Legacy** |
| VS Code extension 4.1.x, SDK half of the A/B VSIX (4.1.0+) | upstream only | **SDK** |
| Cline CLI 3.x (`cline` terminal), Kanban, Desktop, `@cline/sdk` | Worklab terminal (CLI 3.0.74) | **SDK** |

Source of truth (regenerate this file from these, do not hand-edit from memory):

- Legacy: `apps/vscode/src/shared/tools.ts` (`ClineDefaultTool` enum)
- SDK: `sdk/packages/core/src/extensions/tools/constants.ts` (`DefaultToolNames`)
- SDK team/sub-agent tools: `sdk/packages/core/src/extensions/tools/team/`
- Legacy→SDK display mapping (upstream archive): `apps/vscode/src/sdk/message-translator.ts`
  on branch `archive/main-4.1.16-2026-09-05`

Upstream docs are not reliable for this: `docs/tools-reference/all-cline-tools.mdx`
lists `bash`, `search`, `fetch_web`, which do not match the code
(`run_commands`, `search_codebase`, `fetch_web_content`).

## Legacy ↔ SDK mapping

The SDK tools are redesigns, not renames: input schemas differ (for example
`run_commands` takes a list of commands, `read_files` takes a list of paths).

| Purpose | Legacy (extension 4.0.x) | SDK (CLI 3.x / SDK) | Notes |
|---|---|---|---|
| Ask the user | `ask_followup_question` | `ask_question` | SDK: one question, 2–5 options. CLI auto-approve still accepts the legacy name as an alias. |
| Ask, multi-select | `ask_followup_question_multi_select` | — | **Fork-only** (added 2026-11-20). No upstream equivalent. |
| Finish task | `attempt_completion` | `submit_and_exit` | SDK takes `summary` + `verified`; ends the run. |
| Run shell | `execute_command` | `run_commands` | SDK: array of commands. |
| Read file | `read_file` | `read_files` | SDK: batch, line ranges, 2000 lines / ~48k chars max. |
| Create file | `write_to_file` | `editor` | |
| Edit file | `replace_in_file` | `editor` / `apply_patch` | |
| Patch edit | `apply_patch` (GPT-5+ only) | `apply_patch` | Same name, both runtimes. |
| Search | `search_files` | `search_codebase` | |
| List files | `list_files` | — | SDK: use `run_commands` (`ls`, `rg --files`). |
| Code outline | `list_code_definition_names` | — | SDK: no equivalent. |
| Fetch URL | `web_fetch` | `fetch_web_content` | |
| Web search | `web_search` (Cline provider) | — | Not an SDK built-in. |
| Load skill | `use_skill` | `skills` | |
| Sub-agents | `use_subagents` | `spawn_agent`, `team_*` | SDK team tools: `team_spawn_teammate`, `team_run_task`, `team_send_message`, `team_status`, … |
| MCP call | `use_mcp_tool` | `<server>__<tool>` | SDK exposes each MCP tool directly. |
| MCP resource | `access_mcp_resource` | — | |
| MCP docs | `load_mcp_documentation` | — | |
| Browser | `browser_action` | — | |
| Plan-mode reply | `plan_mode_respond` | — | SDK plan mode uses ordinary replies. |
| Act-mode reply | `act_mode_respond` | — | |
| New task | `new_task` | — | Removed from legacy prompts in 3.38.0 (still in enum, slash-command only). |
| Todo list | `focus_chain` (`task_progress` param) | — | |
| Slash-command tools | `condense`, `summarize_task`, `report_bug`, `new_rule` | — | Triggered by `/smol`, auto-compact, `/reportbug`, `/newrule`. |
| Explain changes | `generate_explanation` | — | |

## Legacy timeline, 3.8 → 4.0.13

Versions marked *approx.* come from upstream PR numbers, not a changelog line.

| Version | Change |
|---|---|
| 3.8 baseline | `execute_command`, `read_file`, `write_to_file`, `replace_in_file`, `search_files`, `list_files`, `list_code_definition_names`, `browser_action`, `use_mcp_tool`, `access_mcp_resource`, `ask_followup_question`, `attempt_completion`, `plan_mode_response` |
| ~3.9 (*approx.*, upstream PR 2498) | **Rename** `plan_mode_response` → `plan_mode_respond` |
| 3.10.1 | Added `new_task` |
| ~3.11 (*approx.*, upstream PR 2703) | Added `load_mcp_documentation` |
| 3.13–3.14 (*approx.*) | Added slash-command tools `condense`, `report_bug`, `new_rule` (`/newrule` in 3.14.0) |
| 3.25.0 | Focus Chain (`focus_chain` / `task_progress`) |
| 3.2x (*approx.*) | Added `web_fetch`, `summarize_task` |
| 3.33.0 | Experimental sub-agents (legacy, replaced in 3.58.0) |
| 3.35.0 | Native tool calling (JSON schemas instead of XML; names unchanged) |
| 3.38.0 | `new_task` removed from system prompts |
| 3.39.0 | Added `generate_explanation` |
| 3.46.0 | Added `apply_patch` (GPT-5+) |
| 3.48.0 | Added `web_search`, `use_skill` |
| 3.50.0 | Added `act_mode_respond` |
| 3.58.0 | Added `use_subagents` |
| 4.0.13-patched (fork) | Added `ask_followup_question_multi_select` |
| 4.1.0 (upstream) | A/B VSIX: SDK bundle uses SDK names above |

## Regenerate

```bash
sed -n '/export enum ClineDefaultTool/,/^}/p' apps/vscode/src/shared/tools.ts
sed -n '/DefaultToolNames = {/,/} as const/p' sdk/packages/core/src/extensions/tools/constants.ts
grep -rhoE 'name: "(spawn_agent|team_[a-z_]+)"' sdk/packages/core/src/extensions/tools/team | sort -u
```
