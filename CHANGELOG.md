# Changelog

**English** | [简体中文](./CHANGELOG_zh.md)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-29

### Changed

- **Antigravity single-path routing**: All single-lane and 1–3 multi-lane Antigravity consultations now run through the native read-only offline `invoke_subagent(TypeName="research")` subagent. Every lane slot resolves dynamically against the session's live `invoke_subagent.Model` enum with no static model list, supporting generic tiers (`inherit`/`flash_lite`/`flash`/`pro`), unversioned family short names (`<family> <effort>`, `<family>-<effort>`, multi-lane `<family>:<effort>`), and effort-less named variants (`orchestrator-neon`, `orchestrator-carbon`).
- **Antigravity validation & warnings**: Passing effort to an effort-less target warns and still runs that target. At call time, versioned slugs absent from the live enum (`gemini-4-*`, `gemini-3-*`), ambiguous short names, and out-of-enum models reject the entire batch (`0` subagent calls) and print compliant short-name rewrite hints instead of raw display names (the config stage still stores strings verbatim). Early warnings when setting a session default without effort now exempt `current`, generic tiers, and effort-less named variants.
- **Gate 4 line-count threshold**: Mandatory pre-delivery review now also triggers when cumulative net changed lines across all non-test code files reach `added + deleted >= 60` in the current turn (even when fewer than 3 files changed), reusing the existing non-test exclusion list with no exemption.
- **Evaluation suite & smoke checklist**: Expanded `tests/evals/cases.json` from 39 to 41 cases (`35 EN + 6 ZH`) with `c40-pre-delivery-60-lines` and `c41-pre-delivery-60-lines-excluded`, and updated `tests/smoke-checklist.md` for single-path Antigravity routing and targeted `--model sonnet --case ...` runs.

### Removed

- **Antigravity `swarm` execution path**: Removed the `swarm`-based multi-agent soft-isolation dispatch path, including prompt-only tool restrictions, pre-dispatch quota prechecks, watchdog timers, board result harvesting, and worker cleanup lifecycles.

### Known Limitations

- **Antigravity boundaries after retiring `swarm`**: Model selection is limited to entries present in the current session's live `invoke_subagent.Model` enum; there is no pre-dispatch quota precheck (exhausted quota surfaces as a host error at call time); partial failures in multi-lane parallel runs are reported as-is without silently swapping models or filling missing lanes.
- **Terminal CLI language**: Raw CLI output from `scripts/install.mjs` and `scripts/advisor-hook.mjs` remains in Chinese in `v0.1.1`; English CLI localization is deferred to a future release (all prompt files, protocol markers, and model-facing hook denials remain in English).

## [0.1.0] - 2026-12-14

### Added

- **Dual-host read-only advisor skill** for Claude Code and Antigravity (`skills/ask-advisor/SKILL.md`), reusing host-native models and subagents with zero third-party API keys and `agentskills.io`-compatible layout plus host-native `disable-model-invocation: true`.
- **Multi-lane concurrent blind review**: up to 3 parallel advisor lanes using compact `+` syntax and per-lane `model:effort` overrides (heterogeneous or homogeneous zero-bias blind review), 3-branch slash command grammar, proactive anti-laziness gates (including mandatory pre-delivery review), and bounded 6-section / 4-section evidence capsules.
- **Optional Claude Code hard-enforcement hooks (`--with-hooks`)**: `ask-advisor-probe` read-only evidence gathering (`Read`/`Grep`/`Glob`) with 10-call / 120 KB / 300-line / 32 KB limits, canonical root & sensitive-path denial, `O_EXCL` concurrency locking, 8-round equivalent session pool (`8/16/24` dispatches for `1/2/3` lanes), fail-closed zero-tool `ask-advisor` fallback, and cumulative session token/cost tracking.
- **Antigravity dual-channel routing**: Channel A (native read-only offline `research`) and Channel B (exact-model / multi-lane `swarm` with prompt soft-isolation, three-tier `models(all=true)` matching, quota precheck, `90s + 210s` two-stage watchdog timers, race-safe board harvesting, and full `kill` cleanup).
- **Zero-dependency installer (`scripts/install.mjs`)**: Node.js `>= 18` ESM installer with conditional host-directory detection, `.bak` backup protection, original EOL preservation when merging `settings.json`, standalone `.ask-advisor/` asset sync, and `npx skills add chenbb8/ask-advisor` compatibility.
- **English protocol & bilingual docs**: English prompt layer (`skills/`, `adapters/`) and direct-to-model hook prompts with user-language reply following, English primary `README.md` + Chinese `README_zh.md`, bilingual `CHANGELOG.md` / `CHANGELOG_zh.md`, `SECURITY.md`, and 39 bilingual evaluation cases (`tests/evals/cases.json`).
- **Cross-platform LF & offline CI**: repository-wide LF normalization and GitHub Actions workflow (`.github/workflows/ci.yml`) running offline unit tests and eval dry-run across `ubuntu-latest` / `windows-latest` and Node `20`, `22`, `24`.

### Known Limitations

- **Antigravity soft cost and isolation boundary**: Antigravity does not provide `maxTurns` or subagent hook enforcement; both Channel A and Channel B run with soft budgets (`cap=soft`), and Channel B depends on prompt-level soft isolation rather than a host tool whitelist.
- **Terminal CLI localization**: Human-facing CLI output from `scripts/install.mjs` and `scripts/advisor-hook.mjs` (`--activate`, `--clear`, `--status`, etc.) remains localized in Chinese in `v0.1.0` (the skill instructs host agents to translate and summarize `--status` in the user's language). English CLI localization is planned for `v0.2.0`.
- **Built-in price table scope**: `MODEL_PRICE_PER_MTOK` in `scripts/lib/hook-policy.mjs` currently includes prefix rates for `claude-opus-5-5`, `claude-sonnet-5-5`, and `claude-fable-5-2`. Unlisted models degrade safely without throwing, still reporting complete token counts and marking USD cost as unestimated or a lower bound.
- **Skill-only installation scope (`npx skills add`)**: `skills.sh` installs only `skills/ask-advisor/` (without Claude Code `agents/` templates or hooks) and writes to `~/.agents/skills/ask-advisor` on Antigravity; never mix `npx skills add` with `scripts/install.mjs`.

[0.1.1]: https://github.com/chenbb8/ask-advisor/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/chenbb8/ask-advisor/releases/tag/v0.1.0
