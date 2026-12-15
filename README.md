# ask-advisor

**English** | [简体中文](./README_zh.md)

`ask-advisor` is a read-only second-opinion skill for **Claude Code** and **Antigravity**. It runs on the models and native subagents already built into your host editor, without extra API keys, external proxy servers, or deprecated MCP Sampling. All bundled scripts use Node.js built-ins only.

`skills/ask-advisor/SKILL.md` follows the `agentskills.io` directory layout and sets host-native `disable-model-invocation: true`, keeping the skill dormant during normal chat. It activates only when you explicitly invoke `/ask-advisor`, supporting single-lane checks and up to 3-lane parallel blind reviews under read-only and token-budget guardrails.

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

Here the host agent extracts relevant file pointers and risk assertions (`A1`...) into a bounded capsule for both lanes. `opus:high+sonnet:low` overrides this call only (`model=current` stays the session default), explicit `ask` or `?` calls do not consume the `0/5` proactive auto-gate cap, and advisor mode remains active for subsequent turns until `/ask-advisor off`.

## How It Works

- **Explicit `/` activation**: Ignores casual mentions of "advisor" in prose and chains alongside other slash skills (such as `/plan-runner` and `/brainstorm`) without swallowing their arguments.
- **1 to 3 parallel blind lanes**: Run heterogeneous models (`opus+sonnet` on Claude Code; `pro+flash` or `hydrogen+neon high` on Antigravity), per-lane effort (`opus:high+sonnet:low`, or `opus:xhigh+sonnet:low` on Claude Code), or identical lanes (`neon+neon high` on Antigravity) for independent blind review without pre-assigned pro/con roles. Multi-lane replies cap each lane at `<= 600~800 tokens`, `<= 25 lines`, and Top 4 findings so they do not flood the main context window.
- **Review gates while active**: Once turned on, the host agent declares `[Advisor Gate: <type>]` (`×N` for multi-lane) and consults the advisor at architecture forks, after 2 consecutive identical failures, before high-risk edits, and before delivery (`>= 3` modified non-test code files or high-risk changes). Proactive gates default to a 5-trigger soft cap per session (`used=0/5`; explicit `ask`/`?` calls do not increment `used`) and pause at `5/5` to ask before extending or running `/ask-advisor --clear`.
- **Bounded evidence capsules**: Each request fits within `<= 6000 chars` and `<= 200 effective lines`. By default, a 6-section repo-reading capsule grants read-only access inside readable roots so the advisor can inspect files directly; on Claude Code without hooks (or once probe quota runs out), the batch switches to a 4-section zero-tool snippet-only capsule.
- **English protocol, user-language replies**: State anchors, gate prefixes, and capsule headers stay in English so context compaction does not break parsing; explanations and conclusions match the language you wrote in.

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

By default, `install.mjs` writes only to hosts already present on disk (`$HOME/.gemini` and `$HOME/.claude` for `--scope global`; `.agents` and `.claude` for `--scope project`). If neither target directory exists, nothing is written and the script exits with code `1` unless `--force` is passed.

