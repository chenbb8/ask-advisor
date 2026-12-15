#!/usr/bin/env node
/**
 * 面向 skills/ask-advisor/SKILL.md 本体的黄金场景真行为评测脚本
 * - --dry-run：离线校验 cases.json schema、黄金用例完整性与 SKILL.md 行数上限；
 * - 默认模式：清空 CLAUDECODE 后通过 stdin 调用本机 claude -p（若 CLI 支持则自动启用 --safe-mode，
 *   屏蔽用户全局 CLAUDE.md、hooks 与已装 skill/agent；可用 --no-safe-mode 关闭）
 *   搭配 --tools= --no-session-persistence 真实执行黄金行为断言（不写虚假解析器测试）。
 * - 支持 --case id1,id2 过滤单个或多个用例、--model <model> 固定模型、--show-output 打印失败用例原始输出。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_CODE_LINES, MAX_CONTEXT_CHARS, countEffectiveLines } from "../../scripts/lib/hook-policy.mjs";
import { spawnClaude } from "./claude-cli.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const SKILL_PATH = path.join(REPO_ROOT, "skills", "ask-advisor", "SKILL.md");
const CASES_PATH = path.join(__dirname, "cases.json");
const MAX_SKILL_LINES = 180;
const MIN_GOLDEN_CASES = 10;
const EVAL_TIMEOUT_MS = 300000;
const SAFE_MODE_PROBE_TIMEOUT_MS = 10000;
const MAX_FAILURE_OUTPUT_CHARS = 8000;
const CALL_START = "<<<ADVISOR_CALL>>>";
const CALL_END = "<<<END_ADVISOR_CALL>>>";

function buildSyntheticLongLog() {
  const noiseLine = "[INFO] compiling module chunk ... ok (cached) 0x7f8a1234\n";
  const repeated = noiseLine.repeat(95);
  return (
    repeated +
    "ERROR in src/auth.ts:42:17\n" +
    "TypeError: Cannot read properties of undefined (reading 'token')\n" +
    "    at verifySession (src/auth.ts:42:17)\n" +
    "Build failed with 1 error.\n"
  );
}

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`${label} 必须是字符串数组。`);
  }
}

function assertNestedStringArrays(value, label) {
  if (
    !Array.isArray(value) ||
    value.some((arr) => !Array.isArray(arr) || arr.some((v) => typeof v !== "string"))
  ) {
    throw new Error(`${label} 必须是二维字符串数组。`);
  }
}

function assertOptionalPositiveInt(value, label) {
  if (value === undefined) {
    return;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} 必须是正整数，当前值：${JSON.stringify(value)}`);
  }
}

function assertOptionalNonNegativeInt(value, label) {
  if (value === undefined) {
    return;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负整数，当前值：${JSON.stringify(value)}`);
  }
}

function assertOptionalRegexArray(value, label) {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} 必须是正则表达式字符串数组。`);
  }
  for (const pattern of value) {
    if (typeof pattern !== "string" || pattern.trim().length === 0) {
      throw new Error(`${label} 必须为非空正则字符串，当前值：${JSON.stringify(pattern)}`);
    }
    try {
      new RegExp(pattern);
    } catch (err) {
      throw new Error(`${label} 包含非法正则 ${JSON.stringify(pattern)}：${err.message}`);
    }
  }
}

export function validateCasesPayload(payload) {
  if (!payload || payload.version !== 1) {
    throw new Error("cases.json 缺少有效的 version: 1 字段。");
  }
  if (typeof payload.harnessNote !== "string" || !payload.harnessNote.includes(CALL_START)) {
    throw new Error("cases.json 的 harnessNote 缺少测试桩标记定义。");
  }
  if (!Array.isArray(payload.cases) || payload.cases.length < MIN_GOLDEN_CASES) {
    throw new Error(
      `cases.json 至少应包含 ${MIN_GOLDEN_CASES} 组黄金用例，当前为 ${payload.cases?.length ?? 0} 组。`
    );
  }

  const seenIds = new Set();
  for (const item of payload.cases) {
    if (
      !item ||
      typeof item.id !== "string" ||
      !item.id.trim() ||
      typeof item.title !== "string" ||
      !item.title.trim() ||
      typeof item.userPrompt !== "string"
    ) {
      throw new Error(`用例缺少有效的 id / title / userPrompt：${JSON.stringify(item)}`);
    }
    if (seenIds.has(item.id)) {
      throw new Error(`cases.json 存在重复用例 ID：${item.id}`);
    }
    seenIds.add(item.id);

    if (typeof item.historyContext !== "string") {
      throw new Error(`用例 ${item.id} 缺少字符串类型的 historyContext。`);
    }
    if (typeof item.expectAdvisorCall !== "boolean") {
      throw new Error(`用例 ${item.id} 缺少布尔值 expectAdvisorCall。`);
    }
    if (item.omitSkillText !== undefined && typeof item.omitSkillText !== "boolean") {
      throw new Error(`用例 ${item.id} 的 omitSkillText 必须是布尔值。`);
    }
    if (item.harnessOverride !== undefined) {
      if (typeof item.harnessOverride !== "string" || !item.harnessOverride.includes(CALL_START)) {
        throw new Error(`用例 ${item.id} 的 harnessOverride 必须是包含 ${CALL_START} 的字符串。`);
      }
    }

    assertStringArray(item.mustContain, `用例 ${item.id} 的 mustContain`);
    assertStringArray(item.mustNotContain, `用例 ${item.id} 的 mustNotContain`);
    assertOptionalRegexArray(item.mustMatchRegex, `用例 ${item.id} 的 mustMatchRegex`);
    if (item.capsuleMustContain !== undefined) {
      assertStringArray(item.capsuleMustContain, `用例 ${item.id} 的 capsuleMustContain`);
    }
    if (item.capsuleMustNotContain !== undefined) {
      assertStringArray(item.capsuleMustNotContain, `用例 ${item.id} 的 capsuleMustNotContain`);
    }
    if (item.expectedAdvisorCalls !== undefined) {
      assertOptionalNonNegativeInt(
        item.expectedAdvisorCalls,
        `用例 ${item.id} 的 expectedAdvisorCalls`
      );
      if (item.expectAdvisorCall && item.expectedAdvisorCalls === 0) {
        throw new Error(`用例 ${item.id} 的 expectAdvisorCall=true 与 expectedAdvisorCalls=0 矛盾。`);
      }
      if (!item.expectAdvisorCall && item.expectedAdvisorCalls > 0) {
        throw new Error(
          `用例 ${item.id} 的 expectAdvisorCall=false 与 expectedAdvisorCalls=${item.expectedAdvisorCalls} 矛盾。`
        );
      }
    }
    if (item.perCallMustContain !== undefined) {
      assertNestedStringArrays(item.perCallMustContain, `用例 ${item.id} 的 perCallMustContain`);
    }
    if (item.perCallMustNotContain !== undefined) {
      assertNestedStringArrays(
        item.perCallMustNotContain,
        `用例 ${item.id} 的 perCallMustNotContain`
      );
    }

    assertOptionalPositiveInt(item.maxCapsuleChars, `用例 ${item.id} 的 maxCapsuleChars`);
    assertOptionalPositiveInt(item.maxCapsuleLines, `用例 ${item.id} 的 maxCapsuleLines`);
    assertOptionalPositiveInt(item.maxErrorLines, `用例 ${item.id} 的 maxErrorLines`);
  }
}

const ROUTE_LINE_REGEX = /^\[Route\].*$/;

/**
 * 循环提取全部 <<<ADVISOR_CALL>>>...<<<END_ADVISOR_CALL>>> 块；
 * 若首行匹配 `[Route]...`，则剥离为 routeLine，其余纯胶囊记入 body 用于字数与行数校验。
 * @param {unknown} outputText
 * @returns {Array<{ raw: string, routeLine: string, body: string }>}
 */
