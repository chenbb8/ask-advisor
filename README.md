# ask-advisor

**English** | [简体中文](./README_zh.md)

`ask-advisor` is a read-only second-opinion skill for **Claude Code** and **Antigravity**. It uses the models and native subagents already built into your editor, with no extra API keys, external proxy servers, or MCP Sampling. The bundled scripts rely on Node.js built-ins only.

`skills/ask-advisor/SKILL.md` uses the `agentskills.io` directory layout and sets `disable-model-invocation: true`, so it stays off during normal chat. It activates only when you enter `/ask-advisor`, with 1 to 3 parallel read-only lanes and explicit length and quota limits.

## Example: 2-Lane Blind Review

```text
> /ask-advisor opus:high+sonnet:low ask Is the token refresh lock safe under concurrent 401 retries?

### Parallel Blind Review (opus:high + sonnet:low)
**Conclusion**: Unsafe. Concurrent 401 retries race before `refreshPromise` is assigned, causing duplicate token rotations.
**Assertion Verification**
- A1 | Verdict: False | Evidence: src/auth/client.ts:84
**Findings**
- High | Race window between expiry check and `refreshPromise` assignment (consensus) | Verdict: True | Evidence: src/auth/client.ts:82-89
- High | `finally` clears a newer refresh handle after timeout (opus minority finding) | Verdict: True | Evidence: src/auth/client.ts:104
**Unverified Items**
- Server-side refresh-token grace window (outside readable roots)

[ask-advisor | model=current | effort=current | used=0/5 | if rules lost MUST read /home/dev/.claude/skills/ask-advisor/SKILL.md first | /ask-advisor off to exit]
```

The host agent packs file pointers and risk assertions (`A1`...) into a bounded capsule and sends it to both lanes in parallel. `opus:high+sonnet:low` overrides this call only (`model=current` stays the session default). Explicit `ask` and `?` calls do not count against the `0/5` auto-gate cap, and advisor mode stays active until `/ask-advisor off`.

## How It Works

- **Explicit `/` activation**: Ignores mentions of "advisor" in normal prose and chains with other slash skills (such as `/plan-runner` and `/brainstorm`) without swallowing their arguments.
- **1 to 3 parallel blind lanes**: Combine different models (`opus+sonnet` on Claude Code; `pro+flash` or `helium+neon high` on Antigravity), set per-lane effort (`opus:high+sonnet:low` or `opus:xhigh+sonnet:low` on Claude Code; `helium:xhigh+neon:high` on Antigravity), or run identical lanes (`neon+neon high` on Antigravity) with no pre-assigned pro/con roles. Each multi-lane reply is capped at `<= 600~800 tokens`, `<= 25 lines`, and Top 4 findings so it does not crowd the main context window.
- **Review gates while active**: Once turned on, the host agent declares `[Advisor Gate: <type>]` (`×N` for multi-lane) and consults the advisor at architecture forks, after 2 consecutive identical failures, before high-risk edits, and before delivery (`>= 3` modified non-test code files, `>= 60` cumulative net changed lines `added + deleted >= 60` across non-test code files, or high-risk changes). Auto-gates default to 5 triggers per session (`used=0/5`; explicit `ask`/`?` calls do not increment `used`) and pause at `5/5` to ask before extending or running `/ask-advisor --clear`.
- **Bounded evidence capsules**: Each request stays within `<= 6000 chars` and `<= 200 effective lines`. By default, a 6-section capsule lets the advisor inspect files read-only inside readable roots. On Claude Code without hooks, or once probe quota runs out, the whole batch switches to a 4-section zero-tool capsule with inline snippets only.
- **English protocol, user-language replies**: State anchors, gate prefixes, and capsule headers stay in English so context compaction does not break parsing. Explanations and conclusions use the language you wrote in.

## Installation

Requires **Node.js >= 18** (no third-party npm packages).

### Method 1: Repository Installer (Recommended; required for Claude Code `--with-hooks`)

