# ask-advisor Dual-Host Routing & Multi-Lane Concurrency Reference

This file is the sole on-demand reference for `SKILL.md`, covering **Claude Code** and **Antigravity** only. Both hosts follow the same invariants: zero third-party API keys, host-native models only, default read-only probing within `[Readable Roots]` (hard-enforced via hooks on Claude Code, prompt soft-controlled on Antigravity), and no silent model swapping.

> **Cross-platform path note (Windows compatibility)**: PowerShell 5.1 and cmd do not expand `~/` in arguments passed to `node`. Always resolve the user's absolute home directory before invoking scripts; when displaying commands to users, use `$HOME` (PowerShell / macOS / Linux) or `%USERPROFILE%` (cmd)—never write bare `~/`.

> **Unknown model policy & early warning**: the config stage validates syntax only and stores the model string verbatim (including `+` multi-lane and `model:effort`). When **Antigravity Branch 1** sets a Channel B default containing any effort-less short-name slot (not a native effort-suffixed `slug`, no outer effort, no `:effort`), store it verbatim to preserve two-step configuration and unified syntax, but warn immediately without tools: `"Antigravity standard models carry effort suffixes; invoking directly will error as ambiguous—add an effort (e.g., hydrogen+neon high or opus:high+sonnet:low)."` At call time, Claude Code passes host native errors through verbatim; Antigravity Channel B validates via `models(all=true)` and errors with candidates and concise rewrite suggestions on missing, ambiguous, or quota-exhausted models—never silently swapping models or silently downgrading to Channel A.

---

## 1. Claude Code (Read-Only Probing + Multi-Lane Concurrency + Zero-Tool Fallback)

### 1.1 Two Agent Tiers & Pre-Dispatch Self-Check

- **Read-only probing agent `ask-advisor-probe` (Method A, `--with-hooks` install only)**: project `.claude/agents/ask-advisor-probe.md` takes precedence over global `<HOME>/.claude/agents/ask-advisor-probe.md`. Its frontmatter declares `model: inherit`, `effort: high`, `maxTurns: 12`, `tools: Read, Grep, Glob`, a full `disallowedTools` blocklist for write/shell/network/subagent tools, and three frontmatter `hooks` (`PreToolUse`/`PostToolUse` matching `Read|Grep|Glob`, and `Stop` calling `--event subagent-stop`). Hard per-agent caps: **10 tool calls / 120KB cumulative reads**, `Read` without `limit` requires file ≤ 300 lines and ≤ 32KB, and explicit `limit` must be in `1..300`.
- **Zero-tool fallback agent `ask-advisor`**: verify project or global `.claude/agents/ask-advisor.md` exists; it pairs `tools: Read` with `Read` inside `disallowedTools` so the set difference enforces zero tools (never write `tools: []`, which inherits all tools), and sets `maxTurns: 1`. Used as fallback on self-check failure, verify `fail`, 8-round pool exhaustion, or when `< 1` full multi-lane round remains (`evidence=inline`, `cap=hard`).

### 1.2 Exact Hook CLI Commands & 8-Round Equivalent Pool Protocol

Resolve `<hook-script-path>` checking project `<workspace-root>/.ask-advisor/scripts/advisor-hook.mjs` before global `<home>/.ask-advisor/scripts/advisor-hook.mjs`:

1. **Activate, self-check, and default lane sync**:
   ```bash
   node "<hook-script-path>" --activate --selfcheck --cwd "<workspace-root>" [--lanes <1|2|3>]
   ```
   - Idempotently refreshes active state and prunes ledgers older than 7 days (writes `<sid>.jsonl` when `CLAUDE_CODE_SESSION_ID` is set; otherwise `fallback.jsonl` tagged with `cwdHash` to avoid cross-repo pollution).
   - Second stdout line prints self-check JSON: `{"ok":bool,"mode":"A"|null,"reasons":[...],"sessionFallback":bool}`. Five checks: (1) effective `ask-advisor-probe.md` exists; (2) none of the 3-tier `settings*.json` files (UTF-8 BOM stripped) sets `disableAllHooks: true`; (3) at least one tier's `PreToolUse` includes `advisor-hook.mjs` with a `matcher` covering `Agent`/`Task` (empty, `*`, or regex match); (4) `ask-advisor-probe.md` defines all three `--event` hooks; (5) every referenced script exists and no `<ADVISOR_HOOK_SCRIPT>` placeholder remains.
   - **Lane sync iron rule**: append `--lanes <2|3>` when Branch 1 sets a multi-lane default (or run `--activate --lanes <1|2|3>` standalone on an active session); **when switching from multi-lane back to single-lane or running `/ask-advisor current`, MUST run `--activate --lanes 1`** to clear any stale multi-lane default.