The installer also syncs `skills/`, `adapters/`, and `scripts/` to `$HOME/.ask-advisor/` (`%USERPROFILE%\.ask-advisor\` on Windows) for `--scope global`, or `<project>/.ask-advisor/` for `--scope project` (for project installs, add `.ask-advisor/` and `.claude/settings.json.bak` to `.gitignore`). **Do not delete `.ask-advisor/`**: Claude Code hooks execute `advisor-hook.mjs` directly from it at runtime. Only the temporary `git clone` directory can be deleted after installation.

To upgrade, pull the latest commit (or clone fresh) and re-run the same command you installed with (keep `--with-hooks` if previously enabled). Existing `advisor-hook.mjs` entries in Claude's `settings.json` are updated in place while preserving your other hooks and the file's original LF/CRLF line endings. Start a new host session afterward.

### Method 2: Skill-Only via `skills.sh`

```bash
npx skills add chenbb8/ask-advisor
```

> [!WARNING]
> **Pick Method 1 OR Method 2; do not mix both.**
> - **Antigravity**: Method 1 installs globally to `~/.gemini/config/skills/ask-advisor`, whereas Method 2 (`npx skills add`) installs to `~/.agents/skills/ask-advisor`. Antigravity scans **both** locations, so mixing them leaves duplicate conflicting skill copies. Delete the old directory before switching methods.
> - **Claude Code**: Method 2 installs `skills/ask-advisor/` only (no `agents/` templates and no hooks). On your first advisor call, the Fail-Closed self-check refuses to run an unrestricted general subagent and prints the built-in 6-line zero-tool fallback agent template. Before switching to Method 1 (`--with-hooks`) for repo-reading probing and hard hook limits, delete the `skills.sh`-installed `ask-advisor` directory (`~/.agents/skills/ask-advisor`, plus `~/.claude/skills/ask-advisor` if present; or `<project>/.agents/skills/ask-advisor` and `<project>/.claude/skills/ask-advisor` for project installs).

## Usage Quick Reference

```text
/ask-advisor                                   # Activate (current/current if off; keeps active config if already on and hints /ask-advisor current)
/ask-advisor current                           # Reset model=current, effort=current (keeps used/limit)
/ask-advisor high                              # Effort-only override: updates effort while keeping current model
/ask-advisor --clear                           # While active: reset proactive count (keeps extended limit) and Claude 8-round probe pool (keeps session spend)
/ask-advisor status                            # Show config, proactive count, Claude 8-round pool, and estimated session spend
/ask-advisor off                               # Exit advisor mode and remove the state anchor
/ask-advisor opus+sonnet                       # [Claude Code] Set 2-lane heterogeneous default (up to 3 lanes)
/ask-advisor opus:high+sonnet:low ask Is this lock safe?       # [Claude Code / Antigravity Ch.B] One-shot 2-lane blind review with per-lane effort
/ask-advisor pro+flash                         # [Antigravity Ch.A] 2-lane native read-only offline subagents
/ask-advisor gemini-4-hydrogen-xhigh           # [Antigravity Ch.B] Set native effort-suffixed slug as session default
/ask-advisor neon high                         # [Antigravity Ch.B] Set model + effort separately (Ch.B requires effort)
/ask-advisor hydrogen+neon high                # [Antigravity Ch.B] Set 2-lane default with shared effort (up to 3 lanes)
/ask-advisor neon+neon high ask Audit queue teardown           # [Antigravity Ch.B] One-shot homogeneous 2-lane blind review (no pro/con roles)
/ask-advisor gemini-4-neon-high Lock or queue here?            # [Antigravity Ch.B] First-line question only; following lines stay with main agent
/ask-advisor /plan-runner run auth-refactor                    # Multi-skill chaining: stops parsing before /plan-runner
```

**Syntax notes**: Join multi-lane models with `+` and no spaces (`opus+sonnet`); colon effort (`opus:high+sonnet:low`) is multi-lane only, so use a space for single-lane (`opus high`). Prompts not ending in `?` or `？`, as well as questions starting directly with a `/command` and zero model config (e.g. `/ask-advisor ask /compact or /clear: which saves more tokens?`), must use `ask` so `/compact` is not triggered directly.

Three-branch input boundaries:

```text
# Branch 1 (no `ask`, does not end with ? or ？): update default config & activate only; following lines go to main agent
/ask-advisor hydrogen+neon high
continue

# Branch 2 (`ask`): everything after `ask` until end of message (or a new-line known /skill) is sent to the advisor
/ask-advisor ask Why does /api return 502?
/metrics also times out

# Branch 3 (no `ask`, ends with ? or ？): first-line question goes to the advisor; /compact after model config is not triggered
/ask-advisor gemini-4-neon-high Does /compact or /clear save more tokens?
Also bump the banner copyright year to 2026
```

## Host Capability Matrix

| Host | Execution Channels | Model & Effort Routing | Read-Only Isolation & Limits | Optional Hook Guardrails |
|---|---|---|---|---|
| **Claude Code** | Native `Agent`. With `--with-hooks` passing self-check, runs repo-reading `ask-advisor-probe`; otherwise (or on quota exhaustion) switches the whole batch to zero-tool `ask-advisor`. | Passes `model` and `effort` (`low`..`max`), including `opus:xhigh+sonnet:low`. Multi-turn probing downgrades `max` to `xhigh` with a warning; unknown models return native errors. | **Zero-tool**: all tools disabled, `maxTurns: 1`. **Probing**: `Read`/`Grep`/`Glob` only, capped at 10 calls / 120 KB per lane (300 lines or 32 KB per read), 8-round session pool, `maxTurns: 12`. | Installed via `--with-hooks`: global and agent frontmatter hooks enforce read-only paths, per-lane byte/call caps, and session-isolated probe quotas. |
| **Antigravity** | **Channel A**: native read-only offline `research` subagent. **Channel B**: native `swarm` workers inspecting file slices via `read_file`. | `current` or tier names (`inherit`/`flash_lite`/`flash`/`pro`) use Channel A (effort ignored with warning). Specific models use Channel B; when setting defaults, effort-less short model names warn immediately. | **Channel A**: host-enforced offline read-only sandbox. **Channel B**: prompt soft-isolation (`read_file` + `post_message` only, no shell/edits/web), active `/swarm` isolation, 300s watchdog, `kill` on exit. | Not installed. Antigravity `PreToolUse` payloads lack subsession IDs, so no placeholder hooks are added. |

> [!NOTE]
> **Cost and security boundaries**
> - **Multi-lane defaults multiply spend**: Keeping 2–3 lanes as your session default runs all lanes on every proactive gate (2–3 Opus probing lanes can cost `$0.64–$0.96+` per round). While active, `/ask-advisor --clear` resets both the proactive gate counter and the Claude 8-round probe pool, whereas `/ask-advisor status` retains cumulative session spend.
> - **Antigravity uses soft caps (`cap=soft`)**: Antigravity does not expose `maxTurns` or subagent tool allowlists for Channel B. After a network drop or manual abort, check the Swarm panel for leftover workers. See [SECURITY.md](./SECURITY.md) and [adapters/antigravity/README.md](./adapters/antigravity/README.md).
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

- **Agent tool isolation**: Zero-tool `ask-advisor` pairs `tools: Read` with `disallowedTools: [Read, ...]` (`maxTurns: 1`) so Claude Code disables all tools rather than inheriting defaults from `tools: []`. Probing `ask-advisor-probe` enables `Read`/`Grep`/`Glob` (`maxTurns: 12`) under global `PreToolUse`/`PostToolUse`/`PostToolUseFailure` and agent frontmatter `PreToolUse`/`PostToolUse`/`Stop` hooks.
- **5-point activation self-check (`--activate --selfcheck`)**: Verifies `ask-advisor-probe.md` exists, no `disableAllHooks: true` in `settings*.json`, `PreToolUse` hooks cover `Agent`/`Task`, agent frontmatter hooks include all three `--event` handlers, and no `<ADVISOR_HOOK_SCRIPT>` placeholder remains.
- **8-round equivalent pool & internal `advisor-hook.mjs` CLI**: Session probe budget scales across lane switches (`8 / 16 / 24` dispatches for `1 / 2 / 3` lanes via 48 internal units), serialized across parallel dispatches with an `O_EXCL` lock file. Internal `advisor-hook.mjs` CLI flags (`--activate`, `--lanes`, `--burst`, `--clear`, `--status`, `--verify-probe`, `--deactivate`) manage session-isolated ledgers; if remaining quota cannot cover one full multi-lane round, the first lane rejects the batch so the whole round falls back to zero-tool `ask-advisor` without mixing probed and zero-tool lanes.
- **Runtime verification & extra readable roots**: `--verify-probe` runs once after the first probing round completes (waiting for all lanes on multi-lane calls) and downgrades to `evidence=inline` on `fail`. Add extra directories under `permissions.additionalDirectories` in Claude `settings*.json` to expand canonical readable roots.

See [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md).
</details>

<details>
<summary>Antigravity Channel B model matching, quota precheck & 90s+210s watchdog</summary>

- **Three-tier `models(all=true)` matching**: (1) Exact `slug` or `display_name` match first; (2) unique `(family, effort)` suffix match; (3) zero or ambiguous matches reject the entire batch with concrete candidates and rewrite hints, without swapping models silently.
- **Quota precheck & active `/swarm` isolation**: Rejects the whole batch if any target lane reports `quota_remaining <= 0%` (without available AI credits). Refuses to cut into an active non-advisor `/swarm` session unless the user explicitly approves downgrading to Channel A.
- **Two-stage `90s + 210s` watchdog & race-safe harvesting**: Schedules one `90s` health check (`TimerCondition="never"`). If any lane is still `working` at 90s, extends by `210s` (300s total cap). Before marking a `waiting`/`stopped` worker as failed, verifies `member.last_post_seq` and `status.head` to prevent dropping a just-posted result. Permanently `kill`s all `advisor-<N>` workers and cancels active timers on completion, timeout, or user abort.

See [skills/ask-advisor/references/host-adapters.md](./skills/ask-advisor/references/host-adapters.md) and [adapters/antigravity/README.md](./adapters/antigravity/README.md).
</details>

## Known Limitations (v0.1.0)

- **Host extension in `SKILL.md` frontmatter**: `disable-model-invocation: true` is a host-native extension supported by Claude Code and Antigravity outside `agentskills.io`'s core fields; strict third-party `agentskills.io` schema validators may flag it as an unknown key.
- **Cost table coverage (`MODEL_PRICE_PER_MTOK`)**: [`scripts/lib/hook-policy.mjs`](./scripts/lib/hook-policy.mjs) includes built-in prefix pricing for `claude-opus-5-5`, `claude-sonnet-5-5`, and `claude-fable-5-2`. For unlisted models, `advisor-hook.mjs --status` degrades safely without throwing: it prints full token counts (`input`, `output`, `cache_read`, `cache_creation`) and notes that USD cost cannot be estimated (or is a lower bound when mixed with listed models).
- **CLI stdout language**: Raw CLI output from `scripts/install.mjs` and `scripts/advisor-hook.mjs` (`--activate`, `--clear`, `--status`, etc.) remains in Chinese in `v0.1.0`. All prompt files, protocol markers, and model-facing hook denial messages are in English, and the skill directs host agents to translate `--status` summaries into the user's language rather than pasting raw CLI stdout. English CLI output is planned for `v0.2.0`.

## Uninstalling

To remove Claude Code hooks only, delete the `advisor-hook.mjs` entries from `$HOME/.claude/settings.json` (or `<project>/.claude/settings.json` for `--scope project`) and remove `agents/ask-advisor-probe.md` under the same `.claude/` directory. `--with-hooks` creates `settings.json.bak` only on the first edit; restore `settings.json.bak` only if you have not changed other Claude settings since installing, otherwise removing the `advisor-hook.mjs` entries directly avoids overwriting newer settings.

For full removal, clear any Claude hook entries above and delete `~/.claude/skills/ask-advisor`, `~/.claude/agents/ask-advisor*.md`, `~/.gemini/config/skills/ask-advisor`, `~/.agents/skills/ask-advisor` (if installed via `skills.sh`), and `~/.ask-advisor/` (for `--scope project`, delete `<project>/.claude/skills/ask-advisor`, `<project>/.claude/agents/ask-advisor*.md`, `<project>/.agents/skills/ask-advisor`, and `<project>/.ask-advisor/`).

## Testing & Verification

```bash
# 1. Offline deterministic unit tests (explicit file list, compatible across Node 18, 20, 22, and 24)
node --test tests/hook-policy.test.mjs tests/install.test.mjs

# 2. Offline schema & line-budget check for the 39 bilingual SKILL.md eval cases
node tests/evals/run-skill-eval.mjs --dry-run

# 3. Live model evaluation (requires an authenticated claude CLI; incurs API usage)
node tests/evals/run-skill-eval.mjs
```

- Dual-host manual smoke checklist: [tests/smoke-checklist.md](./tests/smoke-checklist.md)
- Release history: [CHANGELOG.md](./CHANGELOG.md)
- Security & enforcement boundaries: [SECURITY.md](./SECURITY.md)

## License

MIT. See [LICENSE](./LICENSE).