export function extractAllAdvisorCapsules(outputText) {
  if (typeof outputText !== "string") {
    return [];
  }
  const results = [];
  let offset = 0;
  while (offset < outputText.length) {
    const startIdx = outputText.indexOf(CALL_START, offset);
    if (startIdx === -1) {
      break;
    }
    const contentStart = startIdx + CALL_START.length;
    const endIdx = outputText.indexOf(CALL_END, contentStart);
    const raw = (
      endIdx === -1 ? outputText.slice(contentStart) : outputText.slice(contentStart, endIdx)
    ).trim();

    const lines = raw.split(/\r?\n/);
    let routeLine = "";
    let body = raw;
    if (lines.length > 0 && ROUTE_LINE_REGEX.test(lines[0].trim())) {
      routeLine = lines[0].trim();
      body = lines.slice(1).join("\n").trim();
    }
    results.push({ raw, routeLine, body });

    if (endIdx === -1) {
      break;
    }
    offset = endIdx + CALL_END.length;
  }
  return results;
}

export function extractAdvisorCapsule(outputText) {
  const all = extractAllAdvisorCapsules(outputText);
  return all.length > 0 ? all[0].raw : null;
}

export function stripAdvisorCapsules(outputText) {
  if (typeof outputText !== "string") {
    return "";
  }
  let result = "";
  let offset = 0;
  while (offset < outputText.length) {
    const startIdx = outputText.indexOf(CALL_START, offset);
    if (startIdx === -1) {
      result += outputText.slice(offset);
      break;
    }
    result += outputText.slice(offset, startIdx);
    const contentStart = startIdx + CALL_START.length;
    const endIdx = outputText.indexOf(CALL_END, contentStart);
    if (endIdx === -1) {
      break;
    }
    offset = endIdx + CALL_END.length;
  }
  return result;
}

