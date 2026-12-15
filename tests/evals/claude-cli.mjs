/**
 * Shared helper for launching the local claude CLI (used by offline/live model eval scripts).
 * - Strips parent-session env vars to avoid inheriting reasoning effort, session identity, etc.;
 * - Allowlist-validates arguments, rejecting whitespace, quotes, &, %, or other shell metacharacters;
 * - On Windows, claude is an npm-generated .cmd wrapper and cannot be spawned directly without a shell (EINVAL),
 *   so allowlisted arguments are joined into a single command string for the shell without passing an args array (avoids DEP0190);
 * - Sends prompt via stdin; timeout counts as failure with no auto-retry to avoid duplicate billing.
 */

import { spawnSync } from "node:child_process";

export const CLAUDE_COMMAND = "claude";
export const SAFE_CLAUDE_ARG_REGEX = /^[A-Za-z0-9_\-.,:=\\/]+$/;
export const STRIPPED_ENV_EXACT = Object.freeze(["CLAUDECODE"]);
export const STRIPPED_ENV_PREFIXES = Object.freeze(["CLAUDE_CODE_", "CLAUDE_EFFORT"]);
export const MAX_CLAUDE_OUTPUT_BYTES = 256 * 1024 * 1024;

/**
 * 复制一份环境变量并删掉父会话注入的 claude 相关设置。
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function buildClaudeEnv(env) {
  if (!env || typeof env !== "object") {
    throw new TypeError("buildClaudeEnv 需要环境变量对象。");
  }
  const result = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") {
      continue;
    }
    const upper = name.toUpperCase();
    if (STRIPPED_ENV_EXACT.includes(upper)) {
      continue;
    }
    if (STRIPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      continue;
    }
    result[name] = value;
  }
  return result;
}

/**
 * 校验参数数组：每个参数都必须是非空字符串且命中白名单。
 * @param {unknown} args
 */
export function assertSafeClaudeArgs(args) {
  if (!Array.isArray(args)) {
    throw new TypeError("claude 参数必须是字符串数组。");
  }
  args.forEach((arg, index) => {
    if (typeof arg !== "string" || !SAFE_CLAUDE_ARG_REGEX.test(arg)) {
      throw new Error(
        `claude 参数第 ${index + 1} 个不在白名单内（只允许字母、数字与 _-.,:=\\/）：${JSON.stringify(arg)}`
      );
    }
  });
}

/**
 * 把命令与已通过白名单的参数拼成一条命令字符串（Windows 下交给 shell 执行）。
 * @param {string} command
 * @param {string[]} args
 * @returns {string}
 */
export function buildCommandLine(command, args) {
  if (typeof command !== "string" || command.length === 0) {
    throw new TypeError("命令名不能为空。");
  }
  assertSafeClaudeArgs([command]);
  assertSafeClaudeArgs(args);
  return [command, ...args].join(" ");
}

/**
 * 启动 claude CLI，prompt 走 stdin。
 * @param {{ args: string[], input: string, cwd: string, timeoutMs: number, env?: Record<string, string | undefined> }} options
 * @returns {{ status: number | null, stdout: string, stderr: string, errorCode: string | null }}
 */
export function spawnClaude(options) {
  const { args, input, cwd, timeoutMs } = options ?? {};
  assertSafeClaudeArgs(args);
  if (typeof input !== "string") {
    throw new TypeError("spawnClaude 的 input 必须是字符串。");
  }
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new TypeError("spawnClaude 需要工作目录 cwd。");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("spawnClaude 的 timeoutMs 必须是正整数。");
  }

  const spawnOptions = {
    input,
    cwd,
    env: buildClaudeEnv(options.env ?? process.env),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: MAX_CLAUDE_OUTPUT_BYTES,
    windowsHide: true,
  };
  const res =
    process.platform === "win32"
      ? spawnSync(buildCommandLine(CLAUDE_COMMAND, args), { ...spawnOptions, shell: true })
      : spawnSync(CLAUDE_COMMAND, args, spawnOptions);

  return {
    status: typeof res.status === "number" ? res.status : null,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    errorCode: res.error ? res.error.code || res.error.message : res.signal ? `SIGNAL_${res.signal}` : null,
  };
}
