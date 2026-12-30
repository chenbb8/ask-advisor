# Security Policy

## Read-Only Probing Boundary

`ask-advisor` is read-only. Subagents are instructed not to edit files, run shell commands, access the web, or spawn nested subagents, and to keep reads inside the readable roots passed in each request capsule. Enforcement differs by host below.

## Host Enforcement Boundaries

- **Claude Code (`--with-hooks`)**: `PreToolUse`, `PostToolUse`, and `Stop` hooks in `scripts/advisor-hook.mjs` enforce the read-only boundary.
  - `ask-advisor-probe` can call only `Read`, `Grep`, and `Glob` inside canonical readable roots (the project root plus `permissions.additionalDirectories`), capped at 10 tool calls, 120 KB total reads, and 300 lines or 32 KB per unpaginated `Read`.
  - The hook denies out-of-root paths, glob path escapes, and sensitive paths (`.env`, `.env.*`, `id_rsa*`, `.git`, `node_modules`, `*.pem`, `*.key`, `*.p12`, `*.pfx`) fail-closed.
  - Without hooks, or after a verification or quota failure, Claude Code switches fail-closed to the zero-tool `ask-advisor` agent (`maxTurns: 1`).
- **Antigravity**:
  - Every single-lane and 1–3 multi-lane consultation runs in the host's native `research` subagent (`invoke_subagent(TypeName="research")`, `cap=soft`), which Antigravity runs inside a read-only, no-network sandbox without file-edit or nested-subagent tools.
  - `ask-advisor` no longer spawns full-permission `swarm` workers, so there is no residual worker cleanup risk. Because Antigravity installs no hooks (`PreToolUse` payloads lack sub-session IDs), `[Readable Roots]` scoping, sensitive-file exclusions (`.env*`, private keys), tool-level command/web restrictions, read depth, and token spend are soft-bounded by the host sandbox and capsule prompt rather than fail-closed hooks.

## Sensitive Files & `.gitignore`

Read-only `Grep` scans across a readable root can return matches from unignored files, and Antigravity has no hook blocking direct reads of `.env*` or key files. List credentials, `.env*` files, and private keys in `.gitignore`, and keep them outside configured readable roots.

## Reporting a Vulnerability

- **Private reports**: Submit a [GitHub Security Advisory](https://github.com/chenbb8/ask-advisor/security/advisories/new) with reproduction steps, host name, and version.
- **General hardening & non-sensitive bugs**: Open a [GitHub Issue](https://github.com/chenbb8/ask-advisor/issues).
- Do not publicly disclose exploitable issues before a fix or mitigation is available.
