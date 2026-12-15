# Security Policy

## Read-Only Probing Boundary

`ask-advisor` operates strictly as a read-only advisor. Subagents are not permitted to edit files, run shell commands, browse the web, or spawn nested subagents, and are scoped to explicit readable roots passed in each request capsule.

## Host Enforcement Boundaries

- **Claude Code (`--with-hooks`)**: Enforced by `PreToolUse`, `PostToolUse`, and `Stop` hooks (`scripts/advisor-hook.mjs`).
  - `ask-advisor-probe` is restricted to `Read`, `Grep`, and `Glob` inside canonical readable roots (project root plus `permissions.additionalDirectories`), capped at 10 tool calls, 120 KB total reads, and 300 lines / 32 KB per unpaginated `Read`.
  - Requests targeting out-of-root paths, glob path escapes, or sensitive paths (`.env`, `.env.*`, `id_rsa*`, `.git`, `node_modules`, `*.pem`, `*.key`, `*.p12`, `*.pfx`) are denied fail-closed.
  - Without hooks (or on verification/quota failure), Claude Code falls back fail-closed to the zero-tool `ask-advisor` agent (`maxTurns: 1`).
- **Antigravity**:
  - Channel A uses the native read-only, network-isolated `research` subagent (`cap=soft`).
  - Channel B (`swarm`) has no built-in tool whitelist and relies on prompt-level soft isolation: workers may only use paginated `read_file` inside readable roots and `post_message` for handback, are forbidden from shell/write/edit/web/board reads, and are permanently `kill`-cleaned on completion or abort. After a network drop or forced termination, inspect the Swarm panel for residual workers.

## Sensitive Files & `.gitignore`

Read-only `Grep` scans across a readable root can surface matches from unignored files. Keep credentials, `.env*` files, and private keys listed in `.gitignore` and outside configured readable roots.

## Reporting a Vulnerability

- **Private reports**: Submit a [GitHub Security Advisory](https://github.com/chenbb8/ask-advisor/security/advisories/new) with reproduction steps, host name, and version.
- **General hardening & non-sensitive bugs**: Open a [GitHub Issue](https://github.com/chenbb8/ask-advisor/issues).
- Please avoid publicly disclosing exploitable issues before a fix or mitigation is available.
