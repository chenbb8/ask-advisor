# Antigravity Adapter Notes

Antigravity ships with a native read-only offline subagent (`research`), so installing this skill needs no static `agents/*.md` files and no pseudo-hooks (Antigravity `PreToolUse` payloads do not carry a sub-session identifier).

> **Soft boundary & cost-cap disclosure**: Every single-lane and 1–3 multi-lane Antigravity consultation runs through `invoke_subagent(TypeName="research")` with the 6-section probing capsule (`evidence=read, cap=soft`). Antigravity runs `research` inside a read-only, no-network host sandbox, but installs no subagent hooks (`PreToolUse` payloads lack sub-session IDs) and enforces no `maxTurns` or read-byte caps—so `[Readable Roots]` scoping, `.env`/secret exclusions, and read/token budgets remain soft-bounded by the capsule.

## Single-Path Routing (`invoke_subagent(TypeName="research")`)

All Antigravity configurations dispatch 1–3 parallel `invoke_subagent(TypeName="research", Model=<resolved-enum-value>, Role="Read-Only Advisor", Prompt=<6-section probing capsule>)` calls in the same turn, consistent with `SKILL.md` and `skills/ask-advisor/references/host-adapters.md` §2.

### Live Enum Resolution & Short-Name Derivation

At call time, `ask-advisor` reads the current session's live `invoke_subagent.Model` enum dynamically instead of maintaining a static model list. Multi-lane and mixed configs (such as `pro+neon high`) resolve each slot independently:

- **Generic tiers**: `inherit`, `flash_lite`, `flash`, and `pro` pass through directly (`current` maps to `"inherit"`).
- **Effort-less named variants**: Enum entries whose parenthetical does not match an effort level (e.g., `Orchestrator (Neon)`, `Orchestrator (Carbon)`) resolve from lowercase hyphenated short names (`orchestrator-neon`, `orchestrator-carbon`).
- **Multi-effort family models**: Enum entries shaped `"<Model Name> (<Effort>)"` (case-insensitive `Low`/`Medium`/`High`/`XHigh`/`Max`) accept single-lane `<family> <effort>` or `<family>-<effort>` (and unambiguous `<vendor>-<family>` forms without version numbers), plus multi-lane `+` slots `<family>:<effort>`, `<family>-<effort>`, or a shared trailing `<effort>`. When reverse-deriving short-name suggestions, a leading single vendor prefix (such as `Gemini`) is dropped if unambiguous across the live enum; otherwise `<vendor>-<family> <effort>` is kept.

### Preflight, Effort Warnings & Batch Rejection

- **All-slot preflight first**: Every lane slot is checked before dispatching or emitting per-slot effort warnings. If any slot fails validation, the whole batch is rejected with `0` `invoke_subagent` calls.
- **Versioned slugs, ambiguity, and out-of-enum models**: Live-enum matching runs first (so legitimate numbered names such as `GPT-5 (High)` still work if added later). Versioned slugs absent from the live enum (such as `gemini-4-*`, `gemini-3-*`, or `claude-opus-5-5-high`), ambiguous short names, and out-of-enum models (such as `opus` or `sonnet` when absent from the enum) reject the entire batch instead of silently swapping models or falling back to `inherit`. Errors and rewrite hints list compliant short names reverse-derived from the live enum (a targeted rewrite hint for a versioned slug is shown only when the stripped short name exists in the live enum); raw display names with spaces/parentheses are never printed in errors or hints, and single-lane hints never contain `:`.
- **Effort passed to effort-less targets or `-<effort>` slots**: Once preflight passes, if an effort-less target (`inherit`/`flash_lite`/`flash`/`pro` or `orchestrator-neon`/`orchestrator-carbon`) receives non-`current` outer or slot effort, `ask-advisor` keeps that target instead of reverting to `inherit` and warns `"<target> does not support standalone reasoning effort; ignored."` using the compliant short name. If a `-<effort>` slot also receives outer effort, it keeps its own effort and warns that outer effort is ignored per `SKILL.md` §1.3.
- **Branch 1 early warning**: Setting a Branch 1 default that contains a multi-effort family short name without effort (no `-<effort>`, no outer effort, and no non-`current` `:effort`; `:current` still triggers the warning) stores the string verbatim and warns immediately without calling tools to add an effort (e.g., `hydrogen+neon high` or `hydrogen:xhigh+neon:high`). `current`, the 4 generic tiers, and `orchestrator-neon`/`orchestrator-carbon` are exempt.
- **Normal summaries & soft budget**: Capsules include a soft budget hint (recommend `<= 8–10` reads; multi-lane keeps `<= 600~800 tokens / <= 25 lines / 1-sentence conclusion / Top 4 findings / <= 3 unverified`). Post-return summaries may print `short-name -> Resolved Enum Display Name` to confirm routing.

## Known Boundaries After Retiring `swarm`

1. **Live enum only**: Only models listed in the current session's `invoke_subagent.Model` enum can be invoked.
2. **No pre-dispatch quota precheck**: There is no pre-dispatch quota query; exhausted quota surfaces through host errors at call time.
3. **Partial multi-lane failure**: If a lane fails during parallel dispatch, the failed lane and host error are reported honestly without silently swapping models, falling back to `inherit`, or filling the missing slot.