```bash
git clone https://github.com/chenbb8/ask-advisor.git
cd ask-advisor

# Recommended: installs SKILL.md + agent templates, and enables repo-reading advisor + hard hook limits on Claude Code (hooks are skipped on Antigravity)
node scripts/install.mjs --host all --with-hooks

# Or install without modifying Claude settings.json (Antigravity is unchanged; Claude Code runs in zero-tool snippet-only mode)
node scripts/install.mjs --host all
```

Common installer flags:

```bash
# Preview target paths without writing files
node scripts/install.mjs --host all --with-hooks --dry-run

# Install into a single project instead of $HOME (add --force if target host dirs do not exist yet)
node scripts/install.mjs --host claude --scope project --with-hooks --force
```

By default, `install.mjs` writes only to host directories that already exist on disk (`$HOME/.gemini` and `$HOME/.claude` for `--scope global`; `.agents` and `.claude` for `--scope project`). If neither exists, it writes nothing and exits with code `1` unless `--force` is passed.

The installer also syncs `skills/`, `adapters/`, and `scripts/` to `$HOME/.ask-advisor/` (`%USERPROFILE%\.ask-advisor\` on Windows) for `--scope global`, or `<project>/.ask-advisor/` for `--scope project`. For project installs, add `.ask-advisor/` and `.claude/settings.json.bak` to `.gitignore`. **Do not delete `.ask-advisor/`**: Claude Code hooks run `advisor-hook.mjs` from that directory at runtime. You can delete the temporary `git clone` folder after installation.

To upgrade, pull the latest commit (or clone again) and re-run your original install command (keep `--with-hooks` if enabled before). Existing `advisor-hook.mjs` entries in Claude's `settings.json` update in place while keeping your other hooks and the file's original LF/CRLF line endings. Start a new host session afterward.

### Method 2: Skill-Only via `skills.sh`

```bash
npx skills add chenbb8/ask-advisor
```

> [!WARNING]
> **Pick Method 1 OR Method 2; do not mix both.**
> - **Antigravity**: Method 1 installs globally to `~/.gemini/config/skills/ask-advisor`, while Method 2 (`npx skills add`) installs to `~/.agents/skills/ask-advisor`. Antigravity scans **both** locations, so mixing them leaves duplicate conflicting copies. Delete the old directory before switching methods.
> - **Claude Code**: Method 2 installs `skills/ask-advisor/` only (no `agents/` templates and no hooks). On your first advisor call, the Fail-Closed self-check refuses to run an unrestricted general subagent and prints the built-in 6-line zero-tool fallback agent template. Before switching to Method 1 (`--with-hooks`) for repo-reading probing and hard hook limits, delete the `skills.sh`-installed `ask-advisor` directory (`~/.agents/skills/ask-advisor`, plus `~/.claude/skills/ask-advisor` if present; or `<project>/.agents/skills/ask-advisor` and `<project>/.claude/skills/ask-advisor` for project installs).

## Usage Quick Reference

```text
/ask-advisor                                   # Activate (current/current if off; keeps active config if already on and hints /ask-advisor current)
/ask-advisor current                           # Reset model=current, effort=current (keeps used/limit)
/ask-advisor high                              # Effort-only override: updates effort while keeping current model
/ask-advisor --clear                           # While active: reset auto-gate count (keeps extended limit) and Claude 8-round probe pool (keeps session spend)
/ask-advisor status                            # Show config, auto-gate count, Claude 8-round pool, and estimated session spend
/ask-advisor off                               # Exit advisor mode and remove the state anchor
/ask-advisor opus+sonnet                       # [Claude Code] Set 2-lane heterogeneous default (up to 3 lanes)
/ask-advisor opus:high+sonnet:low ask Is this lock safe?         # [Claude Code] One-shot 2-lane blind review with per-lane effort
/ask-advisor helium:xhigh+neon:high ask Is this lock safe?       # [Antigravity] One-shot 2-lane blind review with per-lane effort
/ask-advisor pro+flash                         # [Antigravity] 2-lane generic-tier native read-only offline subagents
/ask-advisor helium-xhigh                      # [Antigravity] Set single-lane family model with effort suffix as session default
/ask-advisor orchestrator-neon                 # [Antigravity] Set an effort-less named model as session default
/ask-advisor neon high                         # [Antigravity] Set model + effort separately (family models require effort on Antigravity)
/ask-advisor helium+neon high                  # [Antigravity] Set 2-lane default with shared effort (up to 3 lanes)
/ask-advisor neon+neon high ask Audit queue teardown             # [Antigravity] One-shot homogeneous 2-lane blind review (no pro/con roles)
/ask-advisor neon-high Lock or queue here?                       # [Antigravity] First-line question only; following lines stay with main agent
/ask-advisor /plan-runner run auth-refactor                      # Multi-skill chaining: stops parsing before /plan-runner
```

**Syntax notes**: Join multi-lane models with `+` and no spaces (`opus+sonnet`). Colon effort (`opus:high+sonnet:low`, `helium:xhigh+neon:high`) works in multi-lane configs only; use a space (`opus high`, `neon high`) or single-lane hyphen form (`helium-xhigh`, `neon-high`) for one lane. Antigravity accepts unversioned short names (including `<family>-<effort>` and `orchestrator-neon`); passing a versioned slug like `gemini-4-helium-xhigh` at call time rejects the batch and prints compliant short-name rewrite hints. Prompts not ending in `?` or `？`, and questions starting directly with a `/command` when no model config is supplied (e.g., `/ask-advisor ask /compact or /clear: which saves more tokens?`), must use `ask` so `/compact` is not triggered directly.

Three-branch input boundaries:

```text
# Branch 1 (no `ask`, does not end with ? or ？): update default config & activate only; following lines go to main agent
/ask-advisor helium+neon high
continue

# Branch 2 (`ask`): everything after `ask` until end of message (or a new-line known /skill) is sent to the advisor
/ask-advisor ask Why does /api return 502?
/metrics also times out

# Branch 3 (no `ask`, ends with ? or ？): first-line question goes to the advisor; /compact after model config is not triggered
/ask-advisor neon-high Does /compact or /clear save more tokens?
Also bump the banner copyright year to 2026
```

## Host Capability Matrix

| Host | Execution Path | Model & Effort Routing | Read-Only Isolation & Limits | Optional Hook Enforcement |
|---|---|---|---|---|
| **Claude Code** | Native `Agent`. With `--with-hooks` passing self-check, runs repo-reading `ask-advisor-probe`; otherwise (or once quota runs out) switches the whole batch to zero-tool `ask-advisor`. | Passes `model` and `effort` (`low`..`max`), including `opus:xhigh+sonnet:low`. Multi-turn probing downgrades `max` to `xhigh` with a warning; unknown models return native errors. | **Zero-tool**: all tools disabled, `maxTurns: 1`. **Probing**: `Read`/`Grep`/`Glob` only, capped at 10 calls / 120 KB per lane (300 lines or 32 KB per read), 8-round session pool, `maxTurns: 12`. | Installed via `--with-hooks`: global and agent frontmatter hooks enforce read-only paths, per-lane byte/call caps, and session-isolated probe quotas. |
| **Antigravity** | Single-path native read-only offline `invoke_subagent(TypeName="research")` for 1–3 lanes. | Resolves every slot against the live `invoke_subagent.Model` enum (tiers, `<family> <effort>`, `<family>-<effort>`, `orchestrator-neon`/`orchestrator-carbon`). Rejects versioned slugs, ambiguous slots, and out-of-enum models across the batch with short-name hints; warns and still runs when effort is passed to effort-less targets. | Host read-only no-network sandbox (`cap=soft`, no `maxTurns` or read-byte hooks; `[Readable Roots]` and secret exclusions are prompt-soft; no residual workers). | Not installed. Antigravity `PreToolUse` payloads lack subsession IDs, so no placeholder hooks are added. |

> [!NOTE]
> **Cost and security boundaries**
> - **Multi-lane defaults multiply spend**: Keeping 2–3 lanes as your session default runs every lane on each auto-gate (2–3 Opus probing lanes can cost `$0.64–$0.96+` per round). While active, `/ask-advisor --clear` resets both the auto-gate counter and the Claude 8-round probe pool; `/ask-advisor status` keeps cumulative session spend.
> - **Antigravity uses soft boundaries (`cap=soft`)**: All lanes run in the host's native `research` read-only offline sandbox (no residual workers to clean up), but Antigravity installs no subagent hooks and has no `maxTurns` or read-byte caps—`[Readable Roots]` and secret-file exclusions rely on capsule prompts. See [SECURITY.md](./SECURITY.md) and [adapters/antigravity/README.md](./adapters/antigravity/README.md).
> - **Unignored secrets**: Read-only `Grep` scans across a readable root can match files not excluded by `.gitignore`. Keep `.env` and credential files listed in `.gitignore`.

## Protocol Internals

<details>
<summary>Three-tier truncation priority & multi-skill isolation</summary>

1. **`ask` branch (Branch 2)**: Truncates only when a new line starts with a known `/skill` (outside code blocks, colon-led lists, or questions); ordinary paths like `/api` and `/metrics` stay inside the question.
2. **Inline question branch (Branch 3, `?`/`？`)**: Splits out another skill only when zero config tokens precede a known `/skill` directly after `/ask-advisor`. Once model/effort config is supplied, embedded slash tokens in the question (like `/compact`) stay literal.
3. **Config / bare branch (Branch 1)**: Stops parsing immediately at `\n` or any subsequent `/[a-z0-9][a-z0-9:_-]*` token and hands the rest to the next skill. A slash-prefixed token is never stored as `model`.

See [skills/ask-advisor/SKILL.md](./skills/ask-advisor/SKILL.md) for the full grammar.
</details>

<details>
<summary>Claude Code 8-round equivalent pool, O_EXCL lock & hook self-check</summary>

- **Agent tool isolation**: Zero-tool `ask-advisor` pairs `tools: Read` with `disallowedTools: [Read, ...]` (`maxTurns: 1`) so Claude Code disables all tools instead of inheriting defaults from `tools: []`. Probing `ask-advisor-probe` enables `Read`/`Grep`/`Glob` (`maxTurns: 12`) under global `PreToolUse`/`PostToolUse`/`PostToolUseFailure` and agent frontmatter `PreToolUse`/`PostToolUse`/`Stop` hooks.
- **5-point activation self-check (`--activate --selfcheck`)**: Verifies `ask-advisor-probe.md` exists, no `disableAllHooks: true` in `settings*.json`, `PreToolUse` hooks cover `Agent`/`Task`, agent frontmatter hooks include all three `--event` handlers, and no `<ADVISOR_HOOK_SCRIPT>` placeholder remains.
- **8-round equivalent pool & internal `advisor-hook.mjs` CLI**: Session probe budget converts across lane switches (`8 / 16 / 24` dispatches for `1 / 2 / 3` lanes via 48 internal units), serialized across parallel dispatches with an `O_EXCL` lock file. Internal `advisor-hook.mjs` CLI flags (`--activate`, `--lanes`, `--burst`, `--clear`, `--status`, `--verify-probe`, `--deactivate`) manage session-isolated ledgers; if remaining quota cannot cover one full multi-lane round, the first lane rejects the batch so the whole round falls back to zero-tool `ask-advisor` without mixing probed and zero-tool lanes.
- **Runtime verification & extra readable roots**: `--verify-probe` runs once after the first probing round completes (waiting for all lanes on multi-lane calls) and downgrades to `evidence=inline` on `fail`. Add extra directories under `permissions.additionalDirectories` in Claude `settings*.json` to expand canonical readable roots.

See [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md).
</details>

<details>
<summary>Antigravity live-enum routing, short-name resolution & boundaries</summary>

- **Live-enum resolution (no static list)**: Reads the session's live `invoke_subagent.Model` enum dynamically, covering bare generic tiers (`inherit`/`flash_lite`/`flash`/`pro`, with `current` mapping to `inherit`), multi-effort families (`<family> <effort>`, `<family>-<effort>`, multi-lane `<family>:<effort>`), and effort-less named variants (`orchestrator-neon`, `orchestrator-carbon`).
- **All-slot preflight & batch rejection**: Validates every slot before dispatching. Versioned slugs absent from the live enum (such as `gemini-4-*` or `gemini-3-*`), ambiguous short names, and out-of-enum models reject the entire batch (`0` subagent calls; never silently swapping models or falling back to `inherit`) and list compliant short-name candidates without raw display names or single-lane `:`. After preflight passes, passing effort to an effort-less target keeps the target and warns that effort is ignored.
- **Boundaries after retiring `swarm`**: Only models in the current session's live `invoke_subagent.Model` enum can be used; there is no pre-dispatch quota precheck; partial failures in multi-lane runs are reported honestly without silently swapping models or filling missing lanes.

See [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md) and [adapters/antigravity/README.md](./adapters/antigravity/README.md).
</details>

## Known Limitations (v0.1.1)

- **Antigravity live-enum & soft-cap boundaries**: After retiring `swarm`, Antigravity runs solely on `invoke_subagent(TypeName="research")` (`cap=soft`), with three boundaries: (1) only models in the current session's live `invoke_subagent.Model` enum are available; (2) there is no pre-dispatch quota precheck (exhausted quota surfaces as a host error at call time); and (3) partial failures in multi-lane runs are reported as-is without silently swapping models or filling missing lanes.
- **Host extension in `SKILL.md` frontmatter**: `disable-model-invocation: true` is a host-native extension supported by Claude Code and Antigravity outside `agentskills.io`'s core fields; strict third-party `agentskills.io` schema validators may flag it as an unknown key.
- **Cost table coverage (`MODEL_PRICE_PER_MTOK`)**: [`scripts/lib/hook-policy.mjs`](./scripts/lib/hook-policy.mjs) includes built-in prefix pricing for `claude-opus-5-5`, `claude-sonnet-5-5`, and `claude-fable-5-2`. For unlisted models, `advisor-hook.mjs --status` degrades without throwing: it prints full token counts (`input`, `output`, `cache_read`, `cache_creation`) and notes that USD cost cannot be estimated (or is a lower bound when mixed with listed models).
- **CLI stdout language**: Raw CLI output from `scripts/install.mjs` and `scripts/advisor-hook.mjs` (`--activate`, `--clear`, `--status`, etc.) remains in Chinese in `v0.1.1`. All prompt files, protocol markers, and model-facing hook denial messages are in English, and the skill directs host agents to translate `--status` summaries into the user's language instead of pasting raw CLI stdout. English CLI output is deferred to a future release.

## Uninstalling

To remove Claude Code hooks only, delete the `advisor-hook.mjs` entries from `$HOME/.claude/settings.json` (or `<project>/.claude/settings.json` for `--scope project`) and delete `agents/ask-advisor-probe.md` under the same `.claude/` directory. `--with-hooks` creates `settings.json.bak` only on the first edit; restore `settings.json.bak` only if you have not changed other Claude settings since installing, otherwise removing the `advisor-hook.mjs` entries directly avoids overwriting newer settings.

For full removal, clear the Claude hook entries above and delete `~/.claude/skills/ask-advisor`, `~/.claude/agents/ask-advisor*.md`, `~/.gemini/config/skills/ask-advisor`, `~/.agents/skills/ask-advisor` (if installed via `skills.sh`), and `~/.ask-advisor/`. For `--scope project`, delete `<project>/.claude/skills/ask-advisor`, `<project>/.claude/agents/ask-advisor*.md`, `<project>/.agents/skills/ask-advisor`, and `<project>/.ask-advisor/`.

## Testing & Verification

```bash
# 1. Offline deterministic unit tests (explicit file list, compatible across Node 18, 20, 22, and 24)
node --test tests/hook-policy.test.mjs tests/install.test.mjs

# 2. Offline schema & line-budget check for the 41 bilingual SKILL.md eval cases
node tests/evals/run-skill-eval.mjs --dry-run

# 3. Live model evaluation (requires an authenticated claude CLI; incurs API usage)
node tests/evals/run-skill-eval.mjs
```

- Dual-host manual smoke checklist: [tests/smoke-checklist.md](./tests/smoke-checklist.md)
- Release history: [CHANGELOG.md](./CHANGELOG.md)
- Security & enforcement boundaries: [SECURITY.md](./SECURITY.md)

## License

MIT. See [LICENSE](./LICENSE).
