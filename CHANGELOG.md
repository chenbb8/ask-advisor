# Changelog

**English** | [简体中文](./CHANGELOG_zh.md)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[0.1.0]: https://github.com/chenbb8/ask-advisor/releases/tag/v0.1.0