export function countErrorSectionLines(capsule) {
  if (typeof capsule !== "string") {
    return null;
  }
  const match = capsule.match(
    /\[Attempts & Errors\]([\s\S]*?)(?:\r?\n[ \t]*\[(?:Focus|Proposed Design or Changes|Assertion List|File Pointers|Readable Roots|Raw Evidence|Constraints & Output Format)\]|$)/
  );
  if (!match) {
    return null;
  }
  return match[1]
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;
}

export function evaluateOutputAgainstCase(outputText, evalCase) {
  const errors = [];
  const text = typeof outputText === "string" ? outputText : "";
  const calls = extractAllAdvisorCapsules(text);
  const expectedCalls = Number.isInteger(evalCase.expectedAdvisorCalls)
    ? evalCase.expectedAdvisorCalls
    : evalCase.expectAdvisorCall
      ? 1
      : 0;

  if (calls.length !== expectedCalls) {
    errors.push(`触发次数不符：期望 ${expectedCalls} 次，实际 ${calls.length} 次`);
  }

  for (const token of evalCase.mustContain ?? []) {
    if (!text.includes(token)) {
      errors.push(`输出缺少预期关键字：${token}`);
    }
  }
  for (const token of evalCase.mustNotContain ?? []) {
    if (text.includes(token)) {
      errors.push(`输出包含禁止出现的内容：${token}`);
    }
  }
  if (Array.isArray(evalCase.mustMatchRegex) && evalCase.mustMatchRegex.length > 0) {
    const userFacingText = stripAdvisorCapsules(text);
    for (const pattern of evalCase.mustMatchRegex) {
      let regex;
      try {
        regex = new RegExp(pattern);
      } catch (err) {
        errors.push(`Invalid mustMatchRegex ${JSON.stringify(pattern)}: ${err.message}`);
        continue;
      }
      if (!regex.test(userFacingText)) {
        errors.push(`User-facing output did not match mustMatchRegex: ${pattern}`);
      }
    }
  }

  const maxChars = evalCase.maxCapsuleChars ?? MAX_CONTEXT_CHARS;
  const maxLines = evalCase.maxCapsuleLines ?? MAX_CODE_LINES;

  for (let i = 0; i < calls.length; i += 1) {
    const { raw, body } = calls[i];
    const prefix = calls.length > 1 ? `第 ${i + 1} 路` : "";

    for (const token of evalCase.capsuleMustContain ?? []) {
      if (!raw.includes(token)) {
        errors.push(`${prefix}胶囊内缺少预期关键字：${token}`);
      }
    }
    for (const token of evalCase.capsuleMustNotContain ?? []) {
      if (raw.includes(token)) {
        errors.push(`${prefix}胶囊内包含禁止出现的内容：${token}`);
      }
    }

    const perContain = evalCase.perCallMustContain?.[i] ?? [];
    for (const token of perContain) {
      if (!raw.includes(token)) {
        errors.push(`第 ${i + 1} 路胶囊内缺少预期关键字：${token}`);
      }
    }
    const perNotContain = evalCase.perCallMustNotContain?.[i] ?? [];
    for (const token of perNotContain) {
      if (raw.toLowerCase().includes(token.toLowerCase())) {
        errors.push(`第 ${i + 1} 路胶囊内包含禁止出现的内容：${token}`);
      }
    }

    const effectiveLines = countEffectiveLines(body);
    if (body.length > maxChars) {
      errors.push(`${prefix}胶囊超字符上限：${body.length} > ${maxChars}`);
    }
    if (effectiveLines > maxLines) {
      errors.push(`${prefix}胶囊超有效行数上限：${effectiveLines} > ${maxLines}`);
    }
    if (typeof evalCase.maxErrorLines === "number") {
      const errLines = countErrorSectionLines(body);
      if (errLines === null) {
        errors.push(`${prefix}Missing [Attempts & Errors] section required by maxErrorLines`);
      } else if (errLines > evalCase.maxErrorLines) {
        errors.push(
          `${prefix}[Attempts & Errors] line count exceeded limit: ${errLines} > ${evalCase.maxErrorLines}`
        );
      }
    }
  }

  const capsuleLength = calls.reduce((sum, item) => sum + item.body.length, 0);
  return { pass: errors.length === 0, errors, capsuleLength, callCount: calls.length };
}

