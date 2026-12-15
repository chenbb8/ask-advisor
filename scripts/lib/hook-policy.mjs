/**
 * ask-advisor Hook 核心纯策略模块（无宿主 I/O 依赖）
 */

import path from "node:path";

export const MAX_CONTEXT_CHARS = 6000;
export const MAX_CODE_LINES = 200;
export const STUCK_FAILURE_THRESHOLD = 2;
export const STATE_TTL_MS = 4 * 60 * 60 * 1000;
export const ADVISOR_TARGET_REGEX = /ask-advisor/i;

export const PROBE_AGENT_NAME = "ask-advisor-probe";
export const PROBE_AGENT_REGEX = /(?:^|:)ask-advisor-probe$/i;
export const PROBE_MAX_TOOL_CALLS = 10;
export const PROBE_MAX_READ_BYTES = 122880;
export const PROBE_LARGE_FILE_LINES = 300;
export const PROBE_MAX_SINGLE_READ_BYTES = 32768;
export const MAX_PROBE_DISPATCHES_PER_SESSION = 8;
export const MAX_ADVISOR_LANES = 3;
export const PROBE_QUOTA_UNITS_PER_SESSION = 48;
export const LANE_QUOTA_UNIT_COST = Object.freeze({ 1: 6, 2: 3, 3: 2 });
export const BURST_TTL_MS = 300 * 1000;
export const CONCURRENT_BATCH_WINDOW_MS = 60 * 1000;
export const MAX_BYTES_WALK_DEPTH = 32;
export const MAX_GLOB_EXPANSION = 128;
export const LEDGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const FALLBACK_MATCH_TTL_MS = 24 * 60 * 60 * 1000;
export const USAGE_READ_RETRY_COUNT = 3;
export const USAGE_READ_RETRY_DELAY_MS = 300;
export const VERIFY_MAX_CONSECUTIVE_UNKNOWN = 2;

export const PROBE_READ_TOOLS = new Set(["read", "grep", "glob"]);
export const PROBE_PASSTHROUGH_TOOLS = new Set(["subagenthandback"]);
export const PROBE_HANDBACK_HINT = "Immediately call SubagentHandback to return your existing evidence and conclusions.";
export const SENSITIVE_PATH_REGEX =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|id_rsa[^\\/]*|\.git|node_modules)(?:$|[\\/])|\.(?:pem|key|p12|pfx)$/i;

export const MODEL_PRICE_PER_MTOK = Object.freeze([
  Object.freeze({
    pattern: /^claude-opus-5-5(?:-|$)/i,
    input: 4,
    cacheRead: 0.2,
    cacheWrite: 5,
    output: 20,
  }),
  Object.freeze({
    pattern: /^claude-sonnet-5-5(?:-|$)/i,
    input: 2,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    output: 10,
  }),
  Object.freeze({
    pattern: /^claude-fable-5-2(?:-|$)/i,
    input: 8,
    cacheRead: 0.2,
    cacheWrite: 10,
    output: 40,
  }),
]);

export const FORBIDDEN_ADVISOR_TOOLS = new Set([
  "bash",
  "powershell",
  "shell",
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "delete",
  "agent",
  "task",
  "run_command",
  "edit_file",
  "write_file",
]);

