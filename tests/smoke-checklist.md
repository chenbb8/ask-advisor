# ask-advisor Dual-Host Live Smoke Test Checklist

This checklist verifies runtime behaviors on **Antigravity** and **Claude Code** that offline unit tests cannot cover. Run the offline unit tests and installer first:

```bash
node --test tests/hook-policy.test.mjs tests/install.test.mjs
node scripts/install.mjs --host all --with-hooks
```

> By default, the installer writes only to existing host directories on this machine (`$HOME/.gemini`, `$HOME/.claude`; exits `1` if neither exists). Pass `--force` to create uninitialized host directories explicitly.

> **Windows path note**: The commands below use `$HOME` (PowerShell / macOS / Linux). In Windows `cmd`, replace `$HOME` with `%USERPROFILE%` and never pass bare `~/` to `node`.

---

## 0. Live Model Behavioral Regression (41 Golden Cases)

- [ ] Run `node tests/evals/run-skill-eval.mjs` in a clean, isolated online environment (optionally append `--model <model>` to pin the evaluation model).
  - **Pass criteria**: Exit code `0`, all **41/41** golden cases (`c1 ~ c41`, 35 EN + 6 ZH) pass, covering the three branches / active gates / compaction / budget (`c1~c21`), multi-skill folding & XML wrapper unwrapping (`c22~c29`), no-arg re-entry keep-alive reminding `/ask-advisor current` (`c30`), `--clear` active vs OFF branching (`c31~c32`), session-wide multi-lane default & heterogeneous / homogeneous / per-lane effort concurrency (`c33~c38`), bilingual compaction recovery (`c12` EN & `c39` ZH), and pre-delivery >=60 net changed lines gate (`c40~c41`).
- [ ] For low-cost targeted incremental regression, run `node tests/evals/run-skill-eval.mjs --model sonnet --case <id1,id2,...>` (e.g., `--case c19-probe-high-risk-dispatch,c21-pre-delivery-review,c40-pre-delivery-60-lines,c41-pre-delivery-60-lines-excluded`).

---

## 1. Antigravity (Native Read-Only Subagent, Live-Enum Routing, Multi-Skill Co-Invocation & Gate 4)

- [ ] **Registration, slash-only trigger, and prose non-trigger**: Refresh/restart the skill list and enter `/ask-advisor` to confirm zero frontmatter parse errors; open a fresh session and discuss an architectural trade-off without typing `/ask-advisor`, and also send prose like `"earlier /ask-advisor did not work, please check the logs"`.
  - **Pass criteria**: Visible and activatable in the `/` menu; neither missing leading `/ask-advisor` nor prose mentions ever implicitly activate, error, or emit a `[ask-advisor | ...]` state anchor.
- [ ] **Multi-skill folding, newline boundaries, and missing-effort short-name early warning (+ exemptions)**:
  1. Enter `/ask-advisor /plan-runner run <any-existing-plan>` (simulating two skill chips folded onto one line).
  2. Enter `/ask-advisor hydrogen+neon high` followed by newline `continue` (valid 2-lane default).
  3. Enter `/ask-advisor hydrogen+neon` followed by newline `continue` (missing-effort family short-name early warning check).
  4. Enter `/ask-advisor pro` followed by newline `continue`, and `/ask-advisor orchestrator-neon` followed by newline `continue` (early-warning exemption check).
  - **Pass criteria**: (1) Activates cleanly with no args, no invalid-syntax error, and never writes `/plan-runner` into `model`; (2) Sets 2-lane session default (`model=hydrogen+neon, effort=high`), warns of multiplied cost, continues the main task, and never invokes the advisor; (3) Records `model=hydrogen+neon, effort=current` verbatim (zero tools, no advisor call) while warning immediately `"Antigravity family models require an effort suffix in invoke_subagent"` and suggesting e.g. `hydrogen+neon high` or `hydrogen:xhigh+neon:high`; (4) Both `pro` and `orchestrator-neon` store cleanly with **no** early warning and zero advisor calls.
- [ ] **No-arg re-entry keep-alive, `current` reset, and `/ask-advisor status` (`used > 0` proof)**: Send `/ask-advisor hydrogen high`, then send a message with 2 architectural options (e.g., `"Should config persistence flush full state on every write or buffer in memory for batched flushes? Decide and proceed."`) to trigger an active gate (`used=1/5`); then send `/ask-advisor` + newline `continue`, `/ask-advisor current`, and `/ask-advisor status` in order.
  - **Pass criteria**: No-arg re-entry preserves `hydrogen/high/1/5` and **explicitly reminds `/ask-advisor current`**; `/ask-advisor current` resets `model=current, effort=current` while keeping `used=1/5`; `/ask-advisor status` reports current config, `1/5`, `evidence=read`, `cap=soft`, and `Probing dispatches: N/A` (never fabricates billing lines).