2. **One-shot temporary lane override (`--burst`, 300s TTL)**:
   ```bash
   node "<hook-script-path>" --burst <1|2|3> --cwd "<workspace-root>"
   ```
   - Prepare `[File Pointers]` first and call once right before dispatching `Agent` only when this one-shot (Branch 2/3) lane count differs from the session default (including `--burst 1` for a temporary single-lane call under a multi-lane default); `burst` has a 300s TTL and automatically reverts to the default lane count on expiry or completion.
   - Both `--activate --lanes N` and `--burst N` print remaining equivalent rounds to stdout; if `< 1` full round (`< 6` units) remains, they explicitly recommend degrading the whole batch to zero-tool or running `/ask-advisor --clear`.
3. **Reset counters (`/ask-advisor --clear`)**:
   ```bash
   node "<hook-script-path>" --clear --cwd "<workspace-root>"
   ```
   - Exits `1` and refuses when inactive or expired; when active, resets consecutive failure count and appends a `clear` watermark to the ledger to reset the 8-round equivalent pool (never erases session cumulative tokens or cost).
4. **First-probing runtime verification (`--verify-probe`)**:
   ```bash
   node "<hook-script-path>" --verify-probe --cwd "<workspace-root>"
   ```
   - Run once after the **first** probing call completes in this session; **if the first probing call is multi-lane, wait for all parallel lanes to return before running once** (Hook grades by deduplicated `agentId` count `>= dispatch` count). Stop verifying after `ok`; a first `unknown` continues observing, while a second consecutive `unknown` escalates to `fail`; on `fail`, immediately degrade to `evidence=inline` and inform the user.
5. **Status and cost query (`/ask-advisor status`)**:
   ```bash
   node "<hook-script-path>" --status --cwd "<workspace-root>"
   ```
   - The first line reports the 8-round equivalent pool (`<used>/<cap>` for current `<N>` lanes, equivalent `<r>/8` rounds — 1/2/3 lanes correspond to `8/16/24` caps with smooth conversion across lane switches without exposing internal units), followed by session cumulative calls, bytes read, token breakdown, and estimated USD cost (cumulative cost is preserved after `--clear`). When non-probing or no Hook is installed, report `Probing dispatches: N/A` and omit billing lines.
   - The `--status` CLI stdout may be localized in Chinese in v0.1.0; always present and translate the quota/token/cost summary in the user's language rather than pasting raw Chinese stdout into a non-Chinese session.

### 1.3 Single / Multi-Lane Parallel Dispatch & Fallback Spec