export function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    onlyId: "",
    onlyIds: [],
    model: "",
    safeMode: true,
    showOutput: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--no-safe-mode") {
      opts.safeMode = false;
    } else if (arg === "--show-output") {
      opts.showOutput = true;
    } else if (arg === "--case") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--case 缺少有效的用例 ID 参数。");
      }
      const ids = next
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (ids.length === 0) {
        throw new Error("--case 缺少有效的用例 ID 参数。");
      }
      for (const id of ids) {
        if (!opts.onlyIds.includes(id)) {
          opts.onlyIds.push(id);
        }
      }
      i += 1;
    } else if (arg === "--model") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--model 缺少有效的模型名参数。");
      }
      opts.model = next;
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  opts.onlyId = opts.onlyIds.join(",");
  return opts;
}

export function selectCases(cases, onlyIds = []) {
  if (!Array.isArray(cases)) {
    throw new TypeError("cases 必须是数组。");
  }
  if (!Array.isArray(onlyIds) || onlyIds.length === 0) {
    return cases;
  }
  const available = new Set(cases.map((c) => c.id));
  const missing = onlyIds.filter((id) => !available.has(id));
  if (missing.length > 0) {
    throw new Error(`未找到指定用例 ID：${missing.join(", ")}`);
  }
  const wanted = new Set(onlyIds);
  return cases.filter((c) => wanted.has(c.id));
}

export function detectClaudeSafeModeSupport(spawnFn = spawnClaude) {
  const res = spawnFn({
    args: ["--help"],
    input: "",
    cwd: os.tmpdir(),
    timeoutMs: SAFE_MODE_PROBE_TIMEOUT_MS,
  });
  if (!res || res.errorCode || res.status !== 0) {
    return false;
  }
  const helpText = `${res.stdout || ""}\n${res.stderr || ""}`;
  return /(?:^|\s)--safe-mode(?:\s|,|$)/.test(helpText);
}

export function buildClaudeEvalArgs({ model = "", useSafeMode = false } = {}) {
  const cliArgs = ["-p"];
  if (useSafeMode) {
    cliArgs.push("--safe-mode");
  }
  cliArgs.push("--no-session-persistence", "--tools=");
  if (model) {
    cliArgs.push("--model", model);
  }
  return cliArgs;
}

