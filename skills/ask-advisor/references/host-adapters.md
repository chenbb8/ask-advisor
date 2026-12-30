# ask-advisor Dual-Host Routing & Multi-Lane Concurrency Reference

This file is the sole on-demand reference for `SKILL.md`, covering **Claude Code** and **Antigravity** only. Both hosts follow the same invariants: zero third-party API keys, host-native models only, default read-only probing within `[Readable Roots]` (hard-enforced via hooks on Claude Code, native read-only offline sandbox with soft read budget on Antigravity), and no silent model swapping.

> **Cross-platform path note (Windows compatibility)**: PowerShell 5.1 and cmd do not expand `~/` in arguments passed to `node`. Always resolve the user's absolute home directory before invoking scripts; when displaying commands to users, use `$HOME` (PowerShell / macOS / Linux) or `%USERPROFILE%` (cmd)—never write bare `~/`.

> **Unknown model policy & early warning**: the config stage validates syntax only and stores the model string verbatim (including `+` multi-lane and `model:effort`). When **Antigravity Branch 1** sets a default containing any family short-name slot that has multi-effort variants in the live `invoke_subagent.Model` enum (explicitly exempting `current`, generic tiers `inherit`/`flash_lite`/`flash`/`pro`, effort-less `orchestrator-neon`/`orchestrator-carbon`, `-<effort>` forms, outer effort, and non-current `:effort`—i.e., `:low`/`:medium`/`:high`/`:xhigh`/`:max`; `:current` still lacks effort and triggers the warning), store it verbatim to preserve two-step configuration and unified syntax, but warn immediately without tools: `"Antigravity family models require an effort suffix in invoke_subagent; invoking directly will error as ambiguous—add an effort (e.g., hydrogen+neon high or hydrogen:xhigh+neon:high)."` At call time, Claude Code passes host native errors through verbatim; Antigravity validates every slot against the live `invoke_subagent.Model` enum before dispatching and rejects versioned slugs not in the enum (such as `gemini-4-*`, `gemini-3-*`, or `claude-opus-5-5-high`), missing models, or ambiguous slots across the whole batch with compliant short-name rewrite hints—in errors and rewrite hints never output raw display names with spaces/parentheses, never `:` in single-lane hints, and never silently swap models or fall back to `inherit`.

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

## 2. Antigravity (Single-Path Native Read-Only Probing via invoke_subagent(research))

> **Soft boundary & cost-cap disclosure**: Antigravity routes every single-lane and 1–3 multi-lane consultation through the native `research` subagent (`evidence=read, cap=soft`). The host runs `research` inside a read-only offline sandbox without `maxTurns` or subagent hooks, so `[Readable Roots]` scoping, secret-file exclusions, and token/read budgets remain soft-bounded by the capsule.

### 2.1 Live invoke_subagent.Model Enum Resolution (Zero Hardcoded Whitelist)

Resolve every lane dynamically against the current session's live `invoke_subagent.Model` tool declaration (never maintain a static hardcoded model whitelist). Each lane slot in a multi-lane or mixed configuration (e.g., `pro+neon high`) is resolved independently:

1. **Three generic live-enum patterns & compliant short-name reverse derivation**:
   - **(a) Bare single-token generic tiers** (e.g., `inherit`, `flash_lite`, `flash`, `pro`): compliant short name is the token itself (`current` maps to `"inherit"`).
   - **(b) `"<Model Name> (<Effort>)"`** (parenthetical matches `Low`/`Medium`/`High`/`XHigh`/`Max` case-insensitively): when reverse-deriving compliant short names, drop a leading single vendor prefix (such as `Gemini`) if unambiguous across the live enum to emit `<family> <effort>` / `<family>-<effort>` (and `<family>:<effort>` inside multi-lane `+` slots); otherwise keep the hyphenated full name `<vendor>-<family> <effort>`. Inputs also accept unambiguous vendor-prefixed unversioned forms (e.g., `gemini-hydrogen xhigh` or `gemini-hydrogen-xhigh`).
   - **(c) `"<Model Name> (<Variant>)"`** (parenthetical does not match the effort enum, such as `Orchestrator (Neon)` or `Orchestrator (Carbon)`): classified as an effort-less named model and reverse-derived as lowercase hyphenated `orchestrator-neon` / `orchestrator-carbon`.