const CODE_FENCE_REGEX = /^\s*```/;

/**
 * 统计文本有效行数：取三反引号围栏代码块总行数与全文非空行数的最大值，
 * 防止在单个短代码块外粘贴大段裸代码绕过预算校验。
 * @param {unknown} text
 * @returns {number}
 */
export function countEffectiveLines(text) {
  if (typeof text !== "string" || text.length === 0) {
    return 0;
  }
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let fencedLines = 0;
  let nonEmptyLines = 0;

  for (const line of lines) {
    if (line.trim().length > 0) {
      nonEmptyLines += 1;
    }
    if (CODE_FENCE_REGEX.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      fencedLines += 1;
    }
  }

  return Math.max(fencedLines, nonEmptyLines);
}

/**
 * 评估 PreToolUse / subagentStart 是否允许放行。
 * @param {object} input
 * @param {string} [input.toolName]
 * @param {string} [input.targetName]
 * @param {string} [input.promptText]
 * @param {boolean} [input.isAdvisorSubagent]
 * @returns {{ allow: boolean, code: string, reason: string }}
 */
export function evaluatePreToolUse(input = {}) {
  const toolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
  const targetName = typeof input.targetName === "string" ? input.targetName.trim() : "";
  const promptText = typeof input.promptText === "string" ? input.promptText : "";
  const isAdvisorSubagent = Boolean(input.isAdvisorSubagent);

  if (isAdvisorSubagent && FORBIDDEN_ADVISOR_TOOLS.has(toolName.toLowerCase())) {
    return {
      allow: false,
      code: "ADVISOR_FORBIDDEN_TOOL",
      reason: "ask-advisor must not perform write operations, execute commands, or recursively spawn subagents.",
    };
  }

  if (ADVISOR_TARGET_REGEX.test(targetName)) {
    const effectiveLines = countEffectiveLines(promptText);
    if (promptText.length > MAX_CONTEXT_CHARS || effectiveLines > MAX_CODE_LINES) {
      return {
        allow: false,
        code: "CONTEXT_BUDGET_EXCEEDED",
        reason: `Context passed to ask-advisor exceeds the budget (current ${promptText.length} chars / ${effectiveLines} effective lines; limit ${MAX_CONTEXT_CHARS} chars / ${MAX_CODE_LINES} effective lines). Trim it using the capsule template in SKILL.md §4 and retry.`,
      };
    }
  }

  return {
    allow: true,
    code: "ALLOW",
    reason: "",
  };
}

/**
 * 评估 PostToolUse / PostToolUseFailure 是否触发连续卡壳提醒。
 * - 支持 TTL（默认 STATE_TTL_MS = 4h），超期自动视作未激活并清零防僵尸状态；
 * - 非执行类工具（toolCategory !== "exec"）成功绝不清零连败计数；
 * - 执行类工具成功仅当 commandSignature 匹配 lastCommandSig（或为空通配）才清零。
 * @param {object} event
 * @param {boolean} event.failed
 * @param {string} [event.errorSignature]
 * @param {string} [event.toolCategory]
 * @param {string} [event.commandSignature]
 * @param {boolean} [event.active]
 * @param {boolean} [event.alwaysRemind]
 * @param {number} [event.now]
 * @param {number} [event.ttlMs]
 * @param {object} [prevState]
 * @returns {{ remind: boolean, message: string, nextState: { active: boolean, consecutiveFailures: number, lastErrorSig: string, lastCommandSig: string, updatedAt: number } }}
 */
export function evaluatePostToolUse(event = {}, prevState = {}) {
  const now = typeof event.now === "number" && Number.isFinite(event.now) ? event.now : Date.now();
  const ttlMs =
    typeof event.ttlMs === "number" && Number.isFinite(event.ttlMs) && event.ttlMs > 0
      ? event.ttlMs
      : STATE_TTL_MS;

  const prevUpdatedAt =
    typeof prevState.updatedAt === "number" && Number.isFinite(prevState.updatedAt)
      ? prevState.updatedAt
      : null;
  const isExpired = prevUpdatedAt !== null && now - prevUpdatedAt > ttlMs;

  const prevActive = Boolean(prevState.active);
  const baseState = isExpired
    ? {
        active: false,
        consecutiveFailures: 0,
        lastErrorSig: "",
        lastCommandSig: "",
        updatedAt: now,
      }
    : {
        active: prevActive,
        consecutiveFailures: Number.isInteger(prevState.consecutiveFailures)
          ? prevState.consecutiveFailures
          : 0,
        lastErrorSig: typeof prevState.lastErrorSig === "string" ? prevState.lastErrorSig : "",
        lastCommandSig:
          typeof prevState.lastCommandSig === "string" ? prevState.lastCommandSig : "",
        updatedAt: prevUpdatedAt ?? now,
      };

  // 若先前激活态已超 TTL，即便调用方透传了旧的 prevState.active，仍按过期视作未激活
  const active =
    isExpired && prevActive
      ? false
      : typeof event.active === "boolean"
        ? event.active
        : baseState.active;
  const alwaysRemind = Boolean(event.alwaysRemind);

  if (!active && !alwaysRemind) {
    return {
      remind: false,
      message: "",
      nextState: {
        ...baseState,
        active: false,
        updatedAt: isExpired ? now : baseState.updatedAt,
      },
    };
  }

  const toolCategory =
    typeof event.toolCategory === "string" && event.toolCategory.trim().length > 0
      ? event.toolCategory.trim().toLowerCase()
      : "exec";
  const cmdSig =
    typeof event.commandSignature === "string" ? event.commandSignature.trim().slice(0, 160) : "";

  if (!event.failed) {
    // 非执行类工具（如 Edit/Write）成功绝不清零计数
    if (toolCategory !== "exec") {
      return {
        remind: false,
        message: "",
        nextState: {
          ...baseState,
          active,
          updatedAt: now,
        },
      };
    }

    // 执行类工具成功：仅当 commandSignature 为空通配、上次未记录命令签名、或与上次失败命令匹配时才清零
    const shouldClear =
      cmdSig.length === 0 ||
      baseState.lastCommandSig.length === 0 ||
      cmdSig === baseState.lastCommandSig;

    if (!shouldClear) {
      return {
        remind: false,
        message: "",
        nextState: {
          ...baseState,
          active,
          updatedAt: now,
        },
      };
    }

    return {
      remind: false,
      message: "",
      nextState: {
        active,
        consecutiveFailures: 0,
        lastErrorSig: "",
        lastCommandSig: "",
        updatedAt: now,
      },
    };
  }

  const sig =
    typeof event.errorSignature === "string" && event.errorSignature.trim().length > 0
      ? event.errorSignature.trim().slice(0, 160)
      : cmdSig || "unknown-failure";

  const isSameFailure =
    (cmdSig.length > 0 && baseState.lastCommandSig.length > 0 && cmdSig === baseState.lastCommandSig) ||
    baseState.lastErrorSig === sig;

  const nextFailures = isSameFailure ? baseState.consecutiveFailures + 1 : 1;

  const nextState = {
    active,
    consecutiveFailures: nextFailures,
    lastErrorSig: sig,
    lastCommandSig: cmdSig,
    updatedAt: now,
  };

  if (nextFailures >= STUCK_FAILURE_THRESHOLD) {
    return {
      remind: true,
      message: `[ask-advisor] The same failure has occurred ${nextFailures} times in a row. Per the stuck-loop gate, pause trial-and-error edits and distill a minimal capsule to consult the advisor.`,
      nextState,
    };
  }

  return {
    remind: false,
    message: "",
    nextState,
  };
}

// ---------- 取证顾问纯策略（预算、路径与敏感拦截、账本汇总、核验判定） ----------

const BYTES_PER_KB = 1024;
const TOKENS_PER_MILLION = 1_000_000;
const PROBE_READ_MIN_LIMIT = 1;
const MAX_GLOB_EXPAND_STEPS = MAX_GLOB_EXPANSION * 4;
const MAX_SPECIFIC_CHAR_CLASS_SIZE = 6;

const WINDOWS_EXTENDED_UNC_REGEX = /^(?:\\\\\?\\|\/\/\?\/)unc[\\/]/i;
const WINDOWS_EXTENDED_PREFIX_REGEX = /^(?:\\\\\?\\|\/\/\?\/)/;
const WINDOWS_DRIVE_ROOT_REGEX = /^[A-Za-z]:\/$/;
const WINDOWS_DRIVE_SEGMENT_REGEX = /^[A-Za-z]:$/;
const WINDOWS_DRIVE_PREFIX_REGEX = /^([A-Za-z]:)(.+)$/;
const WINDOWS_DRIVE_ANY_REGEX = /[A-Za-z]:/;
const NTFS_ADS_REGEX = /:.*$/;
const TRAILING_DOTS_OR_SPACES_REGEX = /[. ]+$/;
const GLOB_CHAR_RANGE_REGEX = /^([a-zA-Z])\.\.([a-zA-Z])$/;
const GLOB_NUM_RANGE_REGEX = /^(-?\d+)\.\.(-?\d+)$/;

const SENSITIVE_SEGMENT_SPECS = Object.freeze([
  Object.freeze({ target: ".env", minSpecific: 3, suffixMode: "none" }),
  Object.freeze({ target: ".env.", minSpecific: 4, suffixMode: "any" }),
  Object.freeze({ target: ".git", minSpecific: 3, suffixMode: "none" }),
  Object.freeze({ target: "id_rsa", minSpecific: 4, suffixMode: "any" }),
  Object.freeze({ target: "node_modules", minSpecific: 9, suffixMode: "none" }),
]);

const SENSITIVE_EXTENSION_SPECS = Object.freeze([
  Object.freeze({ target: ".pem", minSpecific: 3 }),
  Object.freeze({ target: ".key", minSpecific: 3 }),
  Object.freeze({ target: ".p12", minSpecific: 3 }),
  Object.freeze({ target: ".pfx", minSpecific: 3 }),
]);

/**
 * 递归累加值中所有字符串叶子的 UTF-8 字节数；非字符串叶子计 0；防循环引用与过深嵌套。
 * @param {unknown} value
 * @returns {number}
 */
export function utf8BytesOfStrings(value) {
  const seen = new Set();
  let total = 0;
  const walk = (node, depth) => {
    if (typeof node === "string") {
      total += Buffer.byteLength(node, "utf8");
      return;
    }
    if (!node || typeof node !== "object" || depth >= MAX_BYTES_WALK_DEPTH || seen.has(node)) {
      return;
    }
    seen.add(node);
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      walk(child, depth + 1);
    }
  };
  walk(value, 0);
  return total;
}

/**
 * 判断代理名是否为只读取证顾问（先 trim 再仅匹配 PROBE_AGENT_REGEX）。
 * @param {unknown} name
 * @returns {boolean}
 */
export function isProbeAgent(name) {
  if (typeof name !== "string") {
    return false;
  }
  const trimmed = name.trim();
  return trimmed.length > 0 && PROBE_AGENT_REGEX.test(trimmed);
}

/**
 * 判断工具名是否为取证允许的只读工具（大小写无关）。
 * @param {unknown} toolName
 * @returns {boolean}
 */
export function isProbeReadTool(toolName) {
  if (typeof toolName !== "string") {
    return false;
  }
  return PROBE_READ_TOOLS.has(toolName.trim().toLowerCase());
}

/**
 * 判断工具名是否为取证早退放行工具（如 SubagentHandback，大小写无关）。
 * @param {unknown} toolName
 * @returns {boolean}
 */
export function isProbePassthroughTool(toolName) {
  if (typeof toolName !== "string") {
    return false;
  }
  return PROBE_PASSTHROUGH_TOOLS.has(toolName.trim().toLowerCase());
}

function stripWindowsExtendedPrefix(inputPath) {
  const s = String(inputPath ?? "");
  if (WINDOWS_EXTENDED_UNC_REGEX.test(s)) {
    return `\\\\${s.replace(WINDOWS_EXTENDED_UNC_REGEX, "")}`;
  }
  if (WINDOWS_EXTENDED_PREFIX_REGEX.test(s)) {
    return s.replace(WINDOWS_EXTENDED_PREFIX_REGEX, "");
  }
  return s;
}

/**
 * 规范化可比路径：先剥离 Windows \\?\UNC\（转为 \\）与 \\?\ 前缀，再统一斜杠、去尾斜杠、Windows 忽略大小写。
 * @param {string} inputPath
 * @param {string} [platform]
 * @returns {string}
 */
export function normalizeComparablePath(inputPath, platform = process.platform) {
  let s = stripWindowsExtendedPrefix(inputPath).replace(/\\/g, "/");
  if (!WINDOWS_DRIVE_ROOT_REGEX.test(s) && s !== "/") {
    s = s.replace(/\/+$/, "");
  }
  return platform === "win32" ? s.toLowerCase() : s;
}

/**
 * 判断绝对路径是否落在任一允许根之下（含根本身），防止前缀穿透（如 main2 匹配 main）。
 * @param {unknown} target
 * @param {unknown} roots
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isPathWithinRoots(target, roots, platform = process.platform) {
  if (typeof target !== "string" || target.trim().length === 0 || !Array.isArray(roots)) {
    return false;
  }
  const t = normalizeComparablePath(target, platform);
  return roots.some((root) => {
    if (typeof root !== "string" || root.trim().length === 0) {
      return false;
    }
    const r = normalizeComparablePath(root, platform);
    return t === r || t.startsWith(r.endsWith("/") ? r : `${r}/`);
  });
}

function normalizeSensitiveSegment(seg) {
  const withoutAds = seg.replace(NTFS_ADS_REGEX, "");
  if (withoutAds === "." || withoutAds === "..") {
    return withoutAds;
  }
  return withoutAds.replace(TRAILING_DOTS_OR_SPACES_REGEX, "");
}

function isSingleSensitivePath(inputPath) {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    return false;
  }
  const unified = stripWindowsExtendedPrefix(inputPath).replace(/\\/g, "/");
  if (SENSITIVE_PATH_REGEX.test(unified)) {
    return true;
  }
  const rawSegments = unified.split("/");
  const normalizedSegments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (i === 0 && WINDOWS_DRIVE_SEGMENT_REGEX.test(seg)) {
      normalizedSegments.push(seg);
      continue;
    }
    if (i === 0 && WINDOWS_DRIVE_PREFIX_REGEX.test(seg)) {
      const match = WINDOWS_DRIVE_PREFIX_REGEX.exec(seg);
      normalizedSegments.push(match[1], normalizeSensitiveSegment(match[2]));
      continue;
    }
    normalizedSegments.push(normalizeSensitiveSegment(seg));
  }
  return SENSITIVE_PATH_REGEX.test(normalizedSegments.join("/"));
}

/**
 * 敏感路径双检：逐路径段保留合法 Windows 盘符后剥离单/双冒号 NTFS ADS（:.*$）与非 ./.. 段的尾部点/空格，
 * 同时检查软链展开前的 rawPath 与展开后的 canonicalPath，任一命中即返回 true。
 * @param {unknown} rawPath
 * @param {unknown} [canonicalPath]
 * @returns {boolean}
 */
export function isSensitivePath(rawPath, canonicalPath) {
  return isSingleSensitivePath(rawPath) || isSingleSensitivePath(canonicalPath);
}

function findBracketEnd(str, start) {
  let idx = start + 1;
  if (idx < str.length && (str[idx] === "!" || str[idx] === "^")) {
    idx += 1;
  }
  if (idx < str.length && str[idx] === "]") {
    idx += 1;
  }
  while (idx < str.length) {
    if (str[idx] === "]") {
      return idx;
    }
    idx += 1;
  }
  return -1;
}

function findTopLevelBrace(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === "[") {
      const endBracket = findBracketEnd(str, i);
      if (endBracket >= 0) {
        i = endBracket;
      }
      continue;
    }
    if (str[i] !== "{") {
      continue;
    }
    let depth = 0;
    const parts = [];
    let partStart = i + 1;
    for (let j = i; j < str.length; j += 1) {
      if (str[j] === "[") {
        const endBracket = findBracketEnd(str, j);
        if (endBracket >= 0) {
          j = endBracket;
        }
        continue;
      }
      if (str[j] === "{") {
        depth += 1;
      } else if (str[j] === "}") {
        depth -= 1;
        if (depth === 0) {
          parts.push(str.slice(partStart, j));
          return { start: i, end: j, parts };
        }
      } else if (str[j] === "," && depth === 1) {
        parts.push(str.slice(partStart, j));
        partStart = j + 1;
      }
    }
    return { start: i, end: -1, parts: [] };
  }
  return null;
}

function expandSingleBracePart(rawPart, maxExpansion) {
  const charRange = GLOB_CHAR_RANGE_REGEX.exec(rawPart);
  if (charRange) {
    const from = charRange[1].charCodeAt(0);
    const to = charRange[2].charCodeAt(0);
    const count = Math.abs(to - from) + 1;
    if (count > maxExpansion) {
      return { overflow: true, parts: [] };
    }
    const step = from <= to ? 1 : -1;
    const parts = [];
    for (let code = from; step > 0 ? code <= to : code >= to; code += step) {
      parts.push(String.fromCharCode(code));
    }
    return { overflow: false, parts };
  }
  const numRange = GLOB_NUM_RANGE_REGEX.exec(rawPart);
  if (numRange) {
    const from = Number(numRange[1]);
    const to = Number(numRange[2]);
    const count = Math.abs(to - from) + 1;
    if (!Number.isSafeInteger(count) || count > maxExpansion) {
      return { overflow: true, parts: [] };
    }
    const step = from <= to ? 1 : -1;
    const parts = [];
    for (let n = from; step > 0 ? n <= to : n >= to; n += step) {
      parts.push(String(n));
    }
    return { overflow: false, parts };
  }
  return { overflow: false, parts: [rawPart] };
}

function expandGlobBraces(pattern, maxExpansion = MAX_GLOB_EXPANSION) {
  const queue = [pattern];
  const rawResult = [];
  let steps = 0;

  while (queue.length > 0) {
    steps += 1;
    if (steps > MAX_GLOB_EXPAND_STEPS) {
      return { overflow: true, variants: [] };
    }
    const cur = queue.shift();
    const brace = findTopLevelBrace(cur);
    if (!brace) {
      rawResult.push(cur);
      if (rawResult.length > maxExpansion) {
        return { overflow: true, variants: [] };
      }
      continue;
    }
    if (brace.end === -1) {
      // 未闭合花括号：保留原文并按 [{},] 拆分分支防御检查
      const fragments = [cur, ...cur.split(/[{},]/)].filter((s) => s.length > 0);
      for (const frag of fragments) {
        rawResult.push(frag);
        if (rawResult.length > maxExpansion) {
          return { overflow: true, variants: [] };
        }
      }
      continue;
    }
    const prefix = cur.slice(0, brace.start);
    const suffix = cur.slice(brace.end + 1);
    let branchParts = brace.parts;
    if (brace.parts.length === 1) {
      const single = expandSingleBracePart(brace.parts[0], maxExpansion);
      if (single.overflow) {
        return { overflow: true, variants: [] };
      }
      branchParts = single.parts;
    }
    for (const part of branchParts) {
      queue.push(`${prefix}${part}${suffix}`);
      if (queue.length + rawResult.length > maxExpansion) {
        return { overflow: true, variants: [] };
      }
    }
  }

  const deduped = new Set();
  for (const item of rawResult) {
    deduped.add(item);
    if (item.includes("}") || item.includes("{")) {
      for (const frag of item.split(/[{},]/)) {
        if (frag.length > 0) {
          deduped.add(frag);
          if (deduped.size > maxExpansion) {
            return { overflow: true, variants: [] };
          }
        }
      }
    }
  }
  return { overflow: false, variants: [...deduped] };
}

function buildGlobViews(pattern) {
  const pathSepView = pattern.replace(/\\/g, "/");
  const unescapedView = pattern.replace(/\\(.)/g, "$1");
  return pathSepView === unescapedView ? [pathSepView] : [pathSepView, unescapedView];
}

function parseCharClass(body) {
  let idx = 0;
  let negated = false;
  if (idx < body.length && (body[idx] === "!" || body[idx] === "^")) {
    negated = true;
    idx += 1;
  }
  const chars = new Set();
  const ranges = [];
  let cardinality = 0;
  while (idx < body.length) {
    if (idx + 2 < body.length && body[idx + 1] === "-") {
      const lo = body.charCodeAt(idx);
      const hi = body.charCodeAt(idx + 2);
      if (lo <= hi) {
        ranges.push([lo, hi]);
        cardinality += hi - lo + 1;
      } else {
        chars.add(body[idx]);
        chars.add("-");
        chars.add(body[idx + 2]);
        cardinality += 3;
      }
      idx += 3;
      continue;
    }
    chars.add(body[idx]);
    cardinality += 1;
    idx += 1;
  }
  const specific = !negated && cardinality > 0 && cardinality <= MAX_SPECIFIC_CHAR_CLASS_SIZE;
  return {
    type: "class",
    negated,
    chars,
    ranges,
    cardinality: negated ? 1 : Math.max(1, cardinality),
    specific,
  };
}

function charClassContainsChar(tok, ch) {
  if (tok.chars.has(ch)) {
    return true;
  }
  const code = ch.charCodeAt(0);
  for (const [lo, hi] of tok.ranges) {
    if (code >= lo && code <= hi) {
      return true;
    }
  }
  return false;
}

function charClassMatches(tok, targetLowerChar) {
  const lower = targetLowerChar.toLowerCase();
  const upper = targetLowerChar.toUpperCase();
  if (!tok.negated) {
    return charClassContainsChar(tok, lower) || (upper !== lower && charClassContainsChar(tok, upper));
  }
  // 取反类保守判定：大小写任一未被排除即视为可能匹配（兼顾大小写敏感与忽略大小写文件系统）
  if (upper !== lower) {
    return !(charClassContainsChar(tok, lower) && charClassContainsChar(tok, upper));
  }
  return !charClassContainsChar(tok, lower);
}

function tokenizeGlobSegment(segment) {
  const tokens = [];
  let charClassProduct = 1;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "*") {
      if (tokens.length === 0 || tokens[tokens.length - 1].type !== "star") {
        tokens.push({ type: "star" });
      }
      continue;
    }
    if (ch === "?") {
      tokens.push({ type: "qmark" });
      continue;
    }
    if (ch === "[") {
      const end = findBracketEnd(segment, i);
      if (end > i + 1) {
        const parsed = parseCharClass(segment.slice(i + 1, end));
        tokens.push(parsed);
        charClassProduct = Math.min(MAX_GLOB_EXPANSION + 1, charClassProduct * parsed.cardinality);
        i = end;
        continue;
      }
    }
    tokens.push({ type: "lit", char: ch.toLowerCase() });
  }
  return { tokens, charClassProduct };
}

function matchTokensMaxSpecific(tokens, startIdx, target, suffixMode) {
  const len = tokens.length - startIdx;
  const m = target.length;
  const dp = Array.from({ length: len + 1 }, () => new Int16Array(m + 1).fill(-1));
  dp[0][0] = 0;

  for (let i = 0; i < len; i += 1) {
    const tok = tokens[startIdx + i];
    const cur = dp[i];
    const next = dp[i + 1];
    if (tok.type === "star") {
      for (let j = 0; j <= m; j += 1) {
        if (cur[j] < 0) {
          continue;
        }
        if (cur[j] > next[j]) {
          next[j] = cur[j];
        }
        if (j < m && cur[j] > cur[j + 1]) {
          cur[j + 1] = cur[j];
        }
      }
      continue;
    }
    for (let j = 0; j < m; j += 1) {
      if (cur[j] < 0) {
        continue;
      }
      const ch = target[j];
      if (tok.type === "lit") {
        if (tok.char === ch && cur[j] + 1 > next[j + 1]) {
          next[j + 1] = cur[j] + 1;
        }
      } else if (tok.type === "qmark") {
        if (cur[j] > next[j + 1]) {
          next[j + 1] = cur[j];
        }
      } else if (tok.type === "class" && charClassMatches(tok, ch)) {
        const score = cur[j] + (tok.specific ? 1 : 0);
        if (score > next[j + 1]) {
          next[j + 1] = score;
        }
      }
    }
  }

  if (suffixMode === "any") {
    let best = -1;
    for (let i = 0; i <= len; i += 1) {
      if (dp[i][m] > best) {
        best = dp[i][m];
      }
    }
    return best;
  }
  return dp[len][m];
}

function isSensitiveGlobSegment(segment, expansionBudget) {
  if (!segment) {
    return { sensitive: false, charClassProduct: 1 };
  }
  const candidates = [segment];
  const normalized = normalizeSensitiveSegment(segment);
  if (normalized && normalized !== segment) {
    candidates.push(normalized);
  }
  let maxProduct = 1;
  for (const candidate of candidates) {
    const { tokens, charClassProduct } = tokenizeGlobSegment(candidate);
    if (charClassProduct > maxProduct) {
      maxProduct = charClassProduct;
    }
    if (expansionBudget * charClassProduct > MAX_GLOB_EXPANSION) {
      return { sensitive: true, charClassProduct: maxProduct };
    }
    for (const spec of SENSITIVE_SEGMENT_SPECS) {
      const score = matchTokensMaxSpecific(tokens, 0, spec.target, spec.suffixMode);
      if (score >= spec.minSpecific) {
        return { sensitive: true, charClassProduct: maxProduct };
      }
    }
    for (const ext of SENSITIVE_EXTENSION_SPECS) {
      for (let startIdx = 0; startIdx < tokens.length; startIdx += 1) {
        const score = matchTokensMaxSpecific(tokens, startIdx, ext.target, "none");
        if (score >= ext.minSpecific) {
          return { sensitive: true, charClassProduct: maxProduct };
        }
      }
    }
  }
  return { sensitive: false, charClassProduct: maxProduct };
}

/**
 * 敏感通配模式检测（同时用于 Glob.pattern 与 Grep.glob）：
 * 支持反斜杠转义与大小写折叠，对花括号与字符类展开设 MAX_GLOB_EXPANSION 上限（超限 fail-closed 返 true），
 * 保守拦截 ? / 字符范围 / 取反类等敏感变体，同时放行普通源码通配（如 hal_key.c、keyboard.key.c、**\/*.c、**\/*key*.h）。
 * @param {unknown} pattern
 * @returns {boolean}
 */
export function isSensitiveGlob(pattern) {
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    return false;
  }
  for (const view of buildGlobViews(pattern)) {
    const { overflow, variants } = expandGlobBraces(view, MAX_GLOB_EXPANSION);
    if (overflow) {
      return true;
    }
    for (const variant of variants) {
      if (isSensitivePath(variant)) {
        return true;
      }
      const segments = variant.split("/");
      let expansionBudget = variants.length;
      for (const seg of segments) {
        const res = isSensitiveGlobSegment(seg, expansionBudget);
        if (res.sensitive) {
          return true;
        }
        expansionBudget = Math.min(MAX_GLOB_EXPANSION + 1, expansionBudget * res.charClassProduct);
        if (expansionBudget > MAX_GLOB_EXPANSION) {
          return true;
        }
      }
    }
  }
  return false;
}

function isDotDotGlobSegment(seg) {
  if (seg === "..") {
    return true;
  }
  const { tokens } = tokenizeGlobSegment(seg);
  if (tokens.length !== 2) {
    return false;
  }
  return tokens.every(
    (tok) =>
      (tok.type === "lit" && tok.char === ".") ||
      (tok.type === "class" && !tok.negated && charClassContainsChar(tok, "."))
  );
}

function hasGlobPathEscape(pattern) {
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    return false;
  }
  for (const view of buildGlobViews(pattern)) {
    const { overflow, variants } = expandGlobBraces(view, MAX_GLOB_EXPANSION);
    if (overflow) {
      return true;
    }
    for (const variant of variants) {
      if (
        variant.startsWith("/") ||
        variant.startsWith("\\") ||
        WINDOWS_DRIVE_ANY_REGEX.test(variant)
      ) {
        return true;
      }
      const segments = variant.split(/[\\/]/);
      if (segments.some(isDotDotGlobSegment)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 解析并去重可读根目录列表：projectDir 缺失回退 cwd，additionalDirectories 中相对路径按项目根解析。
 * @param {object} [input]
 * @param {string} [input.projectDir]
 * @param {string} [input.cwd]
 * @param {string[]} [input.additionalDirectories]
 * @param {typeof path} [input.pathImpl]
 * @param {string} [input.platform]
 * @returns {string[]}
 */
export function resolveReadableRoots(input = {}) {
  const pathImpl = input.pathImpl ?? path;
  const platform =
    input.platform ??
    (pathImpl === path.win32 ? "win32" : pathImpl === path.posix ? "posix" : process.platform);
  const projectDir = typeof input.projectDir === "string" ? input.projectDir.trim() : "";
  const cwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
  const baseRaw = projectDir || cwd;
  const resolvedBase = baseRaw ? pathImpl.resolve(baseRaw) : "";

  const roots = [];
  const seen = new Set();
  const addRoot = (candidate) => {
    const key = normalizeComparablePath(candidate, platform);
    if (!key || seen.has(key)) {
      return;
    }
    seen.add(key);
    roots.push(candidate);
  };

  if (resolvedBase) {
    addRoot(resolvedBase);
  }
  if (Array.isArray(input.additionalDirectories)) {
    for (const rawDir of input.additionalDirectories) {
      if (typeof rawDir !== "string" || rawDir.trim().length === 0) {
        continue;
      }
      const trimmed = rawDir.trim();
      const resolved =
        pathImpl.isAbsolute(trimmed) || !resolvedBase
          ? pathImpl.resolve(trimmed)
          : pathImpl.resolve(resolvedBase, trimmed);
      addRoot(resolved);
    }
  }

  return roots;
}

function formatCleanDecimal(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    return "0";
  }
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * 规范化并发顾问路数：仅接受整数 1 | 2 | 3，否则返回 null。
 * @param {unknown} value
 * @returns {1 | 2 | 3 | null}
 */
export function normalizeLanes(value) {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_ADVISOR_LANES
  ) {
    return value;
  }
  return null;
}

function inferLanesFromUnits(units) {
  if (units === LANE_QUOTA_UNIT_COST[3]) {
    return 3;
  }
  if (units === LANE_QUOTA_UNIT_COST[2]) {
    return 2;
  }
  return 1;
}

function recordMatchesSession(rec, filterSession) {
  return !filterSession || !rec.sessionId || rec.sessionId === filterSession;
}

/**
 * 基于 8 轮等价池（内部 48 单位：1/2/3 路单次耗 6/3/2 单位）计算当前取证配额与生效路数。
 * - defaultLanes 取末条 activate 之后最新的 lanes 记录（跨 clear 保留，跨新 activate 不继承）；
 * - 配额计数（usedUnits）起点为末条匹配 clear 之后（clearIdx + 1），burst 生效起点为 max(lastActivateIdx, clearIdx) + 1；
 * - 有效 burst（未超 BURST_TTL_MS、其后 dispatch 数 < remaining 且未被更晚的 lanes 覆盖）临时覆盖本次路数。
 * @param {unknown} records
 * @param {object} [options]
 * @param {string} [options.sessionId]
 * @param {number} [options.nowMs]
 */
export function resolveProbeQuotaState(records, options = {}) {
  const list = Array.isArray(records) ? records : [];
  const filterSession =
    typeof options?.sessionId === "string" && options.sessionId.trim().length > 0
      ? options.sessionId.trim()
      : "";
  const nowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  let lastActivateIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rec = list[i];
    if (rec && typeof rec === "object" && rec.t === "activate" && recordMatchesSession(rec, filterSession)) {
      lastActivateIdx = i;
      break;
    }
  }

  let defaultLanes = 1;
  for (let i = lastActivateIdx + 1; i < list.length; i += 1) {
    const rec = list[i];
    if (rec && typeof rec === "object" && rec.t === "lanes" && recordMatchesSession(rec, filterSession)) {
      const normalized = normalizeLanes(rec.lanes);
      if (normalized !== null) {
        defaultLanes = normalized;
      }
    }
  }

  let clearIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const rec = list[i];
    if (rec && typeof rec === "object" && rec.t === "clear" && recordMatchesSession(rec, filterSession)) {
      clearIdx = i;
      break;
    }
  }

  const quotaStartIdx = clearIdx + 1;
  const burstStartIdx = Math.max(lastActivateIdx, clearIdx) + 1;
  const quotaRecords = list.slice(quotaStartIdx);

  let latestBurst = null;
  let dispatchesAfterBurst = 0;
  let usedUnits = 0;
  let lastDispatchTs = null;
  let lastDispatchLanes = null;

  for (let idx = quotaStartIdx; idx < list.length; idx += 1) {
    const rec = list[idx];
    if (!rec || typeof rec !== "object") {
      continue;
    }
    if (idx >= burstStartIdx && rec.t === "burst" && recordMatchesSession(rec, filterSession)) {
      const burstLanes = normalizeLanes(rec.lanes);
      const remaining = normalizeLanes(rec.remaining) ?? burstLanes;
      if (
        burstLanes !== null &&
        remaining !== null &&
        typeof rec.ts === "number" &&
        Number.isFinite(rec.ts)
      ) {
        latestBurst = { lanes: burstLanes, remaining, ts: rec.ts };
        dispatchesAfterBurst = 0;
      }
      continue;
    }
    if (idx >= burstStartIdx && rec.t === "lanes" && recordMatchesSession(rec, filterSession)) {
      if (normalizeLanes(rec.lanes) !== null) {
        latestBurst = null;
        dispatchesAfterBurst = 0;
      }
      continue;
    }
    if (rec.t === "dispatch") {
      if (filterSession && rec.sessionId !== filterSession) {
        continue;
      }
      const recUnits =
        typeof rec.units === "number" && Number.isFinite(rec.units) && rec.units > 0
          ? rec.units
          : LANE_QUOTA_UNIT_COST[1];
      usedUnits += recUnits;
      if (typeof rec.ts === "number" && Number.isFinite(rec.ts)) {
        lastDispatchTs = rec.ts;
      }
      lastDispatchLanes = normalizeLanes(rec.lanes) ?? inferLanesFromUnits(recUnits);
      if (latestBurst) {
        dispatchesAfterBurst += 1;
      }
    }
  }

  const hasValidBurst =
    latestBurst !== null &&
    nowMs - latestBurst.ts <= BURST_TTL_MS &&
    dispatchesAfterBurst < latestBurst.remaining;
  const effectiveLanes = hasValidBurst ? latestBurst.lanes : defaultLanes;
  const unitCost = LANE_QUOTA_UNIT_COST[effectiveLanes];
  const remainingUnits = Math.max(0, PROBE_QUOTA_UNITS_PER_SESSION - usedUnits);

  // 批内连续性判定：从尾部回溯当前并发窗口内同路数连续派发数（遇 burst/lanes 变更即断批），
  // 消除跨批残留导致累计 usedUnits % 6 错位的半残漏洞。
  let inActiveMultiBatch = false;
  if (
    effectiveLanes > 1 &&
    lastDispatchTs !== null &&
    nowMs - lastDispatchTs <= CONCURRENT_BATCH_WINDOW_MS
  ) {
    let recentSameLaneCount = 0;
    let refTs = nowMs;
    for (let i = quotaRecords.length - 1; i >= 0; i -= 1) {
      const rec = quotaRecords[i];
      if (!rec || typeof rec !== "object") {
        continue;
      }
      if ((rec.t === "burst" || rec.t === "lanes") && recordMatchesSession(rec, filterSession)) {
        break;
      }
      if (rec.t !== "dispatch") {
        continue;
      }
      if (filterSession && rec.sessionId !== filterSession) {
        continue;
      }
      const recUnits =
        typeof rec.units === "number" && Number.isFinite(rec.units) && rec.units > 0
          ? rec.units
          : LANE_QUOTA_UNIT_COST[1];
      const recLanes = normalizeLanes(rec.lanes) ?? inferLanesFromUnits(recUnits);
      if (recLanes !== effectiveLanes) {
        break;
      }
      if (typeof rec.ts === "number" && Number.isFinite(rec.ts)) {
        if (refTs - rec.ts > CONCURRENT_BATCH_WINDOW_MS) {
          break;
        }
        refTs = rec.ts;
      }
      recentSameLaneCount += 1;
    }
    inActiveMultiBatch = recentSameLaneCount > 0 && recentSameLaneCount % effectiveLanes !== 0;
  }

  const capEquivalent = Math.floor(PROBE_QUOTA_UNITS_PER_SESSION / unitCost);
  const usedEquivalent = formatCleanDecimal(usedUnits / unitCost);
  const usedRounds = formatCleanDecimal(usedUnits / LANE_QUOTA_UNIT_COST[1]);
  const maxRounds = MAX_PROBE_DISPATCHES_PER_SESSION;
  const hasFullRoundRemaining = remainingUnits >= LANE_QUOTA_UNIT_COST[1];

  return {
    defaultLanes,
    effectiveLanes,
    unitCost,
    usedUnits,
    remainingUnits,
    maxUnits: PROBE_QUOTA_UNITS_PER_SESSION,
    inActiveMultiBatch,
    capEquivalent,
    usedEquivalent,
    usedRounds,
    maxRounds,
    hasFullRoundRemaining,
    lastDispatchTs,
    lastDispatchLanes,
  };
}

/**
 * 统计账本中的取证派发次数：从末条匹配 clear 之后计数，仅当 sessionId 为非空字符串时按 rec.sessionId 过滤。
 * @param {unknown} records
 * @param {unknown} [sessionId]
 * @returns {number}
 */
export function countSessionDispatches(records, sessionId) {
  if (!Array.isArray(records)) {
    return 0;
  }
  const filterSession =
    typeof sessionId === "string" && sessionId.trim().length > 0 ? sessionId.trim() : "";
  let lastClearIdx = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec && typeof rec === "object" && rec.t === "clear" && recordMatchesSession(rec, filterSession)) {
      lastClearIdx = i;
      break;
    }
  }
  let count = 0;
  for (let i = lastClearIdx + 1; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || typeof rec !== "object" || rec.t !== "dispatch") {
      continue;
    }
    if (filterSession && rec.sessionId !== filterSession) {
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * 按 agentId 汇总单个取证子代理的工具调用次数与累计读取字节。
 * @param {unknown} records
 * @param {unknown} agentId
 * @returns {{ toolCalls: number, readBytes: number }}
 */
export function summarizeProbeAgent(records, agentId) {
  if (!Array.isArray(records) || typeof agentId !== "string" || agentId.trim().length === 0) {
    return { toolCalls: 0, readBytes: 0 };
  }
  const targetAgentId = agentId.trim();
  let toolCalls = 0;
  let readBytes = 0;
  for (const rec of records) {
    if (!rec || typeof rec !== "object" || rec.agentId !== targetAgentId) {
      continue;
    }
    if (rec.t === "tool") {
      toolCalls += 1;
    } else if (
      rec.t === "read" &&
      typeof rec.bytes === "number" &&
      Number.isFinite(rec.bytes) &&
      rec.bytes >= 0
    ) {
      readBytes += rec.bytes;
    }
  }
  return { toolCalls, readBytes };
}

function nonNegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * 汇总账本记录：支持按 sinceTs 切片与非空 sessionId 过滤 dispatch；
 * 带非空 agentId 的 usage 按 agentId 去重仅取最后一条（防 SendMessage 续跑重复计费），缺 agentId 直接累加。
 * @param {unknown} records
 * @param {object} [options]
 * @param {string} [options.sessionId]
 * @param {number} [options.sinceTs]
 * @returns {{ dispatches: number, toolCalls: number, readBytes: number, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheCreationTokens: number, models: string[], byModel: Record<string, { inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheCreationTokens: number, count: number }>, partialUsage: boolean, agentsWithoutUsage: number }}
 */
export function summarizeLedger(records, options = {}) {
  const filterSession =
    typeof options?.sessionId === "string" && options.sessionId.trim().length > 0
      ? options.sessionId.trim()
      : "";
  const minTs =
    typeof options?.sinceTs === "number" && Number.isFinite(options.sinceTs) ? options.sinceTs : 0;

  let dispatches = 0;
  let toolCalls = 0;
  let readBytes = 0;
  const toolAgentIds = new Set();
  const usageAgentIds = new Set();
  const lastUsageByAgent = new Map();
  const anonymousUsages = [];

  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec !== "object") {
      continue;
    }
    if (minTs > 0 && !(typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts >= minTs)) {
      continue;
    }
    if (rec.t === "dispatch") {
      if (!filterSession || rec.sessionId === filterSession) {
        dispatches += 1;
      }
    } else if (rec.t === "tool") {
      toolCalls += 1;
      if (typeof rec.agentId === "string" && rec.agentId.trim().length > 0) {
        toolAgentIds.add(rec.agentId.trim());
      }
    } else if (rec.t === "read") {
      readBytes += nonNegativeFinite(rec.bytes);
    } else if (rec.t === "usage") {
      const aid = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
      if (aid) {
        usageAgentIds.add(aid);
        lastUsageByAgent.set(aid, rec);
      } else {
        anonymousUsages.push(rec);
      }
    }
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let partialUsage = false;
  const modelSet = new Set();
  const byModel = {};

  for (const u of [...lastUsageByAgent.values(), ...anonymousUsages]) {
    const inp = nonNegativeFinite(u.inputTokens);
    const out = nonNegativeFinite(u.outputTokens);
    const cacheRead = nonNegativeFinite(u.cacheReadTokens);
    const cacheCreation = nonNegativeFinite(u.cacheCreationTokens);

    inputTokens += inp;
    outputTokens += out;
    cacheReadTokens += cacheRead;
    cacheCreationTokens += cacheCreation;
    if (u.partial === true) {
      partialUsage = true;
    }

    const rawModel = typeof u.model === "string" ? u.model.trim() : "";
    const modelKey = rawModel || "unknown";
    if (rawModel) {
      modelSet.add(rawModel);
    }
    if (!byModel[modelKey]) {
      byModel[modelKey] = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        count: 0,
      };
    }
    byModel[modelKey].inputTokens += inp;
    byModel[modelKey].outputTokens += out;
    byModel[modelKey].cacheReadTokens += cacheRead;
    byModel[modelKey].cacheCreationTokens += cacheCreation;
    byModel[modelKey].count += 1;
  }

  let agentsWithoutUsage = 0;
  for (const aid of toolAgentIds) {
    if (!usageAgentIds.has(aid)) {
      agentsWithoutUsage += 1;
    }
  }

  return {
    dispatches,
    toolCalls,
    readBytes,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    models: [...modelSet],
    byModel,
    partialUsage,
    agentsWithoutUsage,
  };
}

/**
 * 按 MODEL_PRICE_PER_MTOK 前缀表估算账本汇总花费（美元）。
 * @param {ReturnType<typeof summarizeLedger>} summary
 * @returns {{ estimatedUsd: number | null, unknownModels: string[], isLowerBound: boolean }}
 */
export function estimateLedgerCostUsd(summary) {
  const byModel =
    summary && summary.byModel && typeof summary.byModel === "object" ? summary.byModel : null;
  if (!byModel) {
    return { estimatedUsd: 0, unknownModels: [], isLowerBound: false };
  }
  const entries = Object.entries(byModel);
  if (entries.length === 0) {
    return { estimatedUsd: 0, unknownModels: [], isLowerBound: false };
  }

  let totalUsd = 0;
  let knownCount = 0;
  const unknownModels = [];

  for (const [modelName, stats] of entries) {
    if (!stats || typeof stats !== "object") {
      continue;
    }
    const price = MODEL_PRICE_PER_MTOK.find((entry) => entry.pattern.test(modelName));
    if (!price) {
      unknownModels.push(modelName);
      continue;
    }
    knownCount += 1;
    totalUsd +=
      (nonNegativeFinite(stats.inputTokens) * price.input +
        nonNegativeFinite(stats.cacheReadTokens) * price.cacheRead +
        nonNegativeFinite(stats.cacheCreationTokens) * price.cacheWrite +
        nonNegativeFinite(stats.outputTokens) * price.output) /
      TOKENS_PER_MILLION;
  }

  if (knownCount === 0 && unknownModels.length === 0) {
    return { estimatedUsd: 0, unknownModels: [], isLowerBound: false };
  }
  if (knownCount === 0) {
    return { estimatedUsd: null, unknownModels, isLowerBound: true };
  }
  return {
    estimatedUsd: totalUsd,
    unknownModels,
    isLowerBound: unknownModels.length > 0,
  };
}

/**
 * 评估本会话是否仍允许派发取证顾问：
 * - 支持 8 轮等价池单位判定（{ usedUnits, unitCost, effectiveLanes, inActiveMultiBatch }），
 *   多路新批次若余量不足 1 完整轮次（<6 单位）则在首路直接拒绝防半残对比；
 * - 兼容旧版 { sessionDispatches } 调用路径。
 * @param {object} [input]
 * @param {number} [input.usedUnits]
 * @param {number} [input.unitCost]
 * @param {number} [input.effectiveLanes]
 * @param {boolean} [input.inActiveMultiBatch]
 * @param {number} [input.sessionDispatches]
 * @returns {{ allow: boolean, code: string, reason: string }}
 */
export function evaluateProbeDispatch(input = {}) {
  const hasUnitInputs =
    input !== null &&
    typeof input === "object" &&
    ("usedUnits" in input || "unitCost" in input);

  if (hasUnitInputs) {
    const { usedUnits, unitCost, effectiveLanes = 1, inActiveMultiBatch = false } = input;
    const normalizedLanes = normalizeLanes(effectiveLanes);
    if (
      typeof usedUnits !== "number" ||
      !Number.isFinite(usedUnits) ||
      usedUnits < 0 ||
      typeof unitCost !== "number" ||
      !Number.isFinite(unitCost) ||
      unitCost <= 0 ||
      normalizedLanes === null
    ) {
      return {
        allow: false,
        code: "PROBE_STATE_INVALID",
        reason: "Probe dispatch quota state is unavailable; denied fail-closed. Fall back to the zero-tool ask-advisor.",
      };
    }
    const remainingUnits = PROBE_QUOTA_UNITS_PER_SESSION - usedUnits;
    const partialMultiStart =
      normalizedLanes > 1 &&
      !Boolean(inActiveMultiBatch) &&
      remainingUnits < LANE_QUOTA_UNIT_COST[1];
    if (usedUnits + unitCost > PROBE_QUOTA_UNITS_PER_SESSION || partialMultiStart) {
      const capEquivalent = Math.floor(PROBE_QUOTA_UNITS_PER_SESSION / unitCost);
      const usedEquivalent = formatCleanDecimal(usedUnits / unitCost);
      return {
        allow: false,
        code: "PROBE_DISPATCH_LIMIT",
        reason: partialMultiStart
          ? `Remaining probe quota in this session is insufficient for 1 full multi-lane round (${normalizedLanes}-lane used ${usedEquivalent}/${capEquivalent}); whole batch denied to avoid partial comparisons. Fall back to the zero-tool ask-advisor, or run /ask-advisor --clear to reset.`
          : `Probe advisor dispatch limit reached for this session (${normalizedLanes}-lane ${usedEquivalent}/${capEquivalent}, 8-round equivalent pool). Fall back to the zero-tool ask-advisor, or run /ask-advisor --clear to reset.`,
      };
    }
    return { allow: true, code: "ALLOW", reason: "" };
  }

  const count = input?.sessionDispatches;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
    return {
      allow: false,
      code: "PROBE_STATE_INVALID",
      reason: "Probe dispatch count is unavailable; denied fail-closed. Fall back to the zero-tool ask-advisor.",
    };
  }
  if (count >= MAX_PROBE_DISPATCHES_PER_SESSION) {
    return {
      allow: false,
      code: "PROBE_DISPATCH_LIMIT",
      reason: `Probe advisor dispatch limit of ${MAX_PROBE_DISPATCHES_PER_SESSION} reached for this session. Fall back to the zero-tool ask-advisor, or run /ask-advisor --clear to reset.`,
    };
  }
  return { allow: true, code: "ALLOW", reason: "" };
}

/**
 * 解析取证只读工具（Read/Grep/Glob）的目标路径与通配参数，同时检测花括号/路径穿越越界。
 * @param {object} [input]
 * @param {string} [input.toolName]
 * @param {object} [input.toolInput]
 * @param {string} [input.cwd]
 * @param {typeof path} [input.pathImpl]
 * @returns {{ path: string, globPattern: string, outOfRoot: boolean, invalidPath: boolean }}
 */
export function resolveProbeTarget(input = {}) {
  const toolLower = typeof input.toolName === "string" ? input.toolName.trim().toLowerCase() : "";
  const toolInput =
    input.toolInput && typeof input.toolInput === "object" && !Array.isArray(input.toolInput)
      ? input.toolInput
      : {};
  const pathImpl = input.pathImpl ?? path;
  const base =
    typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd.trim() : process.cwd();

  if (toolLower === "read") {
    if (typeof toolInput.file_path !== "string" || toolInput.file_path.trim().length === 0) {
      return { path: "", globPattern: "", outOfRoot: false, invalidPath: true };
    }
    return {
      path: pathImpl.resolve(base, toolInput.file_path),
      globPattern: "",
      outOfRoot: false,
      invalidPath: false,
    };
  }

  if (toolLower === "grep" || toolLower === "glob") {
    const rawTarget =
      typeof toolInput.path === "string" && toolInput.path.trim().length > 0
        ? toolInput.path
        : base;
    const resolvedPath = pathImpl.resolve(base, rawTarget);
    const globPattern =
      toolLower === "glob"
        ? typeof toolInput.pattern === "string"
          ? toolInput.pattern
          : ""
        : typeof toolInput.glob === "string"
          ? toolInput.glob
          : "";
    const outOfRoot = globPattern.length > 0 ? hasGlobPathEscape(globPattern) : false;
    return {
      path: resolvedPath,
      globPattern,
      outOfRoot,
      invalidPath: false,
    };
  }

  return { path: "", globPattern: "", outOfRoot: false, invalidPath: false };
}

/**
 * 评估取证顾问单次工具调用是否允许放行：
 * - 首条对 SubagentHandback 早退放行（countUsage: false）；
 * - 终止性拒绝末尾附 denySuffix（默认 PROBE_HANDBACK_HINT）；
 * - PROBE_READ_NEEDS_LIMIT 按 R2 区分首次可补参重试与否则交回提示，兼容自定义 denySuffix。
 * @param {object} [input]
 * @returns {{ allow: boolean, code: string, reason: string, countUsage: boolean }}
 */
export function evaluateProbeToolCall(input = {}) {
  const {
    toolName = "",
    rawPath = "",
    canonicalPath = "",
    canonicalRoots = [],
    globPattern = "",
    outOfRoot = false,
    invalidPath = false,
    skipRootCheck = false,
    hasLimit = false,
    limit,
    fileSize = null,
    fileLineCount = null,
    agentSummary,
    platform = process.platform,
    checkSensitive = true,
    denySuffix = PROBE_HANDBACK_HINT,
  } = input ?? {};

  if (isProbePassthroughTool(toolName)) {
    return { allow: true, code: "PROBE_PASSTHROUGH", reason: "", countUsage: false };
  }

  const suffix = typeof denySuffix === "string" ? denySuffix.trim() : "";
  const deny = (code, baseReason) => ({
    allow: false,
    code,
    reason: suffix ? `${baseReason} ${suffix}` : baseReason,
    countUsage: false,
  });

  if (!isProbeReadTool(toolName)) {
    return deny(
      "ADVISOR_FORBIDDEN_TOOL",
      `The probe advisor may only use Read/Grep/Glob; tool ${toolName || "<empty>"} is denied.`
    );
  }

  if (invalidPath) {
    return deny("PROBE_READ_PATH_INVALID", "Read is missing a valid file_path parameter.");
  }

  if (outOfRoot || (!skipRootCheck && !isPathWithinRoots(canonicalPath, canonicalRoots, platform))) {
    return deny(
      "PROBE_PATH_OUT_OF_ROOT",
      `Target path is outside the allowed readable roots${canonicalPath ? `: ${canonicalPath}` : ""}.`
    );
  }

  if (checkSensitive && (isSensitivePath(rawPath, canonicalPath) || isSensitiveGlob(globPattern))) {
    return deny("PROBE_PATH_SENSITIVE", "Reading or searching sensitive paths or key files is forbidden.");
  }

  if (
    !agentSummary ||
    typeof agentSummary !== "object" ||
    typeof agentSummary.toolCalls !== "number" ||
    !Number.isFinite(agentSummary.toolCalls) ||
    agentSummary.toolCalls < 0 ||
    typeof agentSummary.readBytes !== "number" ||
    !Number.isFinite(agentSummary.readBytes) ||
    agentSummary.readBytes < 0
  ) {
    return deny("PROBE_STATE_INVALID", "Probe ledger state is unavailable; denied fail-closed.");
  }

  if (agentSummary.toolCalls >= PROBE_MAX_TOOL_CALLS) {
    return deny("PROBE_TOOL_CALL_LIMIT", `Probe tool call limit reached (${PROBE_MAX_TOOL_CALLS} calls).`);
  }

  if (agentSummary.readBytes >= PROBE_MAX_READ_BYTES) {
    return deny("PROBE_READ_BYTES_LIMIT", `Cumulative probe read byte limit reached (${PROBE_MAX_READ_BYTES} bytes).`);
  }

  if (String(toolName).trim().toLowerCase() === "read") {
    if (hasLimit) {
      if (!Number.isInteger(limit) || limit < PROBE_READ_MIN_LIMIT || limit > PROBE_LARGE_FILE_LINES) {
        return deny(
          "PROBE_READ_LIMIT_INVALID",
          `Read limit must be an integer between ${PROBE_READ_MIN_LIMIT} and ${PROBE_LARGE_FILE_LINES}.`
        );
      }
    } else if (
      (typeof fileSize === "number" && Number.isFinite(fileSize) && fileSize > PROBE_MAX_SINGLE_READ_BYTES) ||
      (typeof fileLineCount === "number" &&
        Number.isFinite(fileLineCount) &&
        fileLineCount > PROBE_LARGE_FILE_LINES)
    ) {
      const baseReason = `File is too large to read in full without a limit; if this is your first attempt and budget remains, retry once with offset/limit (<= ${PROBE_LARGE_FILE_LINES} lines per chunk)`;
      return {
        allow: false,
        code: "PROBE_READ_NEEDS_LIMIT",
        reason: suffix ? `${baseReason}; otherwise: ${suffix}` : `${baseReason}.`,
        countUsage: false,
      };
    }
  }

  return { allow: true, code: "ALLOW", reason: "", countUsage: true };
}

/**
 * 格式化取证预算回告（PostToolUse additionalContext）。
 * @param {{ toolCalls?: number, readBytes?: number }} agentSummary
 * @returns {string}
 */
export function formatProbeBudgetNotice(agentSummary) {
  const toolCalls = nonNegativeFinite(agentSummary?.toolCalls);
  const readBytes = nonNegativeFinite(agentSummary?.readBytes);
  const toKb = (n) => Math.round(n / BYTES_PER_KB);
  return `ask-advisor probe budget: ${toolCalls}/${PROBE_MAX_TOOL_CALLS} tool calls, ${toKb(readBytes)}/${toKb(PROBE_MAX_READ_BYTES)}KB read`;
}

/**
 * 核验本会话取证 Hook 链路是否生效（按末条 activate/clear 下标切片或借用 borrowedActivateTs 切片，
 * 多路并发按去重 agentId 基数 >= dispatch 数校验；若早期存在启动前被拦截的孤立 dispatch，
 * 当末次 verify 之后的新增派发全部产出独立新 agentId 时通过增量核验恢复为 ok）。
 * @param {unknown} records
 * @param {object} [options]
 * @param {string} [options.sessionId]
 * @param {number} [options.borrowedActivateTs]
 * @returns {{ result: "ok" | "unknown" | "fail", reasons: string[] }}
 */
export function judgeProbeVerification(records, options = {}) {
  if (!Array.isArray(records) || records.length === 0) {
    return { result: "fail", reasons: ["账本为空，未找到激活记录"] };
  }

  const filterSession =
    typeof options?.sessionId === "string" && options.sessionId.trim().length > 0
      ? options.sessionId.trim()
      : "";

  let lastActivateIdx = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec && typeof rec === "object" && rec.t === "activate" && recordMatchesSession(rec, filterSession)) {
      lastActivateIdx = i;
      break;
    }
  }

  const hasBorrowedActivate =
    typeof options?.borrowedActivateTs === "number" && Number.isFinite(options.borrowedActivateTs);
  if (lastActivateIdx < 0 && !hasBorrowedActivate) {
    return { result: "fail", reasons: ["账本中缺少激活记录，无法核验取证链路"] };
  }

  let lastClearIdx = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec && typeof rec === "object" && rec.t === "clear" && recordMatchesSession(rec, filterSession)) {
      lastClearIdx = i;
      break;
    }
  }

  let windowRecords;
  if (lastActivateIdx >= 0) {
    windowRecords = records.slice(Math.max(lastActivateIdx, lastClearIdx) + 1);
  } else {
    const startTs = options.borrowedActivateTs;
    const afterClear = lastClearIdx >= 0 ? records.slice(lastClearIdx + 1) : records;
    windowRecords = afterClear.filter(
      (rec) =>
        rec &&
        typeof rec === "object" &&
        typeof rec.ts === "number" &&
        Number.isFinite(rec.ts) &&
        rec.ts >= startTs
    );
  }

  let firstDispatchIdx = -1;
  let dispatchCount = 0;
  for (let i = 0; i < windowRecords.length; i += 1) {
    const rec = windowRecords[i];
    if (!rec || typeof rec !== "object" || rec.t !== "dispatch") {
      continue;
    }
    if (filterSession && rec.sessionId !== filterSession) {
      continue;
    }
    if (firstDispatchIdx < 0) {
      firstDispatchIdx = i;
    }
    dispatchCount += 1;
  }

  if (firstDispatchIdx < 0) {
    return {
      result: "fail",
      reasons: ["激活后未检测到取证顾问派发记录，PreToolUse Hook 可能未生效"],
    };
  }

  const verifiedAgentIds = new Set();
  let hasAnonymousEvidence = false;
  for (let i = firstDispatchIdx + 1; i < windowRecords.length; i += 1) {
    const rec = windowRecords[i];
    if (!rec || typeof rec !== "object" || (rec.t !== "tool" && rec.t !== "usage")) {
      continue;
    }
    const aid = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
    if (aid) {
      verifiedAgentIds.add(aid);
    } else {
      hasAnonymousEvidence = true;
    }
  }

  if (verifiedAgentIds.size >= dispatchCount || (dispatchCount === 1 && hasAnonymousEvidence)) {
    return { result: "ok", reasons: [] };
  }

  // 增量核验恢复：若此前某次 Agent 派发在 PreToolUse 写账本后被宿主权限/分类器拦截未实际启动，
  // 累计比会永久落后 1 路；当末次 verify 之后新增的所有派发均产出此前未出现过的新 agentId 时判 ok。
  let lastVerifyIdx = -1;
  for (let i = windowRecords.length - 1; i >= 0; i -= 1) {
    const rec = windowRecords[i];
    if (rec && typeof rec === "object" && rec.t === "verify") {
      lastVerifyIdx = i;
      break;
    }
  }
  if (lastVerifyIdx >= 0) {
    let firstPostVerifyDispatchIdx = -1;
    let postVerifyDispatches = 0;
    for (let i = lastVerifyIdx + 1; i < windowRecords.length; i += 1) {
      const rec = windowRecords[i];
      if (!rec || typeof rec !== "object" || rec.t !== "dispatch") {
        continue;
      }
      if (filterSession && rec.sessionId !== filterSession) {
        continue;
      }
      if (firstPostVerifyDispatchIdx < 0) {
        firstPostVerifyDispatchIdx = i;
      }
      postVerifyDispatches += 1;
    }
    if (postVerifyDispatches > 0) {
      const priorAgentIds = new Set();
      for (let i = firstDispatchIdx + 1; i < firstPostVerifyDispatchIdx; i += 1) {
        const rec = windowRecords[i];
        if (!rec || typeof rec !== "object" || (rec.t !== "tool" && rec.t !== "usage")) {
          continue;
        }
        const aid = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
        if (aid) {
          priorAgentIds.add(aid);
        }
      }
      const postVerifyNewAgentIds = new Set();
      let postVerifyAnonymousEvidence = false;
      for (let i = firstPostVerifyDispatchIdx + 1; i < windowRecords.length; i += 1) {
        const rec = windowRecords[i];
        if (!rec || typeof rec !== "object" || (rec.t !== "tool" && rec.t !== "usage")) {
          continue;
        }
        const aid = typeof rec.agentId === "string" ? rec.agentId.trim() : "";
        if (aid) {
          if (!priorAgentIds.has(aid)) {
            postVerifyNewAgentIds.add(aid);
          }
        } else {
          postVerifyAnonymousEvidence = true;
        }
      }
      if (
        postVerifyNewAgentIds.size >= postVerifyDispatches ||
        (postVerifyDispatches === 1 && postVerifyAnonymousEvidence)
      ) {
        return { result: "ok", reasons: [] };
      }
    }
  }

  let priorConsecutiveUnknown = 0;
  for (const rec of windowRecords) {
    if (!rec || typeof rec !== "object" || rec.t !== "verify") {
      continue;
    }
    if (rec.result === "ok") {
      priorConsecutiveUnknown = 0;
    } else if (rec.result === "unknown") {
      priorConsecutiveUnknown += 1;
    }
  }

  if (priorConsecutiveUnknown + 1 >= VERIFY_MAX_CONSECUTIVE_UNKNOWN) {
    return {
      result: "fail",
      reasons: [
        `连续 ${VERIFY_MAX_CONSECUTIVE_UNKNOWN} 次核验均未记录到足够数量的取证工具调用或用量（已核验 ${verifiedAgentIds.size}/${dispatchCount} 路），判定取证 Hook 未生效`,
      ],
    };
  }

  return {
    result: "unknown",
    reasons: [
      `已记录 ${dispatchCount} 次取证派发但仅核验 ${verifiedAgentIds.size} 路工具调用或用量，待再次核验`,
    ],
  };
}