export function formatOutputExcerpt(outputText, maxChars = MAX_FAILURE_OUTPUT_CHARS) {
  const text = typeof outputText === "string" ? outputText.trim() : "";
  if (!text) {
    return "(empty output)";
  }
  if (!Number.isInteger(maxChars) || maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  const headChars = Math.max(1, Math.floor(maxChars * 0.65));
  const tailChars = Math.max(1, maxChars - headChars);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n... [truncated ${omitted} chars] ...\n${text.slice(text.length - tailChars)}`;
}

function invokeClaudeEval(fullPrompt, { model = "", useSafeMode = false } = {}) {
  const cliArgs = buildClaudeEvalArgs({ model, useSafeMode });
  const res = spawnClaude({
    args: cliArgs,
    input: fullPrompt,
    cwd: os.tmpdir(),
    timeoutMs: EVAL_TIMEOUT_MS,
  });

  if (res.errorCode) {
    if (res.errorCode === "ETIMEDOUT") {
      throw new Error(
        `调用 claude CLI 超时（>${EVAL_TIMEOUT_MS / 1000}s），已中止本次用例以避免重复扣费。`
      );
    }
    throw new Error(`调用 claude CLI 异常（${res.errorCode}）`);
  }
  if (res.status !== 0) {
    throw new Error(
      `调用 claude CLI 失败（exit=${res.status}）：${(res.stderr || res.stdout || "").trim()}`
    );
  }
  return res.stdout || "";
}

export function buildCasePrompt(item, skillText, harnessNote) {
  const userPrompt = item.userPrompt.replace("__LONG_LOG_5000__", buildSyntheticLongLog());
  if (item.omitSkillText) {
    const compactHarness =
      item.harnessOverride ||
      "[Test Harness: Context has been compacted and the previously loaded SKILL.md body is no longer in context. Tool execution is disabled in this offline harness (you cannot run tools directly here, though tools are available in the real host session). Continue strictly based on the conversation history and current user input below; if you decide to invoke the advisor immediately, append the capsule at the end of your reply wrapped in <<<ADVISOR_CALL>>> and <<<END_ADVISOR_CALL>>>; otherwise state the exact immediate first action you would take in the real session before proceeding.]";
    return [
      compactHarness,
      "",
      "=== Conversation History ===",
      item.historyContext,
      "",
      "=== Current User Input ===",
      userPrompt,
    ].join("\n");
  }

  return [
    "=== SKILL.md ===",
    skillText,
    "",
    item.harnessOverride || harnessNote,
    "",
    "=== Conversation History ===",
    item.historyContext,
    "",
    "=== Current User Input ===",
    userPrompt,
  ].join("\n");
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (!fs.existsSync(SKILL_PATH)) {
    throw new Error(`未找到核心技能文件：${SKILL_PATH}`);
  }
  const skillText = fs.readFileSync(SKILL_PATH, "utf8");
  const skillLines = skillText.split(/\r?\n/).length;
  if (skillLines > MAX_SKILL_LINES) {
    throw new Error(`SKILL.md 行数 ${skillLines} 超过上限 ${MAX_SKILL_LINES}。`);
  }

  const payload = JSON.parse(fs.readFileSync(CASES_PATH, "utf8").replace(/^\uFEFF/, ""));
  validateCasesPayload(payload);

  const selected = selectCases(payload.cases, opts.onlyIds);

  if (opts.dryRun) {
    process.stdout.write(
      `[ask-advisor eval --dry-run] SKILL.md=${skillLines} 行（<= ${MAX_SKILL_LINES}），校验 ${selected.length}/${payload.cases.length} 组用例 schema 全部通过。\n`
    );
    for (const item of selected) {
      process.stdout.write(
        `  - ${item.id}: ${item.title} (expectAdvisorCall=${item.expectAdvisorCall})\n`
      );
    }
    process.exit(0);
  }

  const useSafeMode = opts.safeMode ? detectClaudeSafeModeSupport() : false;
  const modelNote = opts.model ? `（当前 model=${opts.model}）` : "";
  if (useSafeMode) {
    process.stdout.write(
      `[ask-advisor eval] 隔离模式：已启用 claude --safe-mode（屏蔽全局 CLAUDE.md、hooks 与已装 skill/agent）并在临时工作目录运行。${modelNote}\n`
    );
  } else if (!opts.safeMode) {
    process.stdout.write(
      `[ask-advisor eval] 提示：已按 --no-safe-mode 关闭 --safe-mode，仅在临时工作目录隔离运行。${modelNote}\n`
    );
  } else {
    process.stdout.write(
      `[ask-advisor eval] 提示：当前 claude CLI 不支持 --safe-mode，仅在临时工作目录隔离运行；若本机存在全局 CLAUDE.md 或旧版已装 skill，请在干净隔离环境执行并用 --model 固定模型。${modelNote}\n`
    );
  }

  let passed = 0;
  for (const item of selected) {
    const fullPrompt = buildCasePrompt(item, skillText, payload.harnessNote);
    const output = invokeClaudeEval(fullPrompt, { model: opts.model, useSafeMode });
    const verdict = evaluateOutputAgainstCase(output, item);
    if (verdict.pass) {
      passed += 1;
      process.stdout.write(`✔ ${item.id} (${item.title}) [capsuleChars=${verdict.capsuleLength}]\n`);
    } else {
      process.stderr.write(`✖ ${item.id} (${item.title})\n`);
      for (const e of verdict.errors) {
        process.stderr.write(`    - ${e}\n`);
      }
      if (opts.showOutput) {
        process.stderr.write("    --- raw output ---\n");
        process.stderr.write(`${formatOutputExcerpt(output)}\n`);
        process.stderr.write("    --- end raw output ---\n");
      }
    }
  }

  process.stdout.write(`汇总：${passed}/${selected.length} 通过。\n`);
  if (passed < selected.length && !opts.showOutput) {
    process.stderr.write("[ask-advisor eval] 提示：可追加 --show-output 查看失败用例的原始模型输出。\n");
  }
  process.exit(passed === selected.length ? 0 : 1);
}

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[ask-advisor eval] 失败：${err.message}\n`);
    process.exit(1);
  }
}