2. **All-slot preflight first**: validate every lane slot before issuing any `invoke_subagent` call or emitting single-slot effort-ignored warnings. If any slot is invalid, hits an unenumed versioned slug, is ambiguous, or is absent from the live enum, reject the entire batch immediately (`0` `invoke_subagent` calls, no per-slot effort-ignored warnings).
3. **Resolution order (live-enum match first, then versioned-slug & error classification)**:
   - **Live-enum unversioned/exact match first** (remains compatible with future enum entries that legitimately include digits, such as `GPT-5 (High)`): `current` → `"inherit"`; bare single-token tiers pass through directly; effort-less named models match their lowercase hyphenated form; effort-suffixed models accept single-lane `<family> <effort>` / `<family>-<effort>` (or unambiguous `<vendor>-<family>` variants) and multi-lane `+` slots `<family>:<effort>` / `<family>-<effort>` / shared trailing `<effort>`, matched uniquely case-insensitively by `(family, effort)`. When a `-<effort>` slot also receives outer effort, follow `SKILL.md` §1.3: keep the slot's own effort and warn that outer effort is ignored.
   - **Versioned slugs absent from the live enum** (such as `gemini-4-*`, `gemini-3-*`, `claude-opus-5-5-high`): reject the entire batch with an error. Provide a targeted rewrite hint **only** when the stripped unversioned short name resolves in the live enum (e.g., `gemini-4-hydrogen-xhigh` → `hydrogen xhigh` or `hydrogen-xhigh`; multi-lane `hydrogen:xhigh+neon:high`; **never use `:` in single-lane hints**). Otherwise (e.g., `claude-opus-5-5-high` or `gemini-3-pro-high`), fall back to listing compliant short-name candidates reverse-derived from the live enum.
   - **Zero matches, ambiguity (≥ 2 matches), or out-of-enum models** (e.g., `opus`/`sonnet` when absent from the live enum): reject the entire batch (`0` `invoke_subagent` calls; **never silently swap models or fall back to `inherit`**) and list compliant short-name candidates reverse-derived via rules (a)–(c). **Strictly forbid outputting raw display names containing spaces/parentheses in errors or rewrite hints, and strictly forbid `:` in single-lane hints.**
4. **Effort-less models receiving effort (warn & execute)**: once all-slot preflight passes, if any slot resolves to an effort-less target (the 4 generic tiers or `orchestrator-neon`/`orchestrator-carbon`) while receiving non-`current` outer or slot effort, still dispatch that resolved target (preserving the configured tier/model—never silently reverting to `inherit`) and emit an explicit warning naming the compliant short name as `<target>` (e.g., `pro`, `orchestrator-neon`): `"<target> does not support standalone reasoning effort; ignored."`
5. **Branch 1 zero-tool early warning**: trigger only when a Branch 1 default contains a family short-name slot that has multi-effort variants in the live enum and lacks effort (no `-<effort>`, no outer effort, and no non-`current` `:effort`—`:current` still lacks effort and triggers the warning). Explicitly exempt `current`, the 4 generic tiers (`inherit`/`flash_lite`/`flash`/`pro`), and effort-less `orchestrator-neon`/`orchestrator-carbon`.

### 2.2 Single & Multi-Lane Parallel Dispatch

- Dispatch 1–3 lanes in parallel in the same turn via `invoke_subagent(TypeName="research", Model=<resolved-enum-value>, Role="Read-Only Advisor", Prompt=<6-section probing capsule>)`.
- For pure conceptual questions, set `[File Pointers]` and `[Readable Roots]` to `"None (no repo read needed)"`.
- Append a soft budget hint in `[Constraints & Output Format]` (recommend ≤ 8–10 read-only tool calls, focus on `[File Pointers]` and key callers, avoid blind full reads of large files; for multi-lane, enforce `≤ 600~800 tokens / ≤ 25 lines / 1-sentence conclusion / Top 4 findings / ≤ 3 unverified`).
- After lanes return normally, result summaries may display `short-name -> Resolved Enum Display Name` (e.g., `hydrogen xhigh -> Gemini Hydrogen (XHigh)`) so the user can verify routing; for multi-lane calls, perform lightweight aggregation (Consensus / Disagreements / Minority High-Risk) without extra disk reads.

### 2.3 Known Boundaries After Retiring swarm

1. **Live enum scope only**: only models present in the current session's `invoke_subagent.Model` enum can be dispatched.
2. **No pre-dispatch quota precheck**: there is no pre-dispatch `quotas` check; quota exhaustion surfaces through host errors at call time.
3. **Partial multi-lane failure**: if any lane fails during parallel dispatch, report the failed lane(s) and host error honestly—never silently swap models, fall back to `inherit`, or fill missing lanes.