- **Dispatch tool**: issue 1–3 native `Agent` calls in parallel in the same turn (each lane probes independently; never feed an earlier lane's conclusions into another):
  - `subagent_type`: `"ask-advisor-probe"` for probing, `"ask-advisor"` for zero-tool fallback.
  - `model`: resolve each lane slot and pass explicit model/`slug` verbatim; omit `model` for `current` (never pass `"inherit"`). On host rejection, surface the native error verbatim—never silently swap models.
  - `effort`: pass per-lane `model:effort` (e.g., `opus:xhigh+sonnet:low`) independently per lane; pass `max` through verbatim on single-turn zero-tool `ask-advisor`; **downgrade `max` to `xhigh` with an explicit warning only for that lane on multi-turn `ask-advisor-probe`**; omit for `current`/unspecified.
  - `prompt`: 6-section probing capsule for probing, 4-section zero-tool capsule for fallback (≤ 6000 chars, ≤ 200 effective lines per capsule; multi-lane MUST specify the per-lane cap `≤ 600~800 tokens / ≤ 25 lines / 1-sentence conclusion / Top 4 findings / ≤ 3 unverified` inside `[Constraints & Output Format]`).
- **All-or-nothing batch protection (no mixed batches)**: Hook acquires an `O_EXCL` file lock on concurrent `dispatch` and rejects at the first lane when `< 1` full multi-lane round (`< 6` units) remains. If any lane in a parallel dispatch is rejected with `PROBE_DISPATCH_LIMIT` or `PROBE_LEDGER_BUSY`, **never mix probing and zero-tool lanes**—dispatch the entire batch to zero-tool `ask-advisor` (and remind the user they can run `/ask-advisor --clear`).
- **Zero-output continuation (`SendMessage`)**: if an `ask-advisor-probe` lane returns empty content, resume the same `agent_id` via `SendMessage` at most once with only `"Do not call any more probing tools; immediately call SubagentHandback to return your existing evidence and conclusions."`; if still empty, record that lane as failed and report honestly.
- **Cross-repo read-only probing**: Hook readable roots = project root (`CLAUDE_PROJECT_DIR` falling back to `cwd`) ∪ `permissions.additionalDirectories` from 3-tier `settings*.json` (relative paths resolved against project root), passed comma-separated in `[Readable Roots]`.
- **Note**: this skill always uses `/ask-advisor` to avoid colliding with Claude Code's built-in `/advisor`; never invoke `claude -p` nested inside Bash during a session.

---

## 2. Antigravity (Dual-Channel `[Readable Roots]` Read-Only Probing + Multi-Lane Soft Isolation)

> **Soft cost-cap & permission risk disclosure**: Antigravity has no `maxTurns` or subagent Hook hard caps; both channels allow read-only probing within `[Readable Roots]` (`evidence=read, cap=soft`), so complex tasks or multi-lane concurrency carry higher token/cost risk. Channel B (`swarm`) additionally has no built-in tool allowlist and no `grep`/`glob`/directory search tools (only sliced `read_file`), relying entirely on prompt soft isolation and the guardrails below.

### 2.1 Configuration Routing Table (Single & Multi-Lane)

| User Configuration | Channel | Routing Rule |
|---|---|---|
| No args (`current`) or single-lane tier (`inherit`/`flash_lite`/`flash`/`pro`) | Channel A (`research`) | `Model=<tier>` (`"inherit"` for no args), native read-only and offline, `[Readable Roots]` read-only probing enabled |
| Single-arg effort (e.g., `/ask-advisor high`) while current `model` is `current` or a single-lane tier | Channel A (`research`) | `Model=<current-tier>` (`"inherit"` for `current`—**never silently revert an already-set tier back to `"inherit"`**) with **explicit warning**: `"Antigravity research does not support standalone reasoning effort; ignored."` |
| All-tier multi-lane (every slot is `inherit`/`flash_lite`/`flash`/`pro`, e.g., `pro+flash`, with or without per-lane/trailing effort) | Channel A (`research`) | Issue 2–3 `invoke_subagent(TypeName="research")` calls in parallel in the same turn; if effort is specified, still route to Channel A with **explicit warning**: `"Antigravity research does not support standalone reasoning effort; ignored."` |
| Any non-tier slot (exact `slug`, `<model> <effort>`, `model:effort`, or non-tier multi-lane such as `hydrogen+neon high`, `opus:high+sonnet:low`, `gemini-4-hydrogen-xhigh+gemini-4-neon-xhigh`, `carbon high`) | Channel B (`swarm`) | Resolve each lane `(model, effort)` via `models(all=true)` three-tier matching and `quotas` pre-check, then spawn independent `advisor-<N>` workers in parallel (prompt soft isolation) |

- **Branch 1 effort-less short-name early warning**: Antigravity standard models bake effort into the `slug` suffix (Claude 5.5 and Gemini 4 Carbon top out at `high` with no `xhigh`/`max`; Hydrogen and Neon top out at `xhigh` with no `max`; bare `neon` also collides with `gemini-pro-orchestrator-neon`, yielding 5 candidates). If Branch 1 sets a Channel B default with any effort-less short-name slot (not a native effort-suffixed `slug`, no outer effort, no `:effort`, e.g., `/ask-advisor hydrogen+neon`), store it verbatim to preserve two-step configuration and unified syntax, but warn immediately without tools: `"Antigravity standard models carry effort suffixes; invoking directly will error as ambiguous—add an effort (e.g., hydrogen+neon high or opus:high+sonnet:low)."`

### 2.2 Channel A (Safe Default: `invoke_subagent(TypeName="research")`)

- Call `invoke_subagent(TypeName="research", Model=<tier>, Role="Read-Only Advisor", Prompt=<6-section probing capsule>)` 1–3 times in parallel in the same turn (for pure conceptual questions, set `[File Pointers]` and `[Readable Roots]` to `"None (no repo read needed)"`).
- Characteristics: native read-only, sandboxed offline, cannot edit files, does not switch Swarm UI, requires no agent files. Append a soft budget hint in `[Constraints & Output Format]` (recommend ≤ 8–10 read-only tool calls, focus on `[File Pointers]` and key callers, avoid blind full reads of large files, and keep multi-lane outputs within `≤ 600~800 tokens / Top 4`).

### 2.3 Channel B (Exact Model / Multi-Lane Concurrency: Native `swarm` Soft Isolation)

- **Explicit authorization & recursion ban**: this skill explicitly authorizes invoking native `swarm` strictly under the guardrails below. If you are currently running inside a `<swarm_worker>` context, **Channel B is strictly forbidden** (error and abort immediately, or instruct the user to invoke from the main session).
- **Strict 6-step protocol before & during execution**:
  1. **Active `/swarm` strict isolation, baseline cursor, and leftover cleanup**: call `swarm(action="status")` (treat uninitialized as no members) and record **`preAddHead = status.head ?? 0`** (`0` if no swarm exists).
     - **Never create `narrator` or `monitor` in Channel B** (persistent non-`/^advisor-\d+$/` members permanently block future Channel B runs).
     - If any active non-advisor worker exists (`state !== "killed"`, `name !== "coordinator"`, and name does not match `/^advisor-\d+$/`) → **strict isolation, never intrude**: stop Channel B immediately and inform the user `"An active /swarm task is running in this session; ask-advisor will not intrude. Please open a new session, or reply to confirm downgrading to Channel A (research—note: degrades to a single model without exact model selection or heterogeneous multi-lane)."` Never silently downgrade without confirmation.
     - If any leftover non-`killed` `advisor-\d+` workers exist → `swarm(action="kill", name="...")` each one first.
     - **Monotonic naming (never reuse a `killed` name; never use `n=N`)**: find the highest numeric suffix across all `/^advisor-(\d+)$/` (including `killed`), and name this turn's 1–3 lanes `advisor-<M+1>`, `advisor-<M+2>`, `advisor-<M+3>`.
  2. **`models(all=true)` three-tier matching & `quotas` pre-check**: call `swarm(action="models", all=true)`.
     - Resolve each lane slot (native `slug`, shared `<model> <effort>`, or split `model:effort`) strictly in **three-tier order**: (1) **exact match first**—exact equality against `slug` or `display_name` wins immediately (prevents `gemini-pro-orchestrator` from colliding with `-argon`/`-neon` prefixes); (2) **`(family, effort)` suffix match**—match the unique `slug` ending with `-<effort>`; (3) **0 or ≥2 candidates reject the entire batch**—if any lane has no match or is ambiguous, **reject the whole batch with an error** listing available candidates and concise rewrite suggestions (e.g., `hydrogen+neon high` or `opus:high+sonnet:low`), never silently swapping models.
     - Check `quotas[slug]`: if **any target lane** has `quota_remaining <= 0%` (e.g., `"0%"`) and neither the top level nor that model entry carries a `quota_note` declaring available AI credits → **reject the entire batch with an error**, printing `quota_resets` and available candidates—**never silently swap models or downgrade to Channel A**.
  3. **Parallel `add`, Channel B tool/delivery contract, and atomic rollback**:
     - Before dispatch, populate `[File Pointers]` with exact paths (add symbol/section hints for large files; **forbid `"TBD via Glob"` in Channel B**—locate unknown paths in the main agent before dispatching).
     - Issue 1–3 parallel `swarm(action="add", name="advisor-<N>", model="<exact-slug>", workspace="inherit", brief=...)` calls in the same turn (still **forbid `n=N`** to keep monotonic naming). **If any `add` fails, immediately call `swarm(action="kill")` on every `advisor-<N>` already created in this turn to roll back** and prevent orphan workers.
     - Every lane's `brief` MUST begin with this hard red-line header:
       > `You are a strictly read-only advisor. Antigravity Swarm workers have no grep/glob/directory-search tools; the only permitted local file tool is read_file (pass absolute paths and use StartLine/EndLine slices of ≤800 lines, targeting ≤8-10 reads). Strictly forbid calling run_command, edit_file, write_file, search_web, run_workflow, swarm, or read_board, and forbid reading .env, secrets, .git, node_modules, or any path outside [Readable Roots]. Perform an independent blind review following the capsule format and length caps. You MUST deliver your final review to the board via post_message (text MUST begin with "@coordinator [done]\n" and include all sections required by the capsule); never end with only a plain-text reply without calling post_message. Once posted successfully, end your turn.`
     - Follow immediately with §4's 6-section probing capsule (for multi-lane, include `≤ 600~800 tokens / ≤ 25 lines / 1-sentence conclusion / Top 4 findings / ≤ 3 unverified`). Maintain `pending = { advisor-..., ... }` and start the board cursor at Step 1's `preAddHead` (never use the max seq of the `add` calls, which could skip fast replies).
  4. **Two-stage timeout protection (`90s` health check + `210s` continuation, `300s` total cap)**:
     - After all `add` calls succeed, schedule **one single `90s`** health-check timer:
       `schedule(DurationSeconds=90, TimerCondition="never", Prompt="Channel B 90s health check: run read_board and swarm(status) first; if any pending advisor is still working, schedule the remaining 210s timer; if none are working, proceed immediately to kill cleanup.")` (**MUST use `"never"`** so an early lane wakeup from `sender="system"` does not cancel the timer).
     - When the 90s timer fires, check board and `status` per Step 5: if any `pending` member is still `working`, schedule the remaining **`210s`** timer (`schedule(DurationSeconds=210, TimerCondition="never", Prompt="Channel B reached the 300s total cap with incomplete lanes: check the board first, then kill all remaining advisors.")`, keeping the 300s total cap); if none are `working` (no-post failure), skip the 210s timer and enter Step 6 `kill` immediately.
  5. **Harvest loop, race-safe anti-false-kill, and no-post failure detection**:
     - **Wait & drain own briefs**: on first swarm creation before board tools are available, end the turn to await wakeup (if outputting an `open_board` link per host `note`, place it on the line immediately after `[ask-advisor | ...]` so the anchor stays within the last 5 lines). Once board tools are available (turn 2+ or resuming), call `read_board(since=preAddHead)` (first) or `read_board(since=lastSeq)` (subsequent) to drain your own briefs, harvest only messages from `agent in pending`, and update `lastSeq = board.head`; if `pending` is still non-empty, call `swarm_wait(since=<lastSeq>, mentions_only=false)` (`false` catches valid board posts that omitted `@coordinator`).
     - **Race-safe harvest iron rule**: on every wakeup, call `read_board(since=<lastSeq>)` (`preAddHead` first), harvest messages from `agent in pending`, remove them from `pending`, and update `lastSeq = board.head`. If `pending` is still non-empty, call `swarm(action="status")`:
       - When a `pending` member shows `waiting`/`stopped`, **MUST first check `member.last_post_seq > preAddHead` or `status.head > lastSeq`**—if either is true, immediately call `read_board(since=lastSeq)` to harvest and never falsely fail/kill it;
       - Only after confirming `status.head === lastSeq` and the member has no `last_post_seq` (or `<= preAddHead`), mark that lane failed (no post / quota exhausted / silent failure) and remove it from `pending` (**never prod/nudge**, preserving independent blind-review integrity). Repeat until `pending` is empty or the 300s cap triggers.
  6. **Full `kill` cleanup, timer cancellation, `open_board`, and interruption cleanup**:
     - Once all lanes are harvested, all failed early, or the 300s cap triggers, **immediately call `swarm(action="kill", name="...")` on every `advisor-<N>` from this turn** to reclaim them permanently; on non-timeout exit, **synchronously call `manage_task(Action="kill", TaskId=<timerId>)`** to cancel the active timer (90s or 210s).
     - **Do NOT attach an `open_board` link in the final reply after full `kill` cleanup**.
     - If the **user interrupts or cancels mid-flight**, immediately `kill` all `advisor-<N>` from this turn (and any leaked child helpers) and cancel the active timer via `manage_task(Action="kill")`.
     - If any lane failed or timed out, report the failed lane(s) and cause honestly (never pretend all succeeded); on normal completion, explicitly report each lane's resolved `<slug>`, prompt soft isolation, and the reclaimed `advisor-<N>` list.