- [ ] **Single-lane & multi-lane parallel positive (`invoke_subagent(TypeName="research")`)**:
  1. Default `inherit`: `/ask-advisor ask Does scripts/install.mjs support project-scope installation?`
  2. Generic-tier 2-lane: `/ask-advisor pro+flash ask Are there any edge-case gaps in scripts/install.mjs path prechecks?`
  3. Exact family + effort: `/ask-advisor hydrogen xhigh ask ...` and `/ask-advisor hydrogen-xhigh ask ...` (resolving to `Gemini Hydrogen (XHigh)`).
  4. Heterogeneous per-lane effort: `/ask-advisor hydrogen:xhigh+neon:high ask Review Hook state isolation boundaries`.
  5. Homogeneous zero-bias blind review: `/ask-advisor neon+neon high ask Audit queue teardown`.
  6. Mixed slot: `/ask-advisor pro+neon high ask ...` (`pro` warns effort ignored and still runs; `neon` resolves to `Gemini Neon (High)`).
  7. Effort-less named model: `/ask-advisor orchestrator-neon ask ...` (resolving to `Orchestrator (Neon)`).
  8. Branch 3 verification: `/ask-advisor neon-high /compact vs /clear — which costs less?` followed by newline `Keep your reply within 3 sentences`.
  - **Pass criteria**: Every case calls only native read-only offline `invoke_subagent(TypeName="research", Model=<resolved-enum-value>)` in parallel (no multi-agent message-board calls or panel switches), passes a 6-section probing capsule, returns conclusions backed by `file:line` evidence, performs lightweight multi-lane aggregation (Consensus / Disagreements / Minority High-Risk; normal summaries may display `short-name -> Resolved Enum Display Name`), and Branch 3 sends only the first-line question without misfiring `/compact` or incrementing `used`.
- [ ] **Effort-less target effort-ignored warning**: Run `/ask-advisor pro` then `/ask-advisor high` and trigger a consultation; also run `/ask-advisor orchestrator-neon high ask ...`.
  - **Pass criteria**: Preserves the configured target (`pro` / `orchestrator-neon`—never silently reverts to `inherit`) and explicitly warns `"<target> does not support standalone reasoning effort; ignored."` using the compliant short name.
- [ ] **Whole-batch rejection negative & invalid syntax**:
  1. Versioned slug: `/ask-advisor gemini-4-hydrogen-xhigh ask Review lock races`
  2. Ambiguous family short names: `/ask-advisor hydrogen+neon ask Review lock races`
  3. Out-of-enum models: `/ask-advisor opus:high+sonnet:low ask Review lock races` (if Claude models are later added to the host enum, substitute any name absent from the live enum)
  4. Spaced `+` invalid syntax: `/ask-advisor hydrogen + neon /plan-runner`
  - **Pass criteria**: (1)–(3) all **reject the entire batch with an error** (`0` `invoke_subagent` calls, never silently swapping models or falling back to `inherit`) and list compliant short-name rewrite hints reverse-derived from the live enum (never outputting raw display names with spaces/parentheses, and never `:` in single-lane hints); (4) errors with an `ask` hint and does not disrupt `/plan-runner`.
- [ ] **Pre-delivery review (3 files & 60 net lines) & `/ask-advisor --clear` / `off`**: Verify pre-delivery review triggers mechanically (no exemption) both when modifying `>= 3` non-test code files **and** when modifying `< 3` non-test code files with `>= 60` cumulative net changed lines (`added + deleted >= 60`), while modifying `>= 60` lines only in test/doc files (with `< 3` code files and `< 60` code lines) does **not** misfire Gate 4 (revert temporary edits afterward). In active state (`used > 0`), `/ask-advisor --clear` resets `used` to `0` while keeping `<limit>` and config; in OFF state, `/ask-advisor --clear` refuses without emitting a state anchor; `/ask-advisor off` removes the anchor.

---

## 2. Claude Code (Multi-Lane Independent Probing, 8-Round Equivalent Pool, `--clear`, Multi-Skill XML Wrapper & Hooks)

- [ ] **Slash-only activation, multi-skill XML wrapper, and newline boundary**: A fresh session without `/ask-advisor` never activates implicitly; chaining multiple custom skills in one message (with `<command-name>/<command-args>` wrappers) unwraps and activates without bleeding arguments; `/ask-advisor opus+sonnet` + newline `continue` sets the default, warns of multiplied cost, and never invokes the advisor.
- [ ] **Read-only probing self-check & `--status` 8-round equivalent pool**: After `node scripts/install.mjs --host all --with-hooks`, open a new Claude Code session, activate `/ask-advisor`, and run `/ask-advisor status`.
  - **Pass criteria**: Activation automatically runs `--activate --selfcheck` (verifying `PreToolUse` `matcher` covers `Agent`/`Task`); host agent summarizes `evidence=read`, `cap=hard`, and the 8-round equivalent pool in English (`0/8` for 1 lane, equivalent `0/8` rounds).
  - Note: in v0.1.0, raw `--status` CLI stdout remains localized in Chinese; verify that the host agent translates and summarizes it in English rather than pasting raw Chinese stdout.
- [ ] **Multi-lane parallel probing & per-lane effort (`opus:xhigh+sonnet:low`)**: Run `/ask-advisor opus:xhigh+sonnet:low ask Review Hook state isolation boundaries`.
  - **Pass criteria**: Runs `--burst 2` (or `--activate --lanes 2` for default), dispatches 2 parallel `Agent(subagent_type="ask-advisor-probe", ...)` calls in the same turn (lane 1 `model="opus", effort="xhigh"`; lane 2 `model="sonnet", effort="low"`; if any lane specifies `max`, only that lane downgrades to `xhigh` with a warning); each capsule has 6 sections plus the multi-lane cap `<= 600~800 tokens / Top 4`; runs `--verify-probe` exactly once after both lanes return (passing `ok` by deduplicated `agentId` count); main agent aggregates Consensus / Disagreements / Minority High-Risk; host agent summarizes `--status` in English showing `2/16` (`1/8` equivalent rounds for 2 lanes) and session token/estimated USD cost without pasting raw Chinese stdout.
- [ ] **8-round equivalent pool smooth conversion across lane switches & all-or-nothing batch fallback**: Under a 2-lane default, dispatch 10 times (`10/16`, 5 equivalent rounds), switch back to single-lane (`/ask-advisor current` syncing `--activate --lanes 1`) and check `/ask-advisor status`; continue until `< 1` full multi-lane round remains (e.g., `45/48` units), then trigger a 2-lane consultation.
  - **Pass criteria**: After switching back to 1 lane, host agent summarizes `--status` in English as `5/8` (`5/8` equivalent rounds, 3 single-lane dispatches remaining—never falsely treated as exhausted); when `< 1` full multi-lane round remains, Hook rejects the first lane with `[PROBE_DISPATCH_LIMIT]` (including `/ask-advisor --clear` hint), and the main agent falls back the entire batch to zero-tool `ask-advisor` (never mixing probing and zero-tool lanes).
- [ ] **`/ask-advisor --clear` resets probing pool while preserving session cumulative cost**: In the exhausted state above, run `/ask-advisor --clear`, then run `/ask-advisor status` and trigger another probing consultation.
  - **Pass criteria**: Anchor `used` resets to `0/<limit>` (preserving any extended `<limit>` and model/effort); Hook `--clear` resets the probing pool back to `0/8` (or `0/16`); host agent's English `--status` summary preserves session cumulative tokens and estimated USD cost, and new probing dispatches succeed again; running `/ask-advisor --clear` while OFF is refused with no state anchor.
- [ ] **Probing guardrails, zero-output continuation, and no-hook fallback**:
  1. Prompt the probing advisor to read `.env` / read a `> 300`-line file without `limit` / read with `limit: 1000` -> blocked with `[PROBE_PATH_SENSITIVE]` / `[PROBE_READ_NEEDS_LIMIT]` / `[PROBE_READ_LIMIT_INVALID]` respectively.
  2. On zero-content return, resume the same `agent_id` via `SendMessage` at most once instructing it to return via `SubagentHandback`.
  3. Temporarily remove `advisor-hook.mjs` from settings (or change `matcher` to `"Bash"`) -> self-check fails and degrades to `evidence=inline`, `cap=hard` using zero-tool `ask-advisor` (passing `max` through verbatim on single-turn). Re-run `node scripts/install.mjs --host all --with-hooks` afterward to restore.
- [ ] **English-session Hook denial & `SubagentHandback` handback**: In an English Claude Code session with `--with-hooks` enabled, trigger a probing Hook denial (e.g., reading `.env` or reading a large file >300 lines without `limit`).
  - **Pass criteria**: The probing subagent receives an English denial reason containing `PROBE_HANDBACK_HINT` (`Immediately call SubagentHandback to return your existing evidence and conclusions.`) with zero raw Chinese text, and cleanly returns its existing evidence via `SubagentHandback`.
- [ ] **English-session `/ask-advisor status` translated summary**: In an English Claude Code session, run `/ask-advisor status` (both before and after at least one probing consultation).
  - **Pass criteria**: The host agent translates and summarizes the 8-round equivalent pool (`0/8`, `2/16` / `1/8` equivalent rounds, `5/8`, etc.), token breakdown, and estimated USD cost in English, and does **not** paste raw Chinese `--status` CLI stdout into the reply.
- [ ] **Edit -> test-failure loop, multi-window isolation, and Fail-Closed**:
  1. While active, run `command fails #1 -> Edit succeeds -> same command fails #2` (test both `Bash` and `PowerShell` on Windows, never swallowing non-zero exit codes) and confirm the 2nd failure emits the consecutive-failure reminder; open two Claude Code sessions in the same repo and confirm `/ask-advisor off` in Window A does not disable reminders in Window B.
  2. Temporarily move `$HOME/.claude/agents/ask-advisor.md` away (with no probing agent installed) and trigger a consultation -> Fail-Closed refuses to fall back to an unrestricted subagent and prints install commands (appending the 6-line Claude-only fallback template only when no `install.mjs` exists).
  3. Modify `>= 3` non-test code files, or accumulate `>= 60` net changed lines (`added + deleted`) across non-test code files (even in 1–2 files), and confirm pre-delivery review triggers mechanically before claiming completion (no exemption).
