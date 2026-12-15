import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BURST_TTL_MS,
  CONCURRENT_BATCH_WINDOW_MS,
  FALLBACK_MATCH_TTL_MS,
  LANE_QUOTA_UNIT_COST,
  LEDGER_RETENTION_MS,
  MAX_ADVISOR_LANES,
  MAX_BYTES_WALK_DEPTH,
  MAX_CODE_LINES,
  MAX_CONTEXT_CHARS,
  MAX_GLOB_EXPANSION,
  MAX_PROBE_DISPATCHES_PER_SESSION,
  MODEL_PRICE_PER_MTOK,
  PROBE_AGENT_NAME,
  PROBE_AGENT_REGEX,
  PROBE_HANDBACK_HINT,
  PROBE_LARGE_FILE_LINES,
  PROBE_MAX_READ_BYTES,
  PROBE_MAX_SINGLE_READ_BYTES,
  PROBE_MAX_TOOL_CALLS,
  PROBE_PASSTHROUGH_TOOLS,
  PROBE_QUOTA_UNITS_PER_SESSION,
  PROBE_READ_TOOLS,
  SENSITIVE_PATH_REGEX,
  STATE_TTL_MS,
  USAGE_READ_RETRY_COUNT,
  USAGE_READ_RETRY_DELAY_MS,
  VERIFY_MAX_CONSECUTIVE_UNKNOWN,
  countEffectiveLines,
  countSessionDispatches,
  estimateLedgerCostUsd,
  evaluatePostToolUse,
  evaluatePreToolUse,
  evaluateProbeDispatch,
  evaluateProbeToolCall,
  formatProbeBudgetNotice,
  isPathWithinRoots,
  isProbeAgent,
  isProbePassthroughTool,
  isProbeReadTool,
  isSensitiveGlob,
  isSensitivePath,
  judgeProbeVerification,
  normalizeComparablePath,
  normalizeLanes,
  resolveProbeQuotaState,
  resolveProbeTarget,
  resolveReadableRoots,
  summarizeLedger,
  summarizeProbeAgent,
  utf8BytesOfStrings,
} from "../scripts/lib/hook-policy.mjs";
import { restoreLockFromDeadFile, withLedgerLock } from "../scripts/advisor-hook.mjs";
import {
  buildClaudeEvalArgs,
  countErrorSectionLines,
  detectClaudeSafeModeSupport,
  evaluateOutputAgainstCase,
  extractAllAdvisorCapsules,
  formatOutputExcerpt,
  parseCliArgs,
  selectCases,
  validateCasesPayload,
} from "./evals/run-skill-eval.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HOOK_SCRIPT = path.resolve(__dirname, "../scripts/advisor-hook.mjs");

function runHook(args, stdinText = "", envOverrides = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_PROJECT_DIR;
  for (const [key, val] of Object.entries(envOverrides)) {
    if (val === undefined || val === null) {
      delete env[key];
    } else {
      env[key] = String(val);
    }
  }
  return spawnSync(process.execPath, [HOOK_SCRIPT, ...args], {
    input: stdinText,
    encoding: "utf8",
    env,
  });
}

test("countEffectiveLines：围栏外粘贴超限裸代码无法绕过校验", () => {
  const bypassAttempt = [
    "```js",
    "const x = 1;",
    "```",
    ...Array.from({ length: MAX_CODE_LINES + 10 }, (_, idx) => `bareLine(${idx});`),
  ].join("\n");

  assert.ok(countEffectiveLines(bypassAttempt) > MAX_CODE_LINES);
  const verdict = evaluatePreToolUse({
    toolName: "Agent",
    targetName: "ask-advisor",
    promptText: bypassAttempt,
    isAdvisorSubagent: false,
  });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.code, "CONTEXT_BUDGET_EXCEEDED");
});

test("evaluatePreToolUse：超字符上限阻断、合规胶囊放行、顾问写/递归阻断、无关工具放行", () => {
  assert.equal(MAX_CONTEXT_CHARS, 6000);
  assert.equal(MAX_CODE_LINES, 200);
  const overChars = "a".repeat(MAX_CONTEXT_CHARS + 1);
  const overVerdict = evaluatePreToolUse({
    toolName: "Agent",
    targetName: "ask-advisor",
    promptText: overChars,
  });
  assert.equal(overVerdict.allow, false);
  assert.equal(overVerdict.code, "CONTEXT_BUDGET_EXCEEDED");
  assert.match(overVerdict.reason, /capsule template in SKILL\.md §4 and retry\./);
  assert.doesNotMatch(overVerdict.reason, /[\u4e00-\u9fff]/);

  const okCapsule = "[焦点] 锁方案权衡\n[已试与报错] 死锁\n[最小代码片段] foo.js:12\n[约束与输出格式] 简短结论";
  assert.equal(
    evaluatePreToolUse({
      toolName: "Agent",
      targetName: "ask-advisor",
      promptText: okCapsule,
    }).allow,
    true
  );

  const advisorWrite = evaluatePreToolUse({
    toolName: "Write",
    isAdvisorSubagent: true,
  });
  assert.equal(advisorWrite.allow, false);
  assert.equal(advisorWrite.code, "ADVISOR_FORBIDDEN_TOOL");
  assert.doesNotMatch(advisorWrite.reason, /[\u4e00-\u9fff]/);

  // 禁用工具不区分大小写且覆盖 Delete
  for (const variant of ["write", "BASH", "PowerShell", "Delete", "delete", "task"]) {
    const blocked = evaluatePreToolUse({
      toolName: variant,
      isAdvisorSubagent: true,
    });
    assert.equal(blocked.allow, false, `顾问应禁止工具 ${variant}`);
    assert.equal(blocked.code, "ADVISOR_FORBIDDEN_TOOL");
    assert.doesNotMatch(blocked.reason, /[\u4e00-\u9fff]/);
  }

  const advisorRecurse = evaluatePreToolUse({
    toolName: "Agent",
    isAdvisorSubagent: true,
  });
  assert.equal(advisorRecurse.allow, false);
  assert.doesNotMatch(advisorRecurse.reason, /[\u4e00-\u9fff]/);

  assert.equal(
    evaluatePreToolUse({
      toolName: "Bash",
      targetName: "",
      promptText: "x".repeat(5000),
      isAdvisorSubagent: false,
    }).allow,
    true
  );
});

test("evaluatePostToolUse：未激活静默、改码/不同命令成功不清零连败、同命令成功才清零、TTL 过期防僵尸", () => {
  const t0 = 1_700_000_000_000;
  const silent = evaluatePostToolUse(
    { failed: true, errorSignature: "npm test:fail", active: false, now: t0 },
    { active: false, consecutiveFailures: 0, lastErrorSig: "" }
  );
  assert.equal(silent.remind, false);
  assert.equal(silent.nextState.consecutiveFailures, 0);

  const first = evaluatePostToolUse(
    {
      failed: true,
      toolCategory: "exec",
      commandSignature: "bash:npm test",
      errorSignature: "bash:npm test",
      active: true,
      now: t0,
    },
    { active: true, consecutiveFailures: 0, lastErrorSig: "", lastCommandSig: "", updatedAt: t0 }
  );
  assert.equal(first.remind, false);
  assert.equal(first.nextState.consecutiveFailures, 1);

  // 中间 Edit 改码成功绝不清零计数
  const afterEdit = evaluatePostToolUse(
    { failed: false, toolCategory: "edit", active: true, now: t0 + 1000 },
    first.nextState
  );
  assert.equal(afterEdit.remind, false);
  assert.equal(afterEdit.nextState.consecutiveFailures, 1);

  // 中间执行无关命令（如 git status）成功也不清零计数
  const afterGitStatus = evaluatePostToolUse(
    {
      failed: false,
      toolCategory: "exec",
      commandSignature: "bash:git status",
      active: true,
      now: t0 + 2000,
    },
    afterEdit.nextState
  );
  assert.equal(afterGitStatus.remind, false);
  assert.equal(afterGitStatus.nextState.consecutiveFailures, 1);

  // 同一命令再次失败触发提醒
  const second = evaluatePostToolUse(
    {
      failed: true,
      toolCategory: "exec",
      commandSignature: "bash:npm test",
      errorSignature: "bash:npm test",
      active: true,
      now: t0 + 3000,
    },
    afterGitStatus.nextState
  );
  assert.equal(second.remind, true);
  assert.match(second.message, /ask-advisor/);
  assert.doesNotMatch(second.message, /[\u4e00-\u9fff]/);
  assert.equal(second.nextState.consecutiveFailures, 2);

  // 同一命令成功时才清零
  const cleared = evaluatePostToolUse(
    {
      failed: false,
      toolCategory: "exec",
      commandSignature: "bash:npm test",
      active: true,
      now: t0 + 4000,
    },
    second.nextState
  );
  assert.equal(cleared.remind, false);
  assert.equal(cleared.nextState.consecutiveFailures, 0);
  assert.equal(cleared.nextState.lastCommandSig, "");

  // TTL 过期后（超过 4 小时）自动视作未激活并清零防僵尸状态
  const expired = evaluatePostToolUse(
    {
      failed: true,
      toolCategory: "exec",
      commandSignature: "bash:npm test",
      errorSignature: "bash:npm test",
      now: t0 + STATE_TTL_MS + 60_000,
    },
    second.nextState
  );
  assert.equal(expired.remind, false);
  assert.equal(expired.nextState.active, false);
  assert.equal(expired.nextState.consecutiveFailures, 0);
});

test("Hook 模板契约：Claude PostToolUse 仅挂执行工具、Claude PreToolUse 包含 Task 与 PowerShell", () => {
  const ccHooks = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "adapters", "hooks", "claude-code.hooks.json"), "utf8")
  );
  assert.match(ccHooks.hooks.PreToolUse[0].matcher, /\bTask\b/);
  assert.equal(ccHooks.hooks.PostToolUse[0].matcher, "Bash|PowerShell");
  assert.equal(ccHooks.hooks.PostToolUseFailure[0].matcher, "Bash|PowerShell");
  assert.match(ccHooks.hooks.PreToolUse[0].matcher, /\bPowerShell\b/);
});

test("CLI 契约（Claude Code）：PreToolUse 阻断/放行与 PostToolUseFailure 连败提醒", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-cc-"));
  const workCwd = path.join(stateDir, "proj");
  try {
    // 阻断超长胶囊
    const denied = runHook(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir],
      JSON.stringify({
        cwd: workCwd,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor", prompt: "x".repeat(MAX_CONTEXT_CHARS + 50) },
      })
    );
    assert.equal(denied.status, 0);
    const parsedDeny = JSON.parse(denied.stdout);
    assert.equal(parsedDeny.hookSpecificOutput.permissionDecision, "deny");

    // 阻断顾问子代理递归
    const recurse = runHook(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir],
      JSON.stringify({
        cwd: workCwd,
        agent_type: "ask-advisor",
        tool_name: "Agent",
        tool_input: { prompt: "hi" },
      })
    );
    assert.equal(recurse.status, 0);
    assert.equal(JSON.parse(recurse.stdout).hookSpecificOutput.permissionDecision, "deny");

    // 激活后 PostToolUseFailure 连败 2 次触发 additionalContext
    assert.equal(runHook(["--activate", "--cwd", workCwd, "--state-dir", stateDir]).status, 0);
    const failPayload = JSON.stringify({
      cwd: workCwd,
      tool_name: "Bash",
      error: "Build failed TS2322",
    });
    const fail1 = runHook(["--host", "claude", "--event", "post-failure", "--state-dir", stateDir], failPayload);
    assert.equal(fail1.status, 0);
    assert.equal(fail1.stdout.trim(), "");

    const fail2 = runHook(["--host", "claude", "--event", "post-failure", "--state-dir", stateDir], failPayload);
    assert.equal(fail2.status, 0);
    const parsedRemind = JSON.parse(fail2.stdout);
    assert.equal(parsedRemind.hookSpecificOutput.hookEventName, "PostToolUseFailure");
    assert.match(parsedRemind.hookSpecificOutput.additionalContext, /ask-advisor/);
    assert.doesNotMatch(parsedRemind.hookSpecificOutput.additionalContext, /[\u4e00-\u9fff]/);

    // PostToolUse 成功清零
    const ok = runHook(
      ["--host", "claude", "--event", "post", "--state-dir", stateDir],
      JSON.stringify({ cwd: workCwd, tool_name: "Bash" })
    );
    assert.equal(ok.status, 0);
    const fail3 = runHook(["--host", "claude", "--event", "post-failure", "--state-dir", stateDir], failPayload);
    assert.equal(fail3.stdout.trim(), "");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("CLI 契约（Claude Code）：改-测循环（含动态耗时、Edit/git status 不清零、子目录祖先匹配）与 TTL 过期", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-cc-loop-"));
  const workCwd = path.join(stateDir, "proj");
  const subCwd = path.join(workCwd, "packages", "app");
  fs.mkdirSync(subCwd, { recursive: true });
  try {
    assert.equal(runHook(["--activate", "--cwd", workCwd, "--state-dir", stateDir]).status, 0);

    // 第 1 次在子目录运行测试失败（带动态耗时 120ms）
    const fail1 = runHook(
      ["--host", "claude", "--event", "post-failure", "--state-dir", stateDir],
      JSON.stringify({
        cwd: subCwd,
        tool_name: "Bash",
        tool_input: { command: "npm   test -- --run" },
        error: "FAIL in 120ms at line 42",
      })
    );
    assert.equal(fail1.status, 0);
    assert.equal(fail1.stdout.trim(), "");

    // 中间 Edit 改码成功不应清零连败计数
    const editOk = runHook(
      ["--host", "claude", "--event", "post", "--state-dir", stateDir],
      JSON.stringify({ cwd: subCwd, tool_name: "Edit" })
    );
    assert.equal(editOk.status, 0);

    // 中间 Bash 执行无关命令 git status 成功不应清零连败计数
    const gitOk = runHook(
      ["--host", "claude", "--event", "post", "--state-dir", stateDir],
      JSON.stringify({
        cwd: subCwd,
        tool_name: "Bash",
        tool_input: { command: "git status" },
      })
    );
    assert.equal(gitOk.status, 0);

    // 第 2 次同一测试命令失败（不同耗时 455ms）必须触发卡壳提醒
    const fail2 = runHook(
      ["--host", "claude", "--event", "post-failure", "--state-dir", stateDir],
      JSON.stringify({
        cwd: subCwd,
        tool_name: "Bash",
        tool_input: { command: "npm test -- --run" },
        error: "FAIL in 455ms at line 88",
      })
    );
    assert.equal(fail2.status, 0);
    const parsedRemind = JSON.parse(fail2.stdout);
    assert.match(parsedRemind.hookSpecificOutput.additionalContext, /ask-advisor/);

    // 同一测试命令成功后才真正清零
    const testPass = runHook(
      ["--host", "claude", "--event", "post", "--state-dir", stateDir],
      JSON.stringify({
        cwd: subCwd,
        tool_name: "Bash",
        tool_input: { command: "npm test -- --run" },
      })
    );
    assert.equal(testPass.status, 0);

    const failAfterPass = runHook(
      ["--host", "claude", "--event", "post-failure", "--state-dir", stateDir],
      JSON.stringify({
        cwd: subCwd,
        tool_name: "Bash",
        tool_input: { command: "npm test -- --run" },
        error: "FAIL again",
      })
    );
    assert.equal(failAfterPass.stdout.trim(), "");

    // 将状态文件 updatedAt 改写为 5 小时前，验证 TTL 超期自动静默并重置 active=false
    const stateFiles = fs.readdirSync(stateDir).filter((f) => f.endsWith(".json"));
    assert.equal(stateFiles.length, 1);
    const stateFilePath = path.join(stateDir, stateFiles[0]);
    const rawState = fs.readFileSync(stateFilePath, "utf8");
    assert.equal(rawState.includes("\r"), false, "writeStateAtomic 持久化状态文件必须使用纯 LF");
    assert.equal(rawState.endsWith("\n"), true, "writeStateAtomic 持久化状态文件应以 LF 结尾");
    const st = JSON.parse(rawState);
    st.updatedAt = Date.now() - STATE_TTL_MS - 30 * 60 * 1000;
    fs.writeFileSync(stateFilePath, JSON.stringify(st, null, 2), "utf8");

    const afterExpired = runHook(
      ["--host", "claude", "--event", "post-failure", "--state-dir", stateDir],
      JSON.stringify({
        cwd: workCwd,
        tool_name: "Bash",
        tool_input: { command: "npm test -- --run" },
        error: "FAIL after ttl",
      })
    );
    assert.equal(afterExpired.status, 0);
    assert.equal(afterExpired.stdout.trim(), "");
    const resetState = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
    assert.equal(resetState.active, false);
    assert.equal(resetState.consecutiveFailures, 0);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("子目录 --deactivate 同步关闭祖先状态、过期子目录不遮蔽有效父目录、tool_input 字符串与大小写兼容", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-n2-n6-"));
  const rootCwd = path.join(stateDir, "repo");
  const subCwd = path.join(rootCwd, "packages", "sub");
  fs.mkdirSync(subCwd, { recursive: true });
  try {
    // 1. 先在子目录激活并伪造为超 TTL 过期，再在父目录激活：过期的子目录态绝不能遮蔽父目录
    assert.equal(runHook(["--activate", "--cwd", subCwd, "--state-dir", stateDir]).status, 0);
    const subFiles = fs.readdirSync(stateDir).filter((f) => f.endsWith(".json"));
    assert.equal(subFiles.length, 1);
    const subStatePath = path.join(stateDir, subFiles[0]);
    const staleObj = JSON.parse(fs.readFileSync(subStatePath, "utf8"));
    staleObj.updatedAt = Date.now() - STATE_TTL_MS - 10 * 60 * 1000;
    fs.writeFileSync(subStatePath, JSON.stringify(staleObj, null, 2), "utf8");

    assert.equal(runHook(["--activate", "--cwd", rootCwd, "--state-dir", stateDir]).status, 0);

    // 在子目录连败 2 次（含字符串型 tool_input + 无 payload.cwd 回退 --cwd）
    const failBody = JSON.stringify({
      tool_name: "Bash",
      tool_input: JSON.stringify({ command: "npm test" }),
      error: "boom",
    });
    const r1 = runHook(
      ["--host", "claude", "--event", "post-failure", "--cwd", subCwd, "--state-dir", stateDir],
      failBody
    );
    assert.equal(r1.status, 0);
    assert.equal(r1.stdout.trim(), "");
    // 过期的子目录状态文件已被顺手置为 active:false 且 expired:true
    const expiredSubState = JSON.parse(fs.readFileSync(subStatePath, "utf8"));
    assert.equal(expiredSubState.active, false);
    assert.equal(expiredSubState.expired, true);

    const r2 = runHook(
      ["--host", "claude", "--event", "post-failure", "--cwd", subCwd, "--state-dir", stateDir],
      failBody
    );
    assert.equal(r2.status, 0);
    assert.match(JSON.parse(r2.stdout).hookSpecificOutput.additionalContext, /ask-advisor/);

    // 2. 在子目录执行 --deactivate，必须同步关闭祖先目录激活状态
    assert.equal(runHook(["--deactivate", "--cwd", subCwd, "--state-dir", stateDir]).status, 0);
    const afterDeact1 = runHook(
      ["--host", "claude", "--event", "post-failure", "--cwd", subCwd, "--state-dir", stateDir],
      failBody
    );
    const afterDeact2 = runHook(
      ["--host", "claude", "--event", "post-failure", "--cwd", rootCwd, "--state-dir", stateDir],
      failBody
    );
    assert.equal(afterDeact1.stdout.trim(), "");
    assert.equal(afterDeact2.stdout.trim(), "");

    // 3. 非子代理工具（Bash）即便 tool_input 含 name=ask-advisor 也不误触发预算闸
    const nonSubagent = runHook(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir],
      JSON.stringify({
        cwd: rootCwd,
        tool_name: "Bash",
        tool_input: JSON.stringify({
          name: "ask-advisor",
          prompt: "x".repeat(MAX_CONTEXT_CHARS + 200),
        }),
      })
    );
    assert.equal(nonSubagent.status, 0);
    assert.equal(nonSubagent.stdout.trim(), "");

    // 4. 小写工具名 agent + JSON 字符串 tool_input 仍能准确触发预算拦截
    const lowerAgent = runHook(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir],
      JSON.stringify({
        cwd: rootCwd,
        tool_name: "agent",
        tool_input: JSON.stringify({
          subagent_type: "ask-advisor",
          prompt: "z".repeat(MAX_CONTEXT_CHARS + 20),
        }),
      })
    );
    assert.equal(lowerAgent.status, 0);
    assert.equal(JSON.parse(lowerAgent.stdout).hookSpecificOutput.permissionDecision, "deny");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("防御校验：非法 CLI 参数与缺值吞 flag 返回 exit 1，非法 stdin JSON 写 stderr 并 fail-open 返回 exit 0", () => {
  const badArg = runHook(["--host", "unknown", "--event", "pre"], "{}");
  assert.equal(badArg.status, 1);
  assert.match(badArg.stderr, /参数错误/);

  // 缺值参数不能吞掉后续以 - 开头的 flag
  const swallowedHost = runHook(["--host", "--event", "pre"], "{}");
  assert.equal(swallowedHost.status, 1);
  assert.match(swallowedHost.stderr, /缺少有效的值/);

  const swallowedCwd = runHook(["--cwd", "--activate"], "");
  assert.equal(swallowedCwd.status, 1);
  assert.match(swallowedCwd.stderr, /缺少有效的值/);

  const badJson = runHook(["--host", "claude", "--event", "pre"], "{not-json");
  assert.equal(badJson.status, 0);
  assert.match(badJson.stderr, /JSON 解析失败/);
});

test("CLI 契约（Claude Code）：PowerShell 工具失败→Edit→失败 触发连败提醒，同命令成功清零", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-cc-ps-"));
  const workCwd = path.join(stateDir, "proj");
  try {
    assert.equal(runHook(["--activate", "--cwd", workCwd, "--state-dir", stateDir]).status, 0);
    const psFail = JSON.stringify({
      cwd: workCwd,
      tool_name: "PowerShell",
      tool_input: { command: 'node -e "process.exit(1)"' },
      error: "Exit code 1",
    });
    const postFailure = ["--host", "claude", "--event", "post-failure", "--state-dir", stateDir];

    const fail1 = runHook(postFailure, psFail);
    assert.equal(fail1.status, 0);
    assert.equal(fail1.stdout.trim(), "");

    const editOk = runHook(
      ["--host", "claude", "--event", "post", "--state-dir", stateDir],
      JSON.stringify({ cwd: workCwd, tool_name: "Edit" })
    );
    assert.equal(editOk.status, 0);

    const fail2 = runHook(postFailure, psFail);
    assert.equal(fail2.status, 0);
    const parsedRemind = JSON.parse(fail2.stdout);
    assert.equal(parsedRemind.hookSpecificOutput.hookEventName, "PostToolUseFailure");
    assert.match(parsedRemind.hookSpecificOutput.additionalContext, /ask-advisor/);
    assert.doesNotMatch(parsedRemind.hookSpecificOutput.additionalContext, /[\u4e00-\u9fff]/);

    // PowerShell 属于执行类工具：同一命令成功才清零
    const psOk = runHook(
      ["--host", "claude", "--event", "post", "--state-dir", stateDir],
      JSON.stringify({
        cwd: workCwd,
        tool_name: "PowerShell",
        tool_input: { command: 'node -e "process.exit(1)"' },
      })
    );
    assert.equal(psOk.status, 0);
    assert.equal(runHook(postFailure, psFail).stdout.trim(), "");

    // 顾问子代理内调用 PowerShell 被拒
    const advisorPs = runHook(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir],
      JSON.stringify({
        cwd: workCwd,
        agent_type: "ask-advisor",
        tool_name: "PowerShell",
        tool_input: { command: "ls" },
      })
    );
    assert.equal(advisorPs.status, 0);
    assert.equal(JSON.parse(advisorPs.stdout).hookSpecificOutput.permissionDecision, "deny");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// ---------- T2 取证顾问纯策略单测 ----------

test("T2 常量与标识判断：取证预算常量、isProbeAgent、isProbeReadTool、isProbePassthroughTool", () => {
  assert.equal(PROBE_AGENT_NAME, "ask-advisor-probe");
  assert.ok(PROBE_AGENT_REGEX instanceof RegExp);
  assert.equal(PROBE_MAX_TOOL_CALLS, 10);
  assert.equal(PROBE_MAX_READ_BYTES, 122880);
  assert.equal(PROBE_LARGE_FILE_LINES, 300);
  assert.equal(PROBE_MAX_SINGLE_READ_BYTES, 32768);
  assert.equal(MAX_PROBE_DISPATCHES_PER_SESSION, 8);
  assert.equal(MAX_BYTES_WALK_DEPTH, 32);
  assert.equal(MAX_GLOB_EXPANSION, 128);
  assert.equal(LEDGER_RETENTION_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(FALLBACK_MATCH_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(USAGE_READ_RETRY_COUNT, 3);
  assert.equal(USAGE_READ_RETRY_DELAY_MS, 300);
  assert.equal(VERIFY_MAX_CONSECUTIVE_UNKNOWN, 2);
  assert.equal(PROBE_READ_TOOLS.has("read"), true);
  assert.equal(PROBE_READ_TOOLS.has("grep"), true);
  assert.equal(PROBE_READ_TOOLS.has("glob"), true);
  assert.equal(PROBE_PASSTHROUGH_TOOLS.has("subagenthandback"), true);
  assert.equal(
    PROBE_HANDBACK_HINT,
    "Immediately call SubagentHandback to return your existing evidence and conclusions."
  );
  assert.ok(SENSITIVE_PATH_REGEX instanceof RegExp);
  assert.equal(MODEL_PRICE_PER_MTOK.length, 3);

  // isProbeAgent
  for (const ok of ["ask-advisor-probe", "ASK-ADVISOR-PROBE", "plugin:ask-advisor-probe", "  ask-advisor-probe  "]) {
    assert.equal(isProbeAgent(ok), true, `应识别为取证顾问：${ok}`);
  }
  for (const no of ["ask-advisor", "ask-advisor-probe-x", "my-ask-advisor-probe", "", "   ", null, undefined, 123]) {
    assert.equal(isProbeAgent(no), false, `不应识别为取证顾问：${String(no)}`);
  }

  // isProbeReadTool（大小写无关）
  for (const ok of ["Read", "read", "READ", "Grep", "grep", "Glob", "GLOB", "  Read  "]) {
    assert.equal(isProbeReadTool(ok), true, `应识别为只读工具：${ok}`);
  }
  for (const no of ["Bash", "Write", "SubagentHandback", "", null, undefined]) {
    assert.equal(isProbeReadTool(no), false, `不应识别为只读工具：${String(no)}`);
  }

  // isProbePassthroughTool（大小写无关）
  for (const ok of ["SubagentHandback", "subagenthandback", "SUBAGENTHANDBACK", " SubagentHandback "]) {
    assert.equal(isProbePassthroughTool(ok), true, `应早退放行：${ok}`);
  }
  for (const no of ["Read", "Bash", "", null, undefined]) {
    assert.equal(isProbePassthroughTool(no), false, `不应早退放行：${String(no)}`);
  }
});

test("utf8BytesOfStrings：中文、嵌套结构、循环引用、深度上限与异常输入", () => {
  assert.equal(utf8BytesOfStrings("中文"), 6);
  assert.equal(utf8BytesOfStrings({ a: "ab", b: [1, "中", true, null, { c: "d" }] }), 6);
  const loop = { s: "hi" };
  loop.self = loop;
  assert.equal(utf8BytesOfStrings(loop), 2);
  assert.equal(utf8BytesOfStrings(undefined), 0);
  assert.equal(utf8BytesOfStrings(null), 0);
  assert.equal(utf8BytesOfStrings(42), 0);

  // 超过 MAX_BYTES_WALK_DEPTH 嵌套时安全停止，不抛栈溢出
  let deep = "leaf";
  for (let i = 0; i < MAX_BYTES_WALK_DEPTH + 5; i += 1) {
    deep = { next: deep };
  }
  assert.equal(utf8BytesOfStrings(deep), 0);
});

test("normalizeComparablePath / isPathWithinRoots / resolveReadableRoots：Windows 前缀、大小写、正反斜杠与防前缀穿透", () => {
  assert.equal(normalizeComparablePath("\\\\?\\D:\\Repo\\Src\\a.c\\", "win32"), "d:/repo/src/a.c");
  assert.equal(normalizeComparablePath("\\\\?\\UNC\\Srv\\Share\\Proj\\a.c", "win32"), "//srv/share/proj/a.c");
  assert.equal(normalizeComparablePath("//?/C:/", "win32"), "c:/");
  assert.equal(normalizeComparablePath("/Data/Proj/", "linux"), "/Data/Proj");
  assert.equal(normalizeComparablePath("/", "linux"), "/");

  // 防前缀穿透（main2 绝不能匹配 main）
  assert.equal(isPathWithinRoots("d:/DATA/snap/MAIN/app/a.c", ["D:\\data\\snap\\main"], "win32"), true);
  assert.equal(isPathWithinRoots("\\\\?\\D:\\data\\snap\\main\\app\\a.c", ["D:\\data\\snap\\main"], "win32"), true);
  assert.equal(isPathWithinRoots("\\\\?\\D:\\data\\snap\\main2\\a.c", ["D:\\data\\snap\\main"], "win32"), false);
  assert.equal(
    isPathWithinRoots("\\\\?\\UNC\\srv\\share\\proj\\src\\a.c", ["\\\\srv\\share\\proj"], "win32"),
    true
  );
  assert.equal(
    isPathWithinRoots("\\\\?\\UNC\\srv\\share\\proj2\\a.c", ["\\\\srv\\share\\proj"], "win32"),
    false
  );
  assert.equal(isPathWithinRoots("/repo/main/a.c", ["/repo/main"], "linux"), true);
  assert.equal(isPathWithinRoots("/repo/Main/a.c", ["/repo/main"], "linux"), false);
  assert.equal(isPathWithinRoots("/repo/main2/a.c", ["/repo/main"], "linux"), false);
  assert.equal(isPathWithinRoots("", ["/repo/main"], "linux"), false);

  // resolveReadableRoots：相对路径按项目根解析、去重、缺 projectDir 回退 cwd
  const posixRoots = resolveReadableRoots({
    projectDir: "/workspace/repo",
    cwd: "/workspace/ignored",
    additionalDirectories: ["../shared", "/workspace/repo/", "/opt/lib", "../shared", "   ", null],
    pathImpl: path.posix,
  });
  assert.deepEqual(posixRoots, ["/workspace/repo", "/workspace/shared", "/opt/lib"]);

  const fallbackRoots = resolveReadableRoots({
    cwd: "/workspace/fallback",
    additionalDirectories: ["sub/dir"],
    pathImpl: path.posix,
  });
  assert.deepEqual(fallbackRoots, ["/workspace/fallback", "/workspace/fallback/sub/dir"]);

  const winRoots = resolveReadableRoots({
    projectDir: "D:\\Work\\Main",
    additionalDirectories: ["..\\Extra", "d:/work/main/"],
    pathImpl: path.win32,
  });
  assert.deepEqual(winRoots, ["D:\\Work\\Main", "D:\\Work\\Extra"]);
});

test("isSensitivePath：软链双检、NTFS 单/双冒号 ADS、尾部点空格、盘符保留与普通文件放行", () => {
  // 软链双检：展开前含 node_modules、展开后指向仓内普通目录仍判敏感
  assert.equal(isSensitivePath("D:\\repo\\node_modules\\pkg\\a.c", "D:\\repo\\src\\a.c"), true);
  // 软链双检：展开前普通路径、展开后指向 .env 仍判敏感
  assert.equal(isSensitivePath("D:\\repo\\src\\cfg.txt", "D:\\repo\\.env"), true);

  const mustBlock = [
    "/repo/.env",
    "/repo/.env.local",
    "/repo/.git/config",
    "/repo/node_modules/pkg/index.js",
    "/repo/id_rsa",
    "/repo/id_rsa.pub",
    "/repo/cert.pem",
    "/repo/server.key",
    "/repo/store.p12",
    "/repo/cert.pfx",
    // NTFS 双冒号 & 单冒号 ADS + 混合尾点空格
    "C:\\proj\\.env::$DATA",
    "C:\\proj\\.env.:$DATA",
    "C:\\proj\\server.key::$DATA",
    "C:\\proj\\secret.pem:foo",
    "C:\\proj\\.git::$INDEX_ALLOCATION\\config",
    "C:\\proj\\node_modules::$INDEX_ALLOCATION\\pkg\\index.js",
    "C:\\proj\\server.key.",
    "C:\\proj\\.env ",
    "C:\\proj\\.git. \\config",
    "\\\\?\\C:\\proj\\.env::$DATA",
    "\\\\?\\UNC\\srv\\share\\secret.pem:bar",
    "C:.env",
    "C:secret.pem:foo",
  ];
  for (const p of mustBlock) {
    assert.equal(isSensitivePath(p), true, `敏感路径应拦截：${p}`);
  }

  const mustAllow = [
    "C:\\proj\\src\\hal_key.c",
    "C:\\proj\\inc\\app_key.h",
    "C:\\proj\\src\\env_sensor.c",
    "C:\\proj\\src\\keyboard.key.c",
    "/repo/.gitignore",
    "/repo/.github/workflows/ci.yml",
    "/repo/src/../inc/a.h",
    "",
  ];
  for (const p of mustAllow) {
    assert.equal(isSensitivePath(p), false, `普通路径不应误拦：${p}`);
  }
});

test("isSensitiveGlob：敏感通配变体、转义/大小写、?/范围/取反类、展开上限 fail-closed 与必放样例", () => {
  const mustBlock = [
    // K2 / T2.2 既有敏感通配绕过样例
    "**/.env*",
    "**/.{git,env}/**",
    "**/.g[i]t/**",
    "**/node_modules*/**",
    "**/id_rsa*",
    "**/*.{pem,key,p12,pfx}",
    "**/*.pem*",
    ".env*",
    ".{git,env}",
    ".g[i]t",
    "node_modules*",
    "id_rsa*",
    ".{pem,key,p12,pfx}",
    "*.pem*",
    // 顾问高风险预审加固：? / 字符范围 / 取反类 / 反斜杠转义 / 大小写折叠
    ".e?v",
    "**/.e?v*",
    "*.p?m",
    "**/*.p?m",
    "*.[o-q]em",
    "*.[O-Q]EM",
    "*.[!x]ey",
    "*.[^x]ey",
    "\\.env",
    "**/.e\\nv",
    "*.p\\em",
    "**/.ENV*",
    "**/*.PEM",
    "**/.G[I]T/**",
    // 超 MAX_GLOB_EXPANSION 上限 fail-closed 防 ReDoS/OOM
    `${"{a,b}".repeat(8)}.c`,
    "{1..200}.c",
    `${"[a-b]".repeat(8)}.c`,
    "[a-b]/[a-b]/[a-b]/[a-b]/[a-b]/[a-b]/[a-b]/[a-b].c",
  ];
  for (const g of mustBlock) {
    assert.equal(isSensitiveGlob(g), true, `敏感通配应拦截：${g}`);
  }

  const mustAllow = [
    // K2 / T2.2 全部必放样例
    "hal_key.c",
    "app_key.h",
    "env_sensor.c",
    "keyboard.key.c",
    "**/*.c",
    "**/*key*.h",
    // 常见源码通配防误杀
    "**/*",
    "**/*.*",
    "src/**/*.{c,h}",
    "**/.gitignore",
    "**/.github/**",
    "src/app?.c",
    "src/[a-z]*.c",
    "src/[!_]*.h",
    "*.p*",
    "",
  ];
  for (const g of mustAllow) {
    assert.equal(isSensitiveGlob(g), false, `必放/普通通配不应误拦：${g}`);
  }
});

test("resolveProbeTarget：相对路径按 cwd 解析、Read 空路径判 invalidPath、花括号与 Grep.glob 路径穿越拦截", () => {
  // Read 相对路径按 cwd 解析
  const r1 = resolveProbeTarget({
    toolName: "read",
    toolInput: { file_path: "src/main.c" },
    cwd: "/workspace/repo",
    pathImpl: path.posix,
  });
  assert.deepEqual(r1, {
    path: "/workspace/repo/src/main.c",
    globPattern: "",
    outOfRoot: false,
    invalidPath: false,
  });

  // Read 缺/空/空白 file_path 判 invalidPath: true，绝不回退 cwd
  for (const badInput of [{}, { file_path: "" }, { file_path: "   " }, { file_path: null }, { file_path: 42 }]) {
    const r = resolveProbeTarget({ toolName: "Read", toolInput: badInput, cwd: "/workspace/repo", pathImpl: path.posix });
    assert.equal(r.invalidPath, true, JSON.stringify(badInput));
    assert.equal(r.path, "");
  }

  // Grep/Glob 相对 path 按 cwd 解析，缺省 path 回退 cwd，缺省 cwd 回退 process.cwd()
  const g1 = resolveProbeTarget({
    toolName: "Grep",
    toolInput: { pattern: "foo", path: "src", glob: "**/*.h" },
    cwd: "/workspace/repo",
    pathImpl: path.posix,
  });
  assert.deepEqual(g1, {
    path: "/workspace/repo/src",
    globPattern: "**/*.h",
    outOfRoot: false,
    invalidPath: false,
  });

  const gDefaultCwd = resolveProbeTarget({
    toolName: "Glob",
    toolInput: { pattern: "src/**/*.{c,h}" },
  });
  assert.equal(gDefaultCwd.path, path.resolve(process.cwd()));
  assert.equal(gDefaultCwd.outOfRoot, false);

  // 红队花括号 / 路径穿越绕过样例必判 outOfRoot: true
  const globBypassPatterns = [
    "{../*,*.c}",
    "src/{../secret/*,*.c}",
    "{/etc/passwd,*.c}",
    "{C:/Users/**,*.c}",
    "src/[.][.]/secret/*",
    `${"{a,b}".repeat(8)}.c`,
  ];
  for (const pattern of globBypassPatterns) {
    const res = resolveProbeTarget({
      toolName: "Glob",
      toolInput: { pattern },
      cwd: "/workspace/repo",
      pathImpl: path.posix,
    });
    assert.equal(res.outOfRoot, true, `Glob 越界应拦：${pattern}`);
    assert.equal(res.globPattern, pattern);
  }

  for (const glob of ["../**/*.c", "/etc/*", "{../*,*.h}"]) {
    const res = resolveProbeTarget({
      toolName: "Grep",
      toolInput: { pattern: "secret", glob },
      cwd: "/workspace/repo",
      pathImpl: path.posix,
    });
    assert.equal(res.outOfRoot, true, `Grep.glob 越界应拦：${glob}`);
    assert.equal(res.globPattern, glob);
  }
});

test("evaluateProbeDispatch 与 countSessionDispatches：第 8 次允许、第 9 次拒绝、sessionId 过滤边界", () => {
  const records = [
    { t: "dispatch", sessionId: "s1" },
    { t: "dispatch", sessionId: "s2" },
    { t: "dispatch", sessionId: "s1" },
    { t: "tool", agentId: "a1" },
  ];
  assert.equal(countSessionDispatches(records, "s1"), 2);
  assert.equal(countSessionDispatches(records, ""), 3);
  assert.equal(countSessionDispatches(records), 3);

  assert.equal(evaluateProbeDispatch({ sessionDispatches: 7 }).allow, true);
  const ninth = evaluateProbeDispatch({ sessionDispatches: 8 });
  assert.equal(ninth.allow, false);
  assert.equal(ninth.code, "PROBE_DISPATCH_LIMIT");
  assert.match(ninth.reason, /ask-advisor/);
  assert.doesNotMatch(ninth.reason, /[\u4e00-\u9fff]/);
  const negDispatch = evaluateProbeDispatch({ sessionDispatches: -1 });
  assert.equal(negDispatch.code, "PROBE_STATE_INVALID");
  assert.doesNotMatch(negDispatch.reason, /[\u4e00-\u9fff]/);
  const emptyDispatch = evaluateProbeDispatch({});
  assert.equal(emptyDispatch.code, "PROBE_STATE_INVALID");
  assert.doesNotMatch(emptyDispatch.reason, /[\u4e00-\u9fff]/);
});

test("evaluateProbeToolCall：全量拒绝码、SubagentHandback 早退放行、R2 首次重试与 denySuffix、skipRootCheck 默认必检根", () => {
  const okBase = {
    toolName: "Read",
    rawPath: "/repo/src/a.c",
    canonicalPath: "/repo/src/a.c",
    canonicalRoots: ["/repo"],
    globPattern: "",
    outOfRoot: false,
    invalidPath: false,
    hasLimit: false,
    fileSize: 100,
    fileLineCount: 10,
    agentSummary: { toolCalls: 0, readBytes: 0 },
    platform: "linux",
  };

  // SubagentHandback（不同大小写）首条早退放行且 countUsage: false，即使预算超限或账本为空
  for (const name of ["SubagentHandback", "subagenthandback", "SUBAGENTHANDBACK"]) {
    const pass = evaluateProbeToolCall({
      toolName: name,
      agentSummary: null,
      canonicalPath: "",
      canonicalRoots: [],
    });
    assert.deepEqual(pass, { allow: true, code: "PROBE_PASSTHROUGH", reason: "", countUsage: false });
  }

  // 正常 Read 放行且 countUsage: true
  assert.deepEqual(evaluateProbeToolCall(okBase), { allow: true, code: "ALLOW", reason: "", countUsage: true });

  // 默认 skipRootCheck: false 必校根（空 canonicalPath / 空根必拒）
  const defaultRootCheck = evaluateProbeToolCall({
    ...okBase,
    canonicalPath: "",
    canonicalRoots: [],
  });
  assert.equal(defaultRootCheck.allow, false);
  assert.equal(defaultRootCheck.code, "PROBE_PATH_OUT_OF_ROOT");
  assert.ok(defaultRootCheck.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(defaultRootCheck.reason, /[\u4e00-\u9fff]/);

  // 1. ADVISOR_FORBIDDEN_TOOL
  const forbidden = evaluateProbeToolCall({ ...okBase, toolName: "Bash" });
  assert.equal(forbidden.allow, false);
  assert.equal(forbidden.code, "ADVISOR_FORBIDDEN_TOOL");
  assert.ok(forbidden.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(forbidden.reason, /[\u4e00-\u9fff]/);

  // 2. PROBE_READ_PATH_INVALID
  const invalidPath = evaluateProbeToolCall({ ...okBase, invalidPath: true, rawPath: "", canonicalPath: "" });
  assert.equal(invalidPath.allow, false);
  assert.equal(invalidPath.code, "PROBE_READ_PATH_INVALID");
  assert.ok(invalidPath.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(invalidPath.reason, /[\u4e00-\u9fff]/);

  // 3. PROBE_PATH_OUT_OF_ROOT（通过 outOfRoot 或根外路径）
  const outRoot = evaluateProbeToolCall({ ...okBase, canonicalPath: "/other/a.c" });
  assert.equal(outRoot.code, "PROBE_PATH_OUT_OF_ROOT");
  assert.ok(outRoot.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(outRoot.reason, /[\u4e00-\u9fff]/);

  // 4. PROBE_PATH_SENSITIVE（软链展开前含 node_modules、展开后在仓内普通目录仍判敏感）
  const sensLink = evaluateProbeToolCall({
    ...okBase,
    rawPath: "/repo/node_modules/link/a.c",
    canonicalPath: "/repo/src/a.c",
  });
  assert.equal(sensLink.code, "PROBE_PATH_SENSITIVE");
  assert.ok(sensLink.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(sensLink.reason, /[\u4e00-\u9fff]/);

  // 敏感 glob 也判 PROBE_PATH_SENSITIVE；checkSensitive: false 时跳过
  const sensGlob = evaluateProbeToolCall({
    ...okBase,
    toolName: "Glob",
    globPattern: "**/.e?v",
  });
  assert.equal(sensGlob.code, "PROBE_PATH_SENSITIVE");
  assert.doesNotMatch(sensGlob.reason, /[\u4e00-\u9fff]/);
  assert.equal(
    evaluateProbeToolCall({ ...okBase, toolName: "Glob", globPattern: "**/.e?v", checkSensitive: false }).allow,
    true
  );

  // 5. PROBE_STATE_INVALID
  const badState = evaluateProbeToolCall({ ...okBase, agentSummary: null });
  assert.equal(badState.code, "PROBE_STATE_INVALID");
  assert.ok(badState.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(badState.reason, /[\u4e00-\u9fff]/);

  // 6. PROBE_TOOL_CALL_LIMIT（字面量边界 9 放行、10 拒绝，用于验证上限 10 不偏移）
  assert.equal(evaluateProbeToolCall({ ...okBase, agentSummary: { toolCalls: 9, readBytes: 0 } }).allow, true);
  const callLimit = evaluateProbeToolCall({ ...okBase, agentSummary: { toolCalls: 10, readBytes: 0 } });
  assert.equal(callLimit.allow, false);
  assert.equal(callLimit.code, "PROBE_TOOL_CALL_LIMIT");
  assert.ok(callLimit.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(callLimit.reason, /[\u4e00-\u9fff]/);

  // 7. PROBE_READ_BYTES_LIMIT（边界 122879 放行、122880 拒绝）
  assert.equal(evaluateProbeToolCall({ ...okBase, agentSummary: { toolCalls: 0, readBytes: 122879 } }).allow, true);
  const bytesLimit = evaluateProbeToolCall({ ...okBase, agentSummary: { toolCalls: 0, readBytes: 122880 } });
  assert.equal(bytesLimit.code, "PROBE_READ_BYTES_LIMIT");
  assert.ok(bytesLimit.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(bytesLimit.reason, /[\u4e00-\u9fff]/);

  // 8. PROBE_READ_LIMIT_INVALID（含小写 read）
  assert.equal(evaluateProbeToolCall({ ...okBase, hasLimit: true, limit: 1 }).allow, true);
  assert.equal(evaluateProbeToolCall({ ...okBase, hasLimit: true, limit: 300 }).allow, true);
  for (const badLimit of [0, 301, 2.5, "10"]) {
    const res = evaluateProbeToolCall({ ...okBase, toolName: "read", hasLimit: true, limit: badLimit });
    assert.equal(res.code, "PROBE_READ_LIMIT_INVALID", String(badLimit));
    assert.ok(res.reason.includes(PROBE_HANDBACK_HINT));
    assert.doesNotMatch(res.reason, /[\u4e00-\u9fff]/);
  }

  // 9. PROBE_READ_NEEDS_LIMIT（R2：同时含 offset/limit 首次重试提示与 PROBE_HANDBACK_HINT，兼容自定义 denySuffix）
  assert.equal(evaluateProbeToolCall({ ...okBase, fileSize: 32768, fileLineCount: 300 }).allow, true);
  const needsLimitSize = evaluateProbeToolCall({ ...okBase, fileSize: 32769, fileLineCount: null });
  assert.equal(needsLimitSize.code, "PROBE_READ_NEEDS_LIMIT");
  assert.match(needsLimitSize.reason, /offset\/limit/);
  assert.match(needsLimitSize.reason, /retry once/i);
  assert.ok(needsLimitSize.reason.includes(PROBE_HANDBACK_HINT));
  assert.doesNotMatch(needsLimitSize.reason, /[\u4e00-\u9fff]/);

  const customSuffix = "自定义停止提示。";
  const needsLimitCustom = evaluateProbeToolCall({
    ...okBase,
    toolName: "READ",
    fileSize: 100,
    fileLineCount: 301,
    denySuffix: customSuffix,
  });
  assert.equal(needsLimitCustom.code, "PROBE_READ_NEEDS_LIMIT");
  assert.match(needsLimitCustom.reason, /offset\/limit/);
  assert.ok(needsLimitCustom.reason.includes(customSuffix));
  assert.equal(needsLimitCustom.reason.includes(PROBE_HANDBACK_HINT), false);

  const forbiddenCustom = evaluateProbeToolCall({ ...okBase, toolName: "Bash", denySuffix: customSuffix });
  assert.ok(forbiddenCustom.reason.includes(customSuffix));
  assert.equal(forbiddenCustom.reason.includes(PROBE_HANDBACK_HINT), false);

  // formatProbeBudgetNotice
  assert.equal(
    formatProbeBudgetNotice({ toolCalls: 3, readBytes: 24 * 1024 }),
    "ask-advisor probe budget: 3/10 tool calls, 24/120KB read"
  );
});

test("summarizeProbeAgent / summarizeLedger / estimateLedgerCostUsd：SendMessage 续跑去重计费、未记录用量与混合模型下限", () => {
  const records = [
    { t: "activate", ts: 1000, sessionId: "s1" },
    { t: "dispatch", ts: 1010, sessionId: "s1" },
    { t: "dispatch", ts: 1020, sessionId: "s2" },
    { t: "tool", ts: 1030, agentId: "a1", toolName: "Read" },
    { t: "read", ts: 1040, agentId: "a1", bytes: 4096 },
    { t: "tool", ts: 1050, agentId: "a2", toolName: "Grep" },
    { t: "read", ts: 1060, agentId: "a2", bytes: 2048 },
    // 同一 agentId="a1" 第 1 次 SubagentStop 写入 usage，随后 SendMessage 续跑触发第 2 次累积 usage：仅取最后一条防重复计费
    {
      t: "usage",
      ts: 1100,
      agentId: "a1",
      model: "claude-opus-5-5-20260201",
      inputTokens: 100_000,
      cacheReadTokens: 200_000,
      cacheCreationTokens: 50_000,
      outputTokens: 10_000,
      partial: true,
    },
    {
      t: "usage",
      ts: 1200,
      agentId: "a1",
      model: "claude-opus-5-5-20260201",
      inputTokens: 150_000,
      cacheReadTokens: 500_000,
      cacheCreationTokens: 100_000,
      outputTokens: 20_000,
      partial: false,
    },
    // 缺 agentId 的 usage 直接累加（Sonnet 带日期后缀）
    {
      t: "usage",
      ts: 1250,
      model: "claude-sonnet-5-5-20260301",
      inputTokens: 500_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 50_000,
      partial: false,
    },
  ];

  assert.deepEqual(summarizeProbeAgent(records, "a1"), { toolCalls: 1, readBytes: 4096 });
  assert.deepEqual(summarizeProbeAgent(records, "a2"), { toolCalls: 1, readBytes: 2048 });
  assert.deepEqual(summarizeProbeAgent(records, ""), { toolCalls: 0, readBytes: 0 });

  const sum = summarizeLedger(records, { sessionId: "s1", sinceTs: 0 });
  assert.equal(sum.dispatches, 1);
  assert.equal(sum.toolCalls, 2);
  assert.equal(sum.readBytes, 6144);
  // 仅计 a1 末条（150k/500k/100k/20k）+ 匿名 Sonnet（500k/0/0/50k）
  assert.equal(sum.inputTokens, 650_000);
  assert.equal(sum.cacheReadTokens, 500_000);
  assert.equal(sum.cacheCreationTokens, 100_000);
  assert.equal(sum.outputTokens, 70_000);
  assert.equal(sum.partialUsage, false);
  assert.equal(sum.agentsWithoutUsage, 1); // a2 有 tool 无 usage
  assert.deepEqual(sum.models, ["claude-opus-5-5-20260201", "claude-sonnet-5-5-20260301"]);
  assert.equal(sum.byModel["claude-opus-5-5-20260201"].count, 1);
  assert.equal(sum.byModel["claude-sonnet-5-5-20260301"].count, 1);

  // Opus: (150k*4 + 500k*0.2 + 100k*5 + 20k*20)/1e6 = (0.6 + 0.1 + 0.5 + 0.4) = 1.6
  // Sonnet: (500k*2 + 50k*10)/1e6 = (1.0 + 0.5) = 1.5 -> total 3.1
  const costKnown = estimateLedgerCostUsd(sum);
  assert.ok(Math.abs(costKnown.estimatedUsd - 3.1) < 1e-9, `期望 3.1，实际 ${costKnown.estimatedUsd}`);
  assert.deepEqual(costKnown.unknownModels, []);
  assert.equal(costKnown.isLowerBound, false);

  // Fable 5.2 + 未知模型混合 -> 对已知求和且 isLowerBound: true
  const mixedSummary = summarizeLedger([
    {
      t: "usage",
      ts: 1,
      agentId: "f1",
      model: "claude-fable-5-2-20260115",
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
    },
    {
      t: "usage",
      ts: 2,
      agentId: "u1",
      model: "custom-model-v1",
      inputTokens: 500_000,
      outputTokens: 10_000,
    },
  ]);
  const costMixed = estimateLedgerCostUsd(mixedSummary);
  assert.ok(Math.abs(costMixed.estimatedUsd - 8.0) < 1e-9);
  assert.deepEqual(costMixed.unknownModels, ["custom-model-v1"]);
  assert.equal(costMixed.isLowerBound, true);

  // 全未知模型 -> estimatedUsd: null, isLowerBound: true
  const unknownOnly = estimateLedgerCostUsd(
    summarizeLedger([{ t: "usage", ts: 1, agentId: "u1", model: "mystery-llm", inputTokens: 1000, outputTokens: 100 }])
  );
  assert.equal(unknownOnly.estimatedUsd, null);
  assert.deepEqual(unknownOnly.unknownModels, ["mystery-llm"]);
  assert.equal(unknownOnly.isLowerBound, true);

  // 无任何 usage -> estimatedUsd: 0, isLowerBound: false
  assert.deepEqual(estimateLedgerCostUsd(summarizeLedger([])), {
    estimatedUsd: 0,
    unknownModels: [],
    isLowerBound: false,
  });
});

test("judgeProbeVerification：同毫秒下标切片、连续 unknown 升 fail、ok 重置、无 activate/派发判 fail、跨文件借用起点", () => {
  // 空账本 / 无 activate 且无 borrowedActivateTs -> fail
  assert.equal(judgeProbeVerification([]).result, "fail");
  assert.equal(judgeProbeVerification([{ t: "dispatch", ts: 100, sessionId: "s1" }], { sessionId: "s1" }).result, "fail");

  // 有 activate 无 dispatch -> fail
  assert.equal(judgeProbeVerification([{ t: "activate", ts: 100 }], { sessionId: "s1" }).result, "fail");

  // 同毫秒 activate + dispatch + tool（按末条 activate 下标切片消除同毫秒竞态） -> ok
  assert.equal(
    judgeProbeVerification(
      [
        { t: "activate", ts: 1000, sessionId: "s1" },
        { t: "dispatch", ts: 1000, sessionId: "s1" },
        { t: "tool", ts: 1000, agentId: "a1" },
      ],
      { sessionId: "s1" }
    ).result,
    "ok"
  );

  // 第 1 次缺 tool/usage -> unknown；第 2 次因 priorConsecutiveUnknown + 1 >= 2 -> fail
  const baseNoTool = [
    { t: "activate", ts: 1000, sessionId: "s1" },
    { t: "dispatch", ts: 1010, sessionId: "s1" },
  ];
  assert.equal(judgeProbeVerification(baseNoTool, { sessionId: "s1" }).result, "unknown");
  assert.equal(
    judgeProbeVerification([...baseNoTool, { t: "verify", ts: 1020, result: "unknown" }], { sessionId: "s1" }).result,
    "fail"
  );

  // 期间遇 verify(ok) 重置连续 unknown 计数
  assert.equal(
    judgeProbeVerification(
      [
        ...baseNoTool,
        { t: "verify", ts: 1020, result: "unknown" },
        { t: "verify", ts: 1030, result: "ok" },
      ],
      { sessionId: "s1" }
    ).result,
    "unknown"
  );

  // sessionId 非空时过滤其他会话 dispatch；为空时不过滤
  const otherSessionRecords = [
    { t: "activate", ts: 1000 },
    { t: "dispatch", ts: 1010, sessionId: "other-session" },
    { t: "usage", ts: 1020, agentId: "a1" },
  ];
  assert.equal(judgeProbeVerification(otherSessionRecords, { sessionId: "s1" }).result, "fail");
  assert.equal(judgeProbeVerification(otherSessionRecords, { sessionId: "" }).result, "ok");

  // 跨文件借用 borrowedActivateTs（文件自身无 activate，按 ts >= borrowedActivateTs 切片）
  const borrowedRecords = [
    { t: "dispatch", ts: 500, sessionId: "real-sid" },
    { t: "tool", ts: 510, agentId: "old" },
    { t: "dispatch", ts: 2000, sessionId: "real-sid" },
    { t: "usage", ts: 2050, agentId: "new" },
  ];
  assert.equal(judgeProbeVerification(borrowedRecords, { sessionId: "", borrowedActivateTs: 2000 }).result, "ok");
  assert.equal(judgeProbeVerification(borrowedRecords, { sessionId: "", borrowedActivateTs: 2100 }).result, "fail");
});

// ---------- T3 advisor-hook.mjs 取证接线 CLI 契约单测 ----------

function runHookIsolated(args, stdinText = "", envOverrides = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_PROJECT_DIR;
  for (const [key, val] of Object.entries(envOverrides)) {
    if (val === undefined || val === null) {
      delete env[key];
    } else {
      env[key] = String(val);
    }
  }
  return spawnSync(process.execPath, [HOOK_SCRIPT, ...args], {
    input: stdinText,
    encoding: "utf8",
    env,
  });
}

function parseClaudeDenyReason(res) {
  assert.equal(res.status, 0, `期望 exit 0，实际 ${res.status}，stderr=${res.stderr}`);
  assert.ok(res.stdout.trim().length > 0, `期望输出 deny JSON，实际 stdout 为空，stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
  return parsed.hookSpecificOutput.permissionDecisionReason;
}

function assertEnglishDenyOuterTemplate(reason, expectedCode, expectedPrefixRegex) {
  assert.ok(
    reason.startsWith(`[${expectedCode}] `),
    `期望前缀 [${expectedCode}]，实际：${reason}`
  );
  const openIdx = reason.indexOf("(");
  const closeIdx = reason.lastIndexOf(")");
  const outer =
    openIdx >= 0 && closeIdx > openIdx
      ? `${reason.slice(0, openIdx)}${reason.slice(closeIdx + 1)}`
      : reason;
  assert.doesNotMatch(outer, /[\u4e00-\u9fff]/, `[${expectedCode}] 外层模板不得含中文：${outer}`);
  assert.match(outer, expectedPrefixRegex);
}

function makeTempSandbox(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, "state");
  const homeDir = path.join(root, "home");
  const projectDir = path.join(root, "project");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  return { root, stateDir, homeDir, projectDir };
}

function writeProbeAgentFile(filePath, scriptPath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const normalized = scriptPath.replace(/\\/g, "/");
  const content = [
    "---",
    `name: ${PROBE_AGENT_NAME}`,
    "model: inherit",
    "effort: high",
    "maxTurns: 12",
    "tools: Read, Grep, Glob",
    "hooks:",
    "  PreToolUse:",
    '    - matcher: "Read|Grep|Glob"',
    "      hooks:",
    "        - type: command",
    `          command: 'node "${normalized}" --host claude --event pre'`,
    "          timeout: 10",
    "  PostToolUse:",
    '    - matcher: "Read|Grep|Glob"',
    "      hooks:",
    "        - type: command",
    `          command: 'node "${normalized}" --host claude --event post-read'`,
    "          timeout: 10",
    "  Stop:",
    "    - hooks:",
    "        - type: command",
    `          command: 'node "${normalized}" --host claude --event subagent-stop'`,
    "          timeout: 10",
    "---",
    "",
    "只读取证顾问测试模板。",
    "",
  ].join("\n");
  fs.writeFileSync(filePath, content, "utf8");
}

function writeClaudeSettings(filePath, settingsObj, withBom = false) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = `${withBom ? "\uFEFF" : ""}${JSON.stringify(settingsObj, null, 2)}\n`;
  fs.writeFileSync(filePath, text, "utf8");
}

function createDirLink(linkPath, targetPath) {
  try {
    if (process.platform === "win32") {
      fs.symlinkSync(targetPath, linkPath, "junction");
    } else {
      fs.symlinkSync(targetPath, linkPath, "dir");
    }
    return true;
  } catch {
    return false;
  }
}

function queryWindowsShortPath(targetPath) {
  if (process.platform !== "win32") {
    return null;
  }
  const res = spawnSync("cmd.exe", ["/c", "for", "%I", "in", `("${targetPath}")`, "do", "@echo", "%~sI"], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    return null;
  }
  const line = res.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
  if (!line || line.toLowerCase() === targetPath.toLowerCase()) {
    return null;
  }
  return line;
}

test("T3 CLI 参数校验、普通 --activate 不写账本与非法宿主/路数拒收", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-args-");
  try {
    // 互斥模式与非法路数参数直接 exit 1，绝不静默覆盖
    const badCombos = [
      ["--activate", "--deactivate"],
      ["--verify-probe", "--status"],
      ["--activate", "--verify-probe"],
      ["--deactivate", "--status"],
      ["--activate", "--clear"],
      ["--clear", "--status"],
      ["--burst", "2", "--clear"],
      ["--burst", "2", "--lanes", "3"],
      ["--lanes", "2"],
      ["--lanes", "4", "--activate"],
      ["--burst", "0"],
      ["--deactivate", "--lanes", "2"],
      ["--selfcheck"],
      ["--deactivate", "--selfcheck"],
      ["--verify-probe", "--selfcheck"],
      ["--status", "--selfcheck"],
      ["--selfcheck", "--host", "claude", "--event", "pre"],
      ["--home", "--status"],
      ["--host", "unsupported", "--event", "pre"],
    ];
    for (const args of badCombos) {
      const res = runHookIsolated(args, "");
      assert.equal(res.status, 1, `期望 exit 1：${args.join(" ")}`);
      assert.match(res.stderr, /参数错误/);
    }

    // --event 报错枚举包含 post-read 与 subagent-stop
    const badEvent = runHookIsolated(["--host", "claude", "--event", "unknown"], "{}");
    assert.equal(badEvent.status, 1);
    assert.match(badEvent.stderr, /post-read/);
    assert.match(badEvent.stderr, /subagent-stop/);

    // 普通 --activate（无 --selfcheck 且无 --lanes）不写账本且不依赖 CLAUDE_CODE_SESSION_ID
    const plainAct = runHookIsolated([
      "--activate",
      "--cwd",
      projectDir,
      "--state-dir",
      stateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(plainAct.status, 0);
    assert.match(plainAct.stdout, /已激活 Hook 工作区状态/);
    assert.equal(fs.existsSync(path.join(stateDir, "ledger")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 取证派发：第 8 次允许、第 9 次拒派、超长胶囊不写 dispatch、命名空间前缀与账本/session_id fail-closed", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-dispatch-");
  const sessionId = "sess_dispatch_01";
  const ledgerFile = path.join(stateDir, "ledger", `${sessionId}.jsonl`);
  const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];
  try {
    // 1. 胶囊超长被拒时不写 dispatch
    const overCapsule = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sessionId,
        tool_name: "Agent",
        tool_input: { subagent_type: "  ask-advisor-probe  ", prompt: "x".repeat(MAX_CONTEXT_CHARS + 1) },
      })
    );
    const overReason = parseClaudeDenyReason(overCapsule);
    assert.match(overReason, /^\[CONTEXT_BUDGET_EXCEEDED\] /);
    assert.equal(fs.existsSync(ledgerFile), false);

    // 2. 零工具顾问递归派发取证顾问被拒且不写 dispatch
    const recurse = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sessionId,
        agent_type: "ask-advisor",
        tool_name: "Task",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 递归" },
      })
    );
    assert.match(parseClaudeDenyReason(recurse), /^\[ADVISOR_FORBIDDEN_TOOL\] /);
    assert.equal(fs.existsSync(ledgerFile), false);

    // 3. 连续 8 次派发允许（混用 Agent / Task / 命名空间前缀 / 前后空白 / JSON 字符串 tool_input）
    for (let i = 0; i < MAX_PROBE_DISPATCHES_PER_SESSION; i += 1) {
      const target = i % 2 === 0 ? "  ask-advisor-probe " : "my-plugin:ask-advisor-probe";
      const toolName = i % 3 === 0 ? "Task" : "Agent";
      const toolInput =
        i === 1
          ? JSON.stringify({ name: target, prompt: `[焦点] 第 ${i + 1} 次` })
          : { subagent_type: target, prompt: `[焦点] 第 ${i + 1} 次` };
      const res = runHookIsolated(
        preArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: sessionId,
          tool_use_id: `tu-${i + 1}`,
          tool_name: toolName,
          tool_input: toolInput,
        })
      );
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), "", `第 ${i + 1} 次派发应放行`);
    }
    const linesAfter8 = fs.readFileSync(ledgerFile, "utf8").trim().split(/\n/);
    assert.equal(linesAfter8.length, MAX_PROBE_DISPATCHES_PER_SESSION);

    // 4. 第 9 次派发被拒且不写第 9 条 dispatch
    const ninth = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sessionId,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 第 9 次" },
      })
    );
    const ninthReason = parseClaudeDenyReason(ninth);
    assert.match(ninthReason, /^\[PROBE_DISPATCH_LIMIT\] /);
    assert.match(ninthReason, /ask-advisor/);
    assert.equal(fs.readFileSync(ledgerFile, "utf8").trim().split(/\n/).length, MAX_PROBE_DISPATCHES_PER_SESSION);

    // 5. 缺失与非法 session_id（含 .. / . / a/b / a\b / 超长）派发取证顾问严格 fail-closed
    const badSessions = [undefined, "", "   ", ".", "..", "../escape", "a/b", "a\\b", "s".repeat(129)];
    for (const badSid of badSessions) {
      const body = {
        cwd: projectDir,
        tool_name: "Task",
        tool_input: { subagent_type: "plugin:ask-advisor-probe", prompt: "[焦点] 合法短胶囊" },
      };
      if (badSid !== undefined) {
        body.session_id = badSid;
      }
      const res = runHookIsolated(preArgs, JSON.stringify(body));
      const reason = parseClaudeDenyReason(res);
      assert.match(reason, /^\[PROBE_LEDGER_ERROR\] /, `非法 session_id=${String(badSid)}`);
      assert.match(reason, /ask-advisor/);
      assertEnglishDenyOuterTemplate(
        reason,
        "PROBE_LEDGER_ERROR",
        /^\[PROBE_LEDGER_ERROR\] Probe ledger is unavailable; fall back to the zero-tool ask-advisor\b/
      );
    }

    // 6. 账本损坏时派发取证顾问严格 fail-closed 输出 [PROBE_LEDGER_ERROR]
    const corruptSid = "sess_corrupt_dispatch";
    const corruptLedger = path.join(stateDir, "ledger", `${corruptSid}.jsonl`);
    fs.mkdirSync(path.dirname(corruptLedger), { recursive: true });
    fs.writeFileSync(corruptLedger, '{"t":"dispatch"\n', "utf8");
    const corruptRes = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: corruptSid,
        tool_name: "Agent",
        tool_input: { subagent_type: "plugin:ask-advisor-probe", prompt: "[焦点] 损坏账本派发" },
      })
    );
    const corruptReason = parseClaudeDenyReason(corruptRes);
    assert.match(corruptReason, /^\[PROBE_LEDGER_ERROR\] /);
    assert.match(corruptReason, /ask-advisor/);
    assertEnglishDenyOuterTemplate(
      corruptReason,
      "PROBE_LEDGER_ERROR",
      /^\[PROBE_LEDGER_ERROR\] Probe ledger is unavailable; fall back to the zero-tool ask-advisor\b/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 取证内部 PreToolUse：路径安全、联接/双检/Windows 变体、敏感 glob、空路径、ENOENT/目录、预算、limit 与 >1MB 性能", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-probe-pre-");
  const outsideDir = path.join(root, "outside");
  const siblingPrefixDir = path.join(root, "project2");
  const srcDir = path.join(projectDir, "src");
  const nodeModulesDir = path.join(projectDir, "node_modules");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(siblingPrefixDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(nodeModulesDir, { recursive: true });

  const normalFile = path.join(srcDir, "hal_key.c");
  const envSensorFile = path.join(srcDir, "env_sensor.c");
  const dotEnvFile = path.join(projectDir, ".env");
  const serverKeyFile = path.join(projectDir, "server.key");
  const outsideFile = path.join(outsideDir, "secret.txt");
  const siblingFile = path.join(siblingPrefixDir, "leak.c");
  const file301Lines = path.join(srcDir, "lines301.c");
  const bigFile = path.join(srcDir, "big_over_1mb.bin");
  const nmPkgDir = path.join(nodeModulesDir, "pkg");
  fs.mkdirSync(nmPkgDir, { recursive: true });
  const nmIndexFile = path.join(nmPkgDir, "index.js");

  fs.writeFileSync(normalFile, "int key_init(void) { return 0; }\n", "utf8");
  fs.writeFileSync(envSensorFile, "int env_read(void) { return 1; }\n", "utf8");
  fs.writeFileSync(dotEnvFile, "SECRET=1\n", "utf8");
  fs.writeFileSync(serverKeyFile, "PRIVATE\n", "utf8");
  fs.writeFileSync(outsideFile, "outside\n", "utf8");
  fs.writeFileSync(siblingFile, "sibling\n", "utf8");
  fs.writeFileSync(nmIndexFile, "export const x = 1;\n", "utf8");
  fs.writeFileSync(
    file301Lines,
    Array.from({ length: PROBE_LARGE_FILE_LINES + 1 }, (_, i) => `l${i}`).join("\n") + "\n",
    "utf8"
  );
  // 2MB 大文件：不带 limit 必须仅 statSync 拒绝且远快于 10 秒
  fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024, 0x61));

  const env = { CLAUDE_PROJECT_DIR: projectDir };
  const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];
  const sid = "sess_probe_pre";
  const callProbe = (toolName, toolInput, agentId = "agent-check", sessionId = sid) =>
    runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sessionId,
        agent_type: PROBE_AGENT_NAME,
        agent_id: agentId,
        tool_name: toolName,
        tool_input: toolInput,
      }),
      env
    );
  const expectProbeDeny = (res, expectedCode, label) => {
    const reason = parseClaudeDenyReason(res);
    assert.ok(
      reason.startsWith(`[${expectedCode}] `),
      `${label}: 期望前缀 [${expectedCode}]，实际：${reason}`
    );
    assert.ok(
      reason.includes(PROBE_HANDBACK_HINT),
      `${label}: 期望包含交回提示，实际：${reason}`
    );
    return reason;
  };

  try {
    // 1. 缺/空 agent_id 与非法 session_id 严格 fail-closed
    for (const badAid of ["", "   ", undefined]) {
      const body = {
        cwd: projectDir,
        session_id: sid,
        agent_type: PROBE_AGENT_NAME,
        tool_name: "Read",
        tool_input: { file_path: normalFile },
      };
      if (badAid !== undefined) {
        body.agent_id = badAid;
      }
      const badAidReason = expectProbeDeny(
        runHookIsolated(preArgs, JSON.stringify(body), env),
        "PROBE_HOOK_ERROR",
        `badAid=${badAid}`
      );
      assertEnglishDenyOuterTemplate(
        badAidReason,
        "PROBE_HOOK_ERROR",
        /^\[PROBE_HOOK_ERROR\] Probe hook execution failed; denied fail-closed\b/
      );
    }
    const badSidReason = expectProbeDeny(
      callProbe("Read", { file_path: normalFile }, "agent-check", "../bad"),
      "PROBE_HOOK_ERROR",
      "badSid"
    );
    assertEnglishDenyOuterTemplate(
      badSidReason,
      "PROBE_HOOK_ERROR",
      /^\[PROBE_HOOK_ERROR\] Probe hook execution failed; denied fail-closed\b/
    );

    // 2. 禁用工具
    expectProbeDeny(callProbe("Bash", { command: "ls" }), "ADVISOR_FORBIDDEN_TOOL", "Bash");

    // 3. Read 空 / 纯空白 / 缺失 file_path（绝不回退 cwd）
    for (const badInput of [{}, { file_path: "" }, { file_path: "   " }]) {
      expectProbeDeny(callProbe("Read", badInput), "PROBE_READ_PATH_INVALID", JSON.stringify(badInput));
    }

    // 4. 越界路径与前缀穿透（project2 不能匹配 project）
    expectProbeDeny(callProbe("Read", { file_path: outsideFile }), "PROBE_PATH_OUT_OF_ROOT", "outside");
    expectProbeDeny(callProbe("Read", { file_path: siblingFile }), "PROBE_PATH_OUT_OF_ROOT", "sibling prefix");

    // 5. 目录联接/软链接指向项目外 & 悬空联接指向项目外不存在路径 & node_modules 联接指向仓内 src 双检
    const outsideLink = path.join(projectDir, "link_outside");
    if (createDirLink(outsideLink, outsideDir)) {
      expectProbeDeny(
        callProbe("Read", { file_path: path.join(outsideLink, "secret.txt") }),
        "PROBE_PATH_OUT_OF_ROOT",
        "symlink/junction outside"
      );
    }
    const danglingLink = path.join(projectDir, "link_dangling");
    const missingOutsideDir = path.join(outsideDir, "not_created_yet");
    if (createDirLink(danglingLink, missingOutsideDir)) {
      expectProbeDeny(
        callProbe("Read", { file_path: path.join(danglingLink, "x.txt") }),
        "PROBE_PATH_OUT_OF_ROOT",
        "dangling symlink/junction outside"
      );
    }
    const nmInternalLink = path.join(nodeModulesDir, "internal_src");
    if (createDirLink(nmInternalLink, srcDir)) {
      expectProbeDeny(
        callProbe("Read", { file_path: path.join(nmInternalLink, "hal_key.c") }),
        "PROBE_PATH_SENSITIVE",
        "node_modules link to inside src dual-check"
      );
    }

    // 6. 敏感路径、Windows \\?\ 前缀、NTFS ADS、尾部点/空格与 8.3 短路径
    expectProbeDeny(callProbe("Read", { file_path: dotEnvFile }), "PROBE_PATH_SENSITIVE", ".env");
    expectProbeDeny(callProbe("Read", { file_path: serverKeyFile }), "PROBE_PATH_SENSITIVE", "server.key");
    expectProbeDeny(callProbe("Read", { file_path: nmIndexFile }), "PROBE_PATH_SENSITIVE", "node_modules");
    expectProbeDeny(callProbe("Read", { file_path: `${dotEnvFile}::$DATA` }), "PROBE_PATH_SENSITIVE", ".env::$DATA");
    expectProbeDeny(callProbe("Read", { file_path: `${serverKeyFile}.` }), "PROBE_PATH_SENSITIVE", "server.key.");
    expectProbeDeny(callProbe("Read", { file_path: `${dotEnvFile} ` }), "PROBE_PATH_SENSITIVE", ".env trailing space");

    if (process.platform === "win32") {
      const extNormal = `\\\\?\\${normalFile}`;
      const extNormalRes = callProbe("Read", { file_path: extNormal }, "agent-win-ext");
      assert.equal(extNormalRes.status, 0);
      assert.equal(extNormalRes.stdout.trim(), "", "\\\\?\\ 根内普通文件应放行");
      expectProbeDeny(callProbe("Read", { file_path: `\\\\?\\${outsideFile}` }), "PROBE_PATH_OUT_OF_ROOT", "\\\\?\\ outside");
      expectProbeDeny(callProbe("Read", { file_path: `\\\\?\\${dotEnvFile}` }), "PROBE_PATH_SENSITIVE", "\\\\?\\ .env");

      const shortNm = queryWindowsShortPath(nodeModulesDir);
      if (shortNm) {
        expectProbeDeny(
          callProbe("Read", { file_path: path.join(shortNm, "pkg", "index.js") }),
          "PROBE_PATH_SENSITIVE",
          `8.3 short path (${shortNm})`
        );
      }
    }

    // 7. 敏感 glob 与花括号/路径穿越 glob
    for (const pat of ["**/.{git,env}/**", "**/.g[i]t/**", "**/*.{pem,key,p12,pfx}", "**/.e?v"]) {
      expectProbeDeny(callProbe("Glob", { pattern: pat }), "PROBE_PATH_SENSITIVE", `Glob ${pat}`);
      expectProbeDeny(callProbe("Grep", { pattern: "foo", glob: pat }), "PROBE_PATH_SENSITIVE", `Grep ${pat}`);
    }
    expectProbeDeny(callProbe("Glob", { pattern: "{../*,*.c}" }), "PROBE_PATH_OUT_OF_ROOT", "Glob brace escape");
    expectProbeDeny(callProbe("Grep", { pattern: "foo", glob: "../**/*.c" }), "PROBE_PATH_OUT_OF_ROOT", "Grep glob escape");

    // 8. 普通源码文件、ENOENT 与目录 Read 不误触发 fail-closed 且不卡死
    for (const okTarget of [normalFile, envSensorFile, path.join(srcDir, "missing_file.c"), srcDir]) {
      const res = callProbe("Read", { file_path: okTarget }, "agent-ok");
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), "", `应放行：${okTarget}`);
    }

    // 9. Read limit 越界、301 行小文件无 limit 与 >1MB 大文件无 limit 耗时
    for (const badLimit of [0, 301, 1.5, "10"]) {
      expectProbeDeny(callProbe("read", { file_path: normalFile, limit: badLimit }), "PROBE_READ_LIMIT_INVALID", `limit=${badLimit}`);
    }
    const r301 = expectProbeDeny(callProbe("Read", { file_path: file301Lines }), "PROBE_READ_NEEDS_LIMIT", "301 lines");
    assert.match(r301, /offset\/limit/);
    assert.equal(callProbe("Read", { file_path: file301Lines, limit: 200 }, "agent-limit-ok").stdout.trim(), "");

    const t0 = Date.now();
    expectProbeDeny(callProbe("Read", { file_path: bigFile }), "PROBE_READ_NEEDS_LIMIT", "2MB file");
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 5000, `>1MB 文件无 limit 拦截耗时过长：${elapsedMs}ms`);
    assert.equal(callProbe("Read", { file_path: bigFile, limit: 50 }, "agent-limit-ok").stdout.trim(), "");

    // 10. 并发双 agent_id 预算隔离（超 10 次 & 超 120KB）
    for (let i = 0; i < PROBE_MAX_TOOL_CALLS; i += 1) {
      assert.equal(callProbe("Read", { file_path: "src/hal_key.c" }, "agent-a").stdout.trim(), "");
    }
    expectProbeDeny(callProbe("Read", { file_path: "src/hal_key.c" }, "agent-a"), "PROBE_TOOL_CALL_LIMIT", "agent-a 11th");
    // agent-b 独立不受 agent-a 影响
    assert.equal(callProbe("Read", { file_path: "src/hal_key.c" }, "agent-b").stdout.trim(), "");

    // agent-bytes 通过 post-read 累积满 120KB 后被拒，agent-b 仍放行
    const postReadArgs = ["--host", "claude", "--event", "post-read", "--state-dir", stateDir, "--home", homeDir];
    const prRes = runHookIsolated(
      postReadArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sid,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "agent-bytes",
        tool_name: "Read",
        tool_response: { text: "b".repeat(PROBE_MAX_READ_BYTES) },
      }),
      env
    );
    assert.equal(prRes.status, 0);
    expectProbeDeny(callProbe("Read", { file_path: normalFile }, "agent-bytes"), "PROBE_READ_BYTES_LIMIT", "agent-bytes 120KB");
    assert.equal(callProbe("Read", { file_path: normalFile }, "agent-b").stdout.trim(), "");

    // 11. SubagentHandback 早退放行（即使 agent-a 已达 10 次上限）且不增加 tool 次数
    const ledgerPath = path.join(stateDir, "ledger", `${sid}.jsonl`);
    const countBefore = fs.readFileSync(ledgerPath, "utf8").trim().split(/\n/).length;
    for (const hb of ["SubagentHandback", "subagenthandback"]) {
      const hbRes = callProbe(hb, { summary: "done" }, "agent-a");
      assert.equal(hbRes.status, 0);
      assert.equal(hbRes.stdout.trim(), "");
    }
    const countAfter = fs.readFileSync(ledgerPath, "utf8").trim().split(/\n/).length;
    assert.equal(countAfter, countBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 additionalDirectories（含 UTF-8 BOM 与损坏 local 降级）、非取证 Read 不记账、post-read 回告与异常协议隔离", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-roots-");
  const extraHomeDir = path.join(root, "extra_home");
  const extraRelDir = path.join(root, "extra_rel");
  fs.mkdirSync(extraHomeDir, { recursive: true });
  fs.mkdirSync(extraRelDir, { recursive: true });
  const extraHomeFile = path.join(extraHomeDir, "a.h");
  const extraRelFile = path.join(extraRelDir, "b.h");
  const projFile = path.join(projectDir, "main.c");
  fs.writeFileSync(extraHomeFile, "#define A 1\n", "utf8");
  fs.writeFileSync(extraRelFile, "#define B 2\n", "utf8");
  fs.writeFileSync(projFile, "int main(void) { return 0; }\n", "utf8");

  try {
    // 用户级 settings.json 带 UTF-8 BOM，项目级含相对路径，local 损坏不阻塞读根
    writeClaudeSettings(
      path.join(homeDir, ".claude", "settings.json"),
      { permissions: { additionalDirectories: [extraHomeDir] } },
      true
    );
    writeClaudeSettings(path.join(projectDir, ".claude", "settings.json"), {
      permissions: { additionalDirectories: ["../extra_rel"] },
    });
    fs.writeFileSync(path.join(projectDir, ".claude", "settings.local.json"), "{broken", "utf8");

    const env = { CLAUDE_PROJECT_DIR: projectDir };
    const sid = "sess_extra";
    const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];
    for (const targetFile of [extraHomeFile, extraRelFile, projFile]) {
      const res = runHookIsolated(
        preArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: sid,
          agent_type: PROBE_AGENT_NAME,
          agent_id: "a1",
          tool_name: "Read",
          tool_input: { file_path: targetFile },
        }),
        env
      );
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), "", `additionalDirectories 内文件应放行：${targetFile}`);
      assert.match(res.stderr, /settings\.local\.json/);
    }

    // post-read 记账并输出预算回告 additionalContext（含中文 UTF-8 字节）
    const postReadArgs = ["--host", "claude", "--event", "post-read", "--state-dir", stateDir, "--home", homeDir];
    const postRes = runHookIsolated(
      postReadArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sid,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "a1",
        tool_name: "Read",
        tool_response: { content: "中文".repeat(512), meta: [1, true, null] }, // 6 * 512 = 3072B = 3KB
      }),
      env
    );
    assert.equal(postRes.status, 0);
    const parsedPost = JSON.parse(postRes.stdout);
    assert.equal(parsedPost.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.equal(
      parsedPost.hookSpecificOutput.additionalContext,
      "ask-advisor probe budget: 3/10 tool calls, 3/120KB read"
    );

    // 非取证 agent 的 Read（含 agent_id 碰撞 ask-advisor-probe 但 agent_type 非取证）不产生账本记录
    const nonProbeSid = "sess_non_probe";
    for (const agentInfo of [
      {},
      { agent_type: "Explore", agent_id: "e1" },
      { agent_type: "general", agent_id: "ask-advisor-probe" },
    ]) {
      const rPre = runHookIsolated(
        preArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: nonProbeSid,
          ...agentInfo,
          tool_name: "Read",
          tool_input: { file_path: projFile },
        }),
        env
      );
      assert.equal(rPre.status, 0);
      assert.equal(rPre.stdout.trim(), "");
      const rPost = runHookIsolated(
        postReadArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: nonProbeSid,
          ...agentInfo,
          tool_name: "Read",
          tool_response: "hello",
        }),
        env
      );
      assert.equal(rPost.status, 0);
      assert.equal(rPost.stdout.trim(), "");
    }
    assert.equal(fs.existsSync(path.join(stateDir, "ledger", `${nonProbeSid}.jsonl`)), false);

    // 账本损坏：取证内部 pre fail-closed 输出 deny JSON；post-read 仅写 stderr 且绝不输出 PreToolUse deny JSON；非法 stdin 仍 fail-open
    const corruptSid = "sess_corrupt_internal";
    const corruptFile = path.join(stateDir, "ledger", `${corruptSid}.jsonl`);
    fs.writeFileSync(corruptFile, "{corrupt-json-line\n", "utf8");

    const preCorrupt = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: corruptSid,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "a1",
        tool_name: "Read",
        tool_input: { file_path: projFile },
      }),
      env
    );
    const denyReason = parseClaudeDenyReason(preCorrupt);
    assert.match(denyReason, /^\[PROBE_HOOK_ERROR\] /);
    assert.ok(denyReason.includes(PROBE_HANDBACK_HINT));
    assertEnglishDenyOuterTemplate(
      denyReason,
      "PROBE_HOOK_ERROR",
      /^\[PROBE_HOOK_ERROR\] Probe hook execution failed; denied fail-closed\b/
    );

    const postCorrupt = runHookIsolated(
      postReadArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: corruptSid,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "a1",
        tool_name: "Read",
        tool_response: "ok",
      }),
      env
    );
    assert.equal(postCorrupt.status, 0);
    assert.equal(postCorrupt.stdout.trim(), "");
    assert.match(postCorrupt.stderr, /Hook 执行异常/);

    const badStdin = runHookIsolated(preArgs, "{bad-json", env);
    assert.equal(badStdin.status, 0);
    assert.equal(badStdin.stdout.trim(), "");
    assert.match(badStdin.stderr, /JSON 解析失败/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 subagent-stop：message.model 提取、message.id 去重、缺失 id 不折叠、半行容错、SendMessage 去重计费与空 agent_type 忽略", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-stop-");
  const stopArgs = ["--host", "claude", "--event", "subagent-stop", "--state-dir", stateDir, "--home", homeDir];
  const sid = "sess_stop_01";
  const ledgerFile = path.join(stateDir, "ledger", `${sid}.jsonl`);
  try {
    // 1. 空 agent_type 与非取证 agent_type 即使 transcript 不存在也静默忽略
    for (const agentType of ["", "   ", undefined, "Explore"]) {
      const body = {
        cwd: projectDir,
        session_id: sid,
        agent_id: "ignored",
        agent_transcript_path: path.join(root, "does-not-exist.jsonl"),
      };
      if (agentType !== undefined) {
        body.agent_type = agentType;
      }
      const res = runHookIsolated(stopArgs, JSON.stringify(body));
      assert.equal(res.status, 0);
      assert.equal(res.stdout, "");
      assert.equal(res.stderr, "");
    }
    assert.equal(fs.existsSync(ledgerFile), false);

    // 2. 正常 transcript：同 message.id 取末条、缺失 id 不折叠、从 message.model（非 usage 内）提模型名
    const t1 = path.join(root, "t1.jsonl");
    fs.writeFileSync(
      t1,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "check" } }),
        JSON.stringify({
          type: "assistant",
          message: {
            id: "msg_1",
            role: "assistant",
            model: "claude-opus-5-5-20260201",
            usage: { model: "wrong-model", input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            id: "msg_1",
            role: "assistant",
            model: "claude-opus-5-5-20260201",
            usage: { model: "wrong-model", input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 50_000 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-5-5-20260201",
            usage: { input_tokens: 20_000, output_tokens: 5_000 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            id: "",
            role: "assistant",
            model: "claude-opus-5-5-20260201",
            usage: { input_tokens: 30_000, output_tokens: 5_000 },
          },
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    const stop1 = runHookIsolated(
      stopArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sid,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "probe-1",
        agent_transcript_path: t1,
      })
    );
    assert.equal(stop1.status, 0);
    const rec1 = JSON.parse(fs.readFileSync(ledgerFile, "utf8").trim());
    assert.equal(rec1.t, "usage");
    assert.equal(rec1.agentId, "probe-1");
    assert.equal(rec1.model, "claude-opus-5-5-20260201");
    assert.equal(rec1.inputTokens, 150_000);
    assert.equal(rec1.outputTokens, 20_000);
    assert.equal(rec1.cacheReadTokens, 200_000);
    assert.equal(rec1.cacheCreationTokens, 50_000);
    assert.equal(rec1.partial, false);

    // 3. SendMessage 续跑同一 agent_id 触发第 2 次 subagent-stop：写入累积 usage，--status 仅计末条不重复计费
    const t2 = path.join(root, "t2.jsonl");
    fs.writeFileSync(
      t2,
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_final",
          role: "assistant",
          model: "claude-opus-5-5-20260201",
          usage: { input_tokens: 250_000, output_tokens: 50_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
      "utf8"
    );
    assert.equal(
      runHookIsolated(
        stopArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: sid,
          agent_type: PROBE_AGENT_NAME,
          agent_id: "probe-1",
          agent_transcript_path: t2,
        })
      ).status,
      0
    );
    const statusAfterResume = runHookIsolated(
      ["--status", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      { CLAUDE_CODE_SESSION_ID: sid }
    );
    assert.equal(statusAfterResume.status, 0);
    // 250k*4/1e6 + 50k*20/1e6 = 1.0 + 1.0 = $2.0000（未叠加第一次的 150k/20k）
    assert.match(statusAfterResume.stdout, /input=250000，output=50000/);
    assert.match(statusAfterResume.stdout, /\$2\.0000/);

    // 4. 半行损坏 JSON 容错：保留有效行 token 且标记 partial: true
    const tHalf = path.join(root, "t_half.jsonl");
    fs.writeFileSync(
      tHalf,
      `${JSON.stringify({
        type: "assistant",
        message: { id: "m_ok", model: "claude-sonnet-5-5-20260301", usage: { input_tokens: 1000, output_tokens: 200 } },
      })}\n{"type":"assistant","message":{"id":"m_trunc`,
      "utf8"
    );
    const sidHalf = "sess_stop_half";
    const stopHalf = runHookIsolated(
      stopArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sidHalf,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "probe-half",
        agent_transcript_path: tHalf,
      })
    );
    assert.equal(stopHalf.status, 0);
    const halfRec = JSON.parse(fs.readFileSync(path.join(stateDir, "ledger", `${sidHalf}.jsonl`), "utf8").trim());
    assert.equal(halfRec.model, "claude-sonnet-5-5-20260301");
    assert.equal(halfRec.inputTokens, 1000);
    assert.equal(halfRec.outputTokens, 200);
    assert.equal(halfRec.partial, true);

    // 5. subagent-stop 缺少 session_id 时写 stderr 且绝不输出 PreToolUse deny JSON
    const stopBadSid = runHookIsolated(
      stopArgs,
      JSON.stringify({
        cwd: projectDir,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "probe-x",
        agent_transcript_path: t1,
      })
    );
    assert.equal(stopBadSid.status, 0);
    assert.equal(stopBadSid.stdout.trim(), "");
    assert.match(stopBadSid.stderr, /Hook 执行异常/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 --activate --selfcheck 与 pruneLedger：方式 A 全项检查、UTF-8 BOM、损坏 settings、fallback 不污染旧账本与 7 天清理", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-selfcheck-");
  const scriptWithSpace = path.join(root, "dir with space", "advisor-hook.mjs");
  fs.mkdirSync(path.dirname(scriptWithSpace), { recursive: true });
  fs.writeFileSync(scriptWithSpace, "// mock hook script\n", "utf8");

  const globalAgent = path.join(homeDir, ".claude", "agents", `${PROBE_AGENT_NAME}.md`);
  const projectAgent = path.join(projectDir, ".claude", "agents", `${PROBE_AGENT_NAME}.md`);
  const globalSettings = path.join(homeDir, ".claude", "settings.json");
  const localSettings = path.join(projectDir, ".claude", "settings.local.json");
  const runSelfcheck = (env = {}) => {
    const res = runHookIsolated(
      ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      env
    );
    assert.equal(res.status, 0, `selfcheck 必须始终 exit 0，stderr=${res.stderr}`);
    const lines = res.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 2, `期望 2 行输出，实际：${res.stdout}`);
    assert.match(lines[0], /已激活 Hook 工作区状态/);
    return { res, line1: lines[0], json: JSON.parse(lines[1]) };
  };

  try {
    // 1. 缺代理与缺 settings -> ok: false
    const missAll = runSelfcheck({ CLAUDE_CODE_SESSION_ID: "sc_1" });
    assert.equal(missAll.json.ok, false);
    assert.equal(missAll.json.mode, null);
    assert.equal(missAll.json.sessionFallback, false);
    assert.ok(missAll.json.reasons.length >= 2);

    // 2. 方式 A 通过（含空格路径 + UTF-8 BOM settings.json）
    writeProbeAgentFile(globalAgent, scriptWithSpace);
    writeClaudeSettings(
      globalSettings,
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "Agent|Task",
              hooks: [
                {
                  type: "command",
                  command: `node "${scriptWithSpace.replace(/\\/g, "/")}" --host claude --event pre`,
                },
              ],
            },
          ],
        },
      },
      true
    );
    const okRun = runSelfcheck({ CLAUDE_CODE_SESSION_ID: "sc_ok" });
    assert.deepEqual(okRun.json, { ok: true, mode: "A", reasons: [], sessionFallback: false });
    const scLedger = path.join(stateDir, "ledger", "sc_ok.jsonl");
    assert.equal(JSON.parse(fs.readFileSync(scLedger, "utf8").trim()).t, "activate");

    // 3. 项目级代理优先于全局（空代理文件应判失败）
    fs.mkdirSync(path.dirname(projectAgent), { recursive: true });
    fs.writeFileSync(projectAgent, "", "utf8");
    const emptyProj = runSelfcheck({ CLAUDE_CODE_SESSION_ID: "sc_empty" });
    assert.equal(emptyProj.json.ok, false);
    assert.equal(emptyProj.json.mode, null);

    // 4. 项目级代理含残留 <ADVISOR_HOOK_SCRIPT> 失败
    writeProbeAgentFile(projectAgent, "<ADVISOR_HOOK_SCRIPT>");
    const placeholderRun = runSelfcheck({ CLAUDE_CODE_SESSION_ID: "sc_ph" });
    assert.equal(placeholderRun.json.ok, false);
    assert.ok(placeholderRun.json.reasons.some((r) => r.includes("<ADVISOR_HOOK_SCRIPT>")));

    // 5. 项目级代理引用不存在的脚本失败
    writeProbeAgentFile(projectAgent, path.join(root, "missing", "advisor-hook.mjs"));
    const missingScript = runSelfcheck({ CLAUDE_CODE_SESSION_ID: "sc_ms" });
    assert.equal(missingScript.json.ok, false);
    assert.ok(missingScript.json.reasons.some((r) => r.includes("不存在")));
    fs.rmSync(projectAgent, { force: true });

    // 6. disableAllHooks: true 失败
    writeClaudeSettings(localSettings, { disableAllHooks: true });
    const disabledRun = runSelfcheck({ CLAUDE_CODE_SESSION_ID: "sc_dis" });
    assert.equal(disabledRun.json.ok, false);
    assert.ok(disabledRun.json.reasons.some((r) => r.includes("disableAllHooks")));

    // 7. 损坏 settings.json 仍输出合规 JSON 且 exit 0
    fs.writeFileSync(localSettings, "{corrupt", "utf8");
    const corruptSettings = runSelfcheck({ CLAUDE_CODE_SESSION_ID: "sc_badjson" });
    assert.equal(corruptSettings.json.ok, false);
    assert.equal(corruptSettings.json.mode, null);
    assert.match(corruptSettings.res.stderr, /settings/);
    fs.rmSync(localSettings, { force: true });

    // 8. 缺 CLAUDE_CODE_SESSION_ID 时固定只写 fallback.jsonl、不污染已有旧账本，同时 pruneLedger 清理 >7 天旧账本
    const ledgerDir = path.join(stateDir, "ledger");
    const recentOldLedger = path.join(ledgerDir, "existing_recent.jsonl");
    const recentOldContent = `${JSON.stringify({ t: "dispatch", ts: Date.now() - 10_000, sessionId: "existing_recent" })}\n`;
    fs.writeFileSync(recentOldLedger, recentOldContent, "utf8");

    const expiredLedger = path.join(ledgerDir, "expired_old.jsonl");
    fs.writeFileSync(expiredLedger, `${JSON.stringify({ t: "activate", ts: 1 })}\n`, "utf8");
    const expiredSec = (Date.now() - LEDGER_RETENTION_MS - 60_000) / 1000;
    fs.utimesSync(expiredLedger, expiredSec, expiredSec);

    const keepNote = path.join(ledgerDir, "keep.txt");
    fs.writeFileSync(keepNote, "non-jsonl", "utf8");
    fs.utimesSync(keepNote, expiredSec, expiredSec);

    const fbRun = runSelfcheck({});
    assert.equal(fbRun.json.ok, true);
    assert.equal(fbRun.json.mode, "A");
    assert.equal(fbRun.json.sessionFallback, true);
    assert.equal(fs.readFileSync(recentOldLedger, "utf8"), recentOldContent, "绝不能污染已有旧账本");
    assert.equal(fs.existsSync(path.join(ledgerDir, "fallback.jsonl")), true);
    assert.equal(fs.existsSync(expiredLedger), false, "超过 7 天的旧 .jsonl 应被清理");
    assert.equal(fs.existsSync(recentOldLedger), true, "7 天内 .jsonl 应保留");
    assert.equal(fs.existsSync(keepNote), true, "非 .jsonl 文件不应被清理");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 --verify-probe 与 --status：有/无会话 ID、跨文件借用、多会话歧义、未知/混合模型下限与损坏账本容错", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-verify-status-");
  const ledgerDir = path.join(stateDir, "ledger");
  fs.mkdirSync(ledgerDir, { recursive: true });
  const verifyArgs = ["--verify-probe", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir];
  const statusArgs = ["--status", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir];
  const writeJsonl = (file, rows) => {
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  };

  try {
    // 1. 有会话 ID 无账本 -> no_ledger + sessionFallback: false；--status 全零且不标回退
    const noLedgerRes = runHookIsolated(verifyArgs, "", { CLAUDE_CODE_SESSION_ID: "missing_sid" });
    assert.equal(noLedgerRes.status, 0);
    assert.deepEqual(JSON.parse(noLedgerRes.stdout), {
      result: "fail",
      reason: "no_ledger",
      reasons: ["未找到账本文件"],
      sessionFallback: false,
    });
    const zeroStatus = runHookIsolated(statusArgs, "", { CLAUDE_CODE_SESSION_ID: "missing_sid" });
    assert.equal(zeroStatus.status, 0);
    assert.match(zeroStatus.stdout, /取证派发：0\/8/);
    assert.doesNotMatch(zeroStatus.stdout, /未取得会话 ID|回退账本/);

    // 2. 有会话 ID：无 activate 判 fail；无 dispatch 判 fail；第 1 次 unknown、第 2 次直接 fail；有 tool -> ok
    const sidNoAct = "s_no_act";
    writeJsonl(path.join(ledgerDir, `${sidNoAct}.jsonl`), [
      { t: "dispatch", ts: 1000, sessionId: sidNoAct },
      { t: "tool", ts: 1010, agentId: "a1", toolName: "Read" },
    ]);
    assert.equal(JSON.parse(runHookIsolated(verifyArgs, "", { CLAUDE_CODE_SESSION_ID: sidNoAct }).stdout).result, "fail");

    const sidNoDisp = "s_no_disp";
    writeJsonl(path.join(ledgerDir, `${sidNoDisp}.jsonl`), [{ t: "activate", ts: 1000, sessionId: sidNoDisp }]);
    assert.equal(JSON.parse(runHookIsolated(verifyArgs, "", { CLAUDE_CODE_SESSION_ID: sidNoDisp }).stdout).result, "fail");

    const sidUnk = "s_unknown";
    writeJsonl(path.join(ledgerDir, `${sidUnk}.jsonl`), [
      { t: "activate", ts: 1000, sessionId: sidUnk },
      { t: "dispatch", ts: 1010, sessionId: sidUnk },
    ]);
    const v1 = JSON.parse(runHookIsolated(verifyArgs, "", { CLAUDE_CODE_SESSION_ID: sidUnk }).stdout);
    assert.equal(v1.result, "unknown");
    assert.equal(v1.sessionFallback, false);
    const v2 = JSON.parse(runHookIsolated(verifyArgs, "", { CLAUDE_CODE_SESSION_ID: sidUnk }).stdout);
    assert.equal(v2.result, "fail");
    assert.equal(v2.sessionFallback, false);

    const sidOk = "s_ok";
    writeJsonl(path.join(ledgerDir, `${sidOk}.jsonl`), [
      { t: "activate", ts: 1000, sessionId: sidOk },
      { t: "dispatch", ts: 1000, sessionId: sidOk },
      { t: "tool", ts: 1000, agentId: "a1", toolName: "Read" },
    ]);
    const vOk = JSON.parse(runHookIsolated(verifyArgs, "", { CLAUDE_CODE_SESSION_ID: sidOk }).stdout);
    assert.equal(vOk.result, "ok");
    assert.equal(vOk.sessionFallback, false);

    // 3. 损坏账本：--verify-probe 返回合规 fail JSON + exit 0；--status 不崩溃 + exit 0
    const sidCorrupt = "s_corrupt";
    fs.writeFileSync(path.join(ledgerDir, `${sidCorrupt}.jsonl`), "{bad-jsonl\n", "utf8");
    const vCorrupt = runHookIsolated(verifyArgs, "", { CLAUDE_CODE_SESSION_ID: sidCorrupt });
    assert.equal(vCorrupt.status, 0);
    assert.equal(JSON.parse(vCorrupt.stdout).result, "fail");
    assert.equal(JSON.parse(vCorrupt.stdout).sessionFallback, false);
    const stCorrupt = runHookIsolated(statusArgs, "", { CLAUDE_CODE_SESSION_ID: sidCorrupt });
    assert.equal(stCorrupt.status, 0);
    assert.match(stCorrupt.stdout, /取证派发：0\/8/);
    assert.match(stCorrupt.stderr, /读取取证状态失败/);

    // 4. --status 整会话 sinceTs=0 累计、已知/未知混合模型下限、partialUsage、agentsWithoutUsage 与全未知模型
    const sidMixed = "s_mixed";
    writeJsonl(path.join(ledgerDir, `${sidMixed}.jsonl`), [
      { t: "dispatch", ts: 500, sessionId: sidMixed }, // activate 之前也应计入 sinceTs=0
      { t: "activate", ts: 1000, sessionId: sidMixed },
      { t: "dispatch", ts: 1100, sessionId: sidMixed },
      { t: "tool", ts: 1110, agentId: "a_known", toolName: "Read" },
      { t: "tool", ts: 1120, agentId: "a_missing_1", toolName: "Grep" },
      { t: "tool", ts: 1130, agentId: "a_missing_2", toolName: "Glob" },
      { t: "read", ts: 1140, agentId: "a_known", bytes: 4096 },
      {
        t: "usage",
        ts: 1200,
        agentId: "a_known",
        model: "claude-sonnet-5-5-20260301",
        inputTokens: 500_000,
        outputTokens: 50_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        partial: true,
      },
      {
        t: "usage",
        ts: 1250,
        agentId: "a_unknown",
        model: "custom-model-x",
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        partial: false,
      },
    ]);
    const stMixed = runHookIsolated(statusArgs, "", { CLAUDE_CODE_SESSION_ID: sidMixed });
    assert.equal(stMixed.status, 0);
    assert.match(stMixed.stdout, /取证派发：2\/8/);
    assert.match(stMixed.stdout, /\$1\.5000/);
    assert.match(stMixed.stdout, /custom-model-x/);
    assert.match(stMixed.stdout, /可能偏少/);
    assert.match(stMixed.stdout, /2 次取证未记录用量，花费为下限/);
    assert.doesNotMatch(stMixed.stdout, /未取得会话 ID/);

    const sidAllUnknown = "s_all_unknown";
    writeJsonl(path.join(ledgerDir, `${sidAllUnknown}.jsonl`), [
      {
        t: "usage",
        ts: 100,
        agentId: "u1",
        model: "mystery-v9",
        inputTokens: 2000,
        outputTokens: 300,
      },
    ]);
    const stUnknown = runHookIsolated(statusArgs, "", { CLAUDE_CODE_SESSION_ID: sidAllUnknown });
    assert.equal(stUnknown.status, 0);
    assert.match(stUnknown.stdout, /未知模型（mystery-v9）/);
    assert.match(stUnknown.stdout, /花费为下限/);

    // 5. 缺 CLAUDE_CODE_SESSION_ID 回退规则（独立 stateDir 隔离 mtime）
    const fbStateDir = path.join(root, "fb-state");
    const fbLedgerDir = path.join(fbStateDir, "ledger");
    fs.mkdirSync(fbLedgerDir, { recursive: true });
    const fbVerifyArgs = ["--verify-probe", "--cwd", projectDir, "--state-dir", fbStateDir, "--home", homeDir];
    const fbStatusArgs = ["--status", "--cwd", projectDir, "--state-dir", fbStateDir, "--home", homeDir];

    // 5a. 无 fallback.jsonl -> no_ledger + sessionFallback: true
    const fbNone = JSON.parse(runHookIsolated(fbVerifyArgs).stdout);
    assert.deepEqual(fbNone, {
      result: "fail",
      reason: "no_ledger",
      reasons: ["未找到账本文件"],
      sessionFallback: true,
    });

    // 5b. 过期 fallback.jsonl（超 FALLBACK_MATCH_TTL_MS）-> no_ledger + sessionFallback: true
    const now = Date.now();
    const fbFile = path.join(fbLedgerDir, "fallback.jsonl");
    writeJsonl(fbFile, [{ t: "activate", ts: now - FALLBACK_MATCH_TTL_MS - 60_000, sessionId: "" }]);
    const fbExpired = JSON.parse(runHookIsolated(fbVerifyArgs).stdout);
    assert.equal(fbExpired.result, "fail");
    assert.equal(fbExpired.reason, "no_ledger");
    assert.equal(fbExpired.sessionFallback, true);

    // 5c. 命中 0 个新账本（仅有早于 fallbackActivateTs 的 old.jsonl）-> 回退读 fallback.jsonl
    const activateTs = now - 5000;
    writeJsonl(fbFile, [{ t: "activate", ts: activateTs, sessionId: "" }]);
    const oldSidFile = path.join(fbLedgerDir, "old_session.jsonl");
    writeJsonl(oldSidFile, [
      { t: "dispatch", ts: activateTs - 10_000, sessionId: "old_session" },
      { t: "tool", ts: activateTs - 9000, agentId: "old_a", toolName: "Read" },
    ]);
    const oldSec = (activateTs - 10_000) / 1000;
    fs.utimesSync(oldSidFile, oldSec, oldSec);
    const fbZero = JSON.parse(runHookIsolated(fbVerifyArgs).stdout);
    assert.equal(fbZero.result, "fail");
    assert.equal(fbZero.reason, undefined);
    assert.equal(fbZero.sessionFallback, true);

    // 5d. 命中唯一 1 个晚于 fallbackActivateTs 的 <sid>.jsonl -> 借用起点成功；--status 读该账本并提示回退
    const activeSidFile = path.join(fbLedgerDir, "live_session_1.jsonl");
    writeJsonl(activeSidFile, [
      { t: "dispatch", ts: activateTs + 1000, sessionId: "live_session_1" },
      { t: "usage", ts: activateTs + 2000, agentId: "a_live", model: "claude-fable-5-2-20260115", inputTokens: 125_000, outputTokens: 0 },
    ]);
    const liveSec = (activateTs + 2000) / 1000;
    fs.utimesSync(activeSidFile, liveSec, liveSec);
    const fbOne = JSON.parse(runHookIsolated(fbVerifyArgs).stdout);
    assert.equal(fbOne.result, "ok");
    assert.equal(fbOne.sessionFallback, true);

    const fbOneStatus = runHookIsolated(fbStatusArgs);
    assert.equal(fbOneStatus.status, 0);
    assert.match(fbOneStatus.stdout, /取证派发：1\/8/);
    assert.match(fbOneStatus.stdout, /\$1\.0000/);
    assert.match(fbOneStatus.stdout, /未取得会话 ID，结果按回退账本估计/);

    // 5e. 命中 >1 个并行新账本 -> ambiguous_fallback_ledger + sessionFallback: true；--status 标注多会话歧义
    const secondSidFile = path.join(fbLedgerDir, "live_session_2.jsonl");
    writeJsonl(secondSidFile, [{ t: "dispatch", ts: activateTs + 3000, sessionId: "live_session_2" }]);
    const liveSec2 = (activateTs + 3000) / 1000;
    fs.utimesSync(secondSidFile, liveSec2, liveSec2);
    const fbAmbig = JSON.parse(runHookIsolated(fbVerifyArgs).stdout);
    assert.deepEqual(fbAmbig, {
      result: "fail",
      reason: "ambiguous_fallback_ledger",
      reasons: ["检测到多个并行会话账本且未提供 CLAUDE_CODE_SESSION_ID，无法安全核验"],
      sessionFallback: true,
    });

    const fbAmbigStatus = runHookIsolated(fbStatusArgs);
    assert.equal(fbAmbigStatus.status, 0);
    assert.match(fbAmbigStatus.stdout, /检测到多个并行会话账本且未取得会话 ID，统计结果存在多会话歧义/);
    assert.match(fbAmbigStatus.stdout, /未取得会话 ID，结果按回退账本估计/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------- T4 适配器模板契约单测 ----------

function readAdapterMarkdown(relPath) {
  const fullPath = path.join(REPO_ROOT, relPath);
  const buf = fs.readFileSync(fullPath);
  // 无 UTF-8 BOM（EF BB BF）
  assert.equal(
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
    false,
    `${relPath} 不应包含 UTF-8 BOM`
  );
  const raw = buf.toString("utf8");
  const hasCrlf = raw.includes("\r\n");
  const hasLoneLf = /(^|[^\r])\n/.test(raw);
  assert.equal(hasCrlf && hasLoneLf, false, `${relPath} 不能混用 CRLF 与孤立 LF`);
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(fmMatch, `${relPath} 缺少合法 YAML frontmatter`);
  return { raw, frontmatter: fmMatch[1], body: fmMatch[2] };
}

function extractDisallowedTools(frontmatter) {
  const blockMatch = frontmatter.match(/^disallowedTools:\r?\n((?:  - [^\r\n]+(?:\r?\n)?)+)/m);
  assert.ok(blockMatch, "frontmatter 缺少 disallowedTools 列表");
  return blockMatch[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim());
}

test("T4 适配器模板契约：ask-advisor-probe.md 符合 C2/K1/K5/R2 与方式 A frontmatter hooks", () => {
  const { frontmatter, body } = readAdapterMarkdown(
    "adapters/claude-code/agents-hooked/ask-advisor-probe.md"
  );

  // K1 frontmatter 核心字段（不设 omitClaudeMd）
  assert.match(frontmatter, /^name:\s*ask-advisor-probe$/m);
  assert.match(frontmatter, /^model:\s*inherit$/m);
  assert.match(frontmatter, /^effort:\s*high$/m);
  assert.match(frontmatter, /^maxTurns:\s*12$/m);
  assert.match(frontmatter, /^tools:\s*Read,\s*Grep,\s*Glob$/m);
  assert.equal(/^omitClaudeMd\s*:/m.test(frontmatter), false, "不得设置 omitClaudeMd");

  // C2 全量 disallowedTools 且绝不含 advisor
  const disallowed = extractDisallowedTools(frontmatter);
  const expectedC2 = [
    "Bash",
    "BashOutput",
    "PowerShell",
    "KillShell",
    "Edit",
    "Write",
    "MultiEdit",
    "NotebookEdit",
    "Agent",
    "Task",
    "Skill",
    "TodoWrite",
    "SlashCommand",
    "WebFetch",
    "WebSearch",
    "mcp__*",
  ];
  for (const tool of expectedC2) {
    assert.ok(disallowed.includes(tool), `disallowedTools 缺少 C2 必需项：${tool}`);
  }
  assert.equal(
    disallowed.some((tool) => tool.toLowerCase() === "advisor"),
    false,
    "disallowedTools 绝不能包含内置 advisor"
  );

  // 方式 A 三项 frontmatter hooks（YAML 单引号字符串 + <ADVISOR_HOOK_SCRIPT>）
  assert.match(frontmatter, /^hooks:\r?\n/m);
  assert.match(
    frontmatter,
    /PreToolUse:\r?\n\s+- matcher: "Read\|Grep\|Glob"\r?\n\s+hooks:\r?\n\s+- type: command\r?\n\s+command: 'node "<ADVISOR_HOOK_SCRIPT>" --host claude --event pre'\r?\n\s+timeout: 10/
  );
  assert.match(
    frontmatter,
    /PostToolUse:\r?\n\s+- matcher: "Read\|Grep\|Glob"\r?\n\s+hooks:\r?\n\s+- type: command\r?\n\s+command: 'node "<ADVISOR_HOOK_SCRIPT>" --host claude --event post-read'\r?\n\s+timeout: 10/
  );
  assert.match(
    frontmatter,
    /Stop:\r?\n\s+- hooks:\r?\n\s+- type: command\r?\n\s+command: 'node "<ADVISOR_HOOK_SCRIPT>" --host claude --event subagent-stop'\r?\n\s+timeout: 10/
  );

  // C2：正文绝不写禁止内置 advisor 工具的措辞
  assert.doesNotMatch(
    body,
    /(?:built-in|native|内置)[^\r\n]*(?<!ask-)\badvisor\b(?!-probe)|advisor_20260301|\/advisor|(?:forbid|prohibit|do not|never|禁止)[^\r\n]*(?<!ask-)\badvisor\b(?!-probe)/i
  );

  // 2A 取证策略逐条对齐
  assert.match(body, /\[Current Code\]/);
  assert.match(body, /\[Proposed Design - Uncommitted\]/);
  assert.match(
    body,
    /(?:(?:never|do not|must not|forbidden|forbid|prohibit)[^\r\n]*(?:`?Grep`?[^\r\n]*`?Glob`?|`?Glob`?[^\r\n]*`?Grep`?)|(?:`?Grep`?[^\r\n]*`?Glob`?|`?Glob`?[^\r\n]*`?Grep`?)[^\r\n]*(?:forbidden|prohibited|disallowed))/i
  );
  assert.match(body, /Glob/);
  assert.match(
    body,
    /(?:single|combined|merged|consolidated)[^\r\n]*(?:regex|regular expression)|(?:regex|regular expression)[^\r\n]*(?:combin|merg|alt)|symA\|symB/i
  );
  assert.match(body, /\[Readable Roots\]/);
  assert.match(body, /Grep\.path/);
  assert.match(
    body,
    /(?:parallel[^\r\n]*`?Grep`?|`?Grep`?[^\r\n]*parallel)[^\r\n]*(?:root|director|path)|(?:per|each)[^\r\n]*(?:root|director)[^\r\n]*`?Grep`?/i
  );
  assert.match(
    body,
    /(?:parallel[^\r\n]*`?Read`?|`?Read`?[^\r\n]*parallel)[^\r\n]*(?:≤|<=|at most|up to|max(?:imum)?|cap[^\r\n]*)\s*4|(?:≤|<=|at most|up to|max(?:imum)?)\s*4[^\r\n]*parallel[^\r\n]*`?Read`?/i
  );
  assert.match(
    body,
    /(?:remaining|left)[^\r\n]*(?:tool[- ]?call|call)[^\r\n]*(?:byte|budget)|(?:not|never)[^\r\n]*exceed[^\r\n]*(?:remaining|tool[- ]?call|byte)/i
  );

  // R2：终止性拒绝与首次 PROBE_READ_NEEDS_LIMIT 重试区分 + SubagentHandback 交回
  assert.match(body, /SubagentHandback/);
  assert.match(
    body,
    /(?:do not|never|must not)[^\r\n]*(?:end|finish|stop|terminate|return)[^\r\n]*(?:plain|ordinary|regular|raw)\s*text/i
  );
  assert.match(body, /(?:terminal|terminating|fatal|hard)\s+denial/i);
  assert.match(body, /PROBE_READ_NEEDS_LIMIT/);
  assert.match(body, /offset.*limit/i);
  assert.match(
    body,
    /retry[^\r\n]*(?:at most\s*1|once|1\s*time|up to\s*1|max(?:imum)?\s*(?:of\s*)?1)|(?:at most\s*1|one|1)\s*retry/i
  );

  // K5 四节解耦输出
  assert.match(body, /2048\s*token/i);
  assert.match(body, /\*\*Conclusion\*\*/);
  assert.match(body, /\*\*Assertion Verification\*\*/);
  assert.match(
    body,
    /Assertion ID\s*\|\s*Verdict:\s*True\/False\/Unverified\s*\|\s*Evidence:\s*file:line/
  );
  assert.match(body, /\*\*Findings\*\*/);
  assert.match(
    body,
    /(?:independent|separate|dedicated)[^\r\n]*(?:≤|<=|up to|at most|max)\s*8|(?:≤|<=|up to|at most)\s*8[^\r\n]*(?:independent|separate|quota|slot|finding)/i
  );
  assert.match(
    body,
    /Severity\s*\|\s*Issue\s*\|\s*Verdict:\s*True\/False\/Unverified\s*\|\s*Evidence:\s*file:line/
  );
  assert.match(body, /\*\*Unverified Items\*\*/);
});

test("T4 适配器模板契约：Claude 零工具模板符合 K5 格式并保留原有权限锁", () => {
  const { raw, frontmatter, body } = readAdapterMarkdown("adapters/claude-code/agents/ask-advisor.md");

  assert.doesNotMatch(raw, /4\s*段最小上下文胶囊|4-section minimal context capsule/i, "不应残留旧胶囊措辞");
  assert.match(body, /zero-tool[^\r\n]*capsule/i, "缺少零工具胶囊引用");
  assert.match(body, /SKILL\.md §4/, "缺少 SKILL.md §4 引用");

  assert.match(body, /2048\s*token/i, "缺少 2048 token 目标");
  assert.match(body, /\*\*Conclusion\*\*/, "缺少 Conclusion 节");
  assert.match(body, /\*\*Findings\*\*/, "缺少 Findings 节");
  assert.match(body, /(?:≤|<=|at most|up to)\s*8/i, "缺少 ≤8 条发现约束");
  assert.match(
    body,
    /Severity\s*\|\s*Assertion or Issue\s*\|\s*Verdict:\s*True\/False\/Unverified\s*\|\s*Evidence:\s*file:line/,
    "缺少 K5 发现列格式"
  );
  assert.match(
    body,
    /(?:evidence|cite|quote|reference)[^\r\n]*(?:only|exclusively)[^\r\n]*capsule|(?:only|exclusively)[^\r\n]*(?:cite|quote|reference|from)[^\r\n]*capsule/i,
    "缺少证据仅引胶囊原文约束"
  );
  assert.match(body, /\bUnverified\b/, "缺少缺失事实判 Unverified 约束");
  assert.match(body, /\*\*Unverified Items\*\*/, "缺少 Unverified Items 节");

  assert.match(frontmatter, /^tools:\s*Read$/m);
  assert.match(frontmatter, /^maxTurns:\s*1$/m);
  const disallowed = extractDisallowedTools(frontmatter);
  assert.ok(disallowed.includes("Read"), "Claude 零工具模板必须在 disallowedTools 中禁用 Read");
  assert.equal(
    disallowed.some((tool) => tool.toLowerCase() === "advisor"),
    false,
    "Claude 零工具模板 disallowedTools 不得包含 advisor"
  );
});

test("T2 normalizeLanes 与 resolveProbeQuotaState：8 轮等价池、切路平滑换算、burst TTL/覆盖、clear 保花费与批内判定", () => {
  assert.equal(MAX_ADVISOR_LANES, 3);
  assert.equal(PROBE_QUOTA_UNITS_PER_SESSION, 48);
  assert.deepEqual(LANE_QUOTA_UNIT_COST, { 1: 6, 2: 3, 3: 2 });
  assert.equal(BURST_TTL_MS, 300_000);
  assert.equal(CONCURRENT_BATCH_WINDOW_MS, 60_000);

  assert.equal(normalizeLanes(1), 1);
  assert.equal(normalizeLanes(2), 2);
  assert.equal(normalizeLanes(3), 3);
  for (const bad of [0, 4, -1, 1.5, "2", null, undefined, NaN]) {
    assert.equal(normalizeLanes(bad), null);
  }

  const t0 = 1_700_000_000_000;
  // 1. 1/2/3 路对应 8/16/24 上限
  for (const [lanes, cap] of [
    [1, 8],
    [2, 16],
    [3, 24],
  ]) {
    const q = resolveProbeQuotaState(
      [
        { t: "activate", ts: t0, sessionId: "s1" },
        { t: "lanes", lanes, ts: t0 + 1, sessionId: "s1" },
      ],
      { sessionId: "s1", nowMs: t0 + 10 }
    );
    assert.equal(q.defaultLanes, lanes);
    assert.equal(q.effectiveLanes, lanes);
    assert.equal(q.capEquivalent, cap);
    assert.equal(q.usedEquivalent, "0");
    assert.equal(q.usedRounds, "0");
    assert.equal(q.maxRounds, 8);
    assert.equal(q.hasFullRoundRemaining, true);
  }

  // 2. 2 路跑 10 次（30 单位 = 5 轮）后切回 1 路：剩 18 单位（= 3 次单路），不立即判满
  const twoLaneDispatches = Array.from({ length: 10 }, (_, idx) => ({
    t: "dispatch",
    ts: t0 + 100 + idx * 1000,
    sessionId: "s1",
    lanes: 2,
    units: 3,
  }));
  const switchedTo1 = resolveProbeQuotaState(
    [
      { t: "activate", ts: t0, sessionId: "s1" },
      { t: "lanes", lanes: 2, ts: t0 + 10, sessionId: "s1" },
      ...twoLaneDispatches,
      { t: "lanes", lanes: 1, ts: t0 + 20_000, sessionId: "s1" },
    ],
    { sessionId: "s1", nowMs: t0 + 20_500 }
  );
  assert.equal(switchedTo1.effectiveLanes, 1);
  assert.equal(switchedTo1.usedUnits, 30);
  assert.equal(switchedTo1.remainingUnits, 18);
  assert.equal(switchedTo1.usedEquivalent, "5");
  assert.equal(switchedTo1.capEquivalent, 8);
  assert.equal(switchedTo1.usedRounds, "5");
  assert.equal(switchedTo1.hasFullRoundRemaining, true);

  // 3. 新 activate 不继承旧 lanes，复位为 1 路
  const reActivated = resolveProbeQuotaState(
    [
      { t: "activate", ts: t0, sessionId: "s1" },
      { t: "lanes", lanes: 3, ts: t0 + 10, sessionId: "s1" },
      { t: "activate", ts: t0 + 5000, sessionId: "s1" },
    ],
    { sessionId: "s1", nowMs: t0 + 5100 }
  );
  assert.equal(reActivated.defaultLanes, 1);
  assert.equal(reActivated.effectiveLanes, 1);

  // 4. burst 1/2/3：有效期内覆盖 defaultLanes（含 2 路默认下 burst 1 覆盖单路、双路跨越原 60s 在 300s 内仍覆盖第 2 路），耗尽或超 300s 回退 defaultLanes
  const burstRecords = [
    { t: "activate", ts: t0, sessionId: "s1" },
    { t: "lanes", lanes: 2, ts: t0 + 10, sessionId: "s1" },
    { t: "burst", lanes: 1, remaining: 1, ts: t0 + 1000, sessionId: "s1" },
  ];
  assert.equal(
    resolveProbeQuotaState(burstRecords, { sessionId: "s1", nowMs: t0 + 5000 }).effectiveLanes,
    1
  );
  assert.equal(
    resolveProbeQuotaState(burstRecords, { sessionId: "s1", nowMs: t0 + 1000 + BURST_TTL_MS + 1 })
      .effectiveLanes,
    2
  );
  assert.equal(
    resolveProbeQuotaState(
      [...burstRecords, { t: "dispatch", ts: t0 + 2000, sessionId: "s1", lanes: 1, units: 6 }],
      { sessionId: "s1", nowMs: t0 + 3000 }
    ).effectiveLanes,
    2
  );
  // 2 路 burst：第 1 路在 +51s 落地、第 2 路在 +75s 落地（超过旧 60s 但在 300s 内），仍应按 2 路计费（units=3）
  const slowTwoLaneBurst = [
    { t: "activate", ts: t0, sessionId: "s1" },
    { t: "burst", lanes: 2, remaining: 2, ts: t0 + 1000, sessionId: "s1" },
    { t: "dispatch", ts: t0 + 52_000, sessionId: "s1", lanes: 2, units: 3 },
  ];
  const slowSecondLaneState = resolveProbeQuotaState(slowTwoLaneBurst, {
    sessionId: "s1",
    nowMs: t0 + 76_000,
  });
  assert.equal(slowSecondLaneState.effectiveLanes, 2);
  assert.equal(slowSecondLaneState.unitCost, 3);
  assert.equal(slowSecondLaneState.inActiveMultiBatch, true);
  // 超过 CONCURRENT_BATCH_WINDOW_MS（60s）后不再判定为同批进行中
  assert.equal(
    resolveProbeQuotaState(slowTwoLaneBurst, {
      sessionId: "s1",
      nowMs: t0 + 52_000 + CONCURRENT_BATCH_WINDOW_MS + 1,
    }).inActiveMultiBatch,
    false
  );
  // 超过 BURST_TTL_MS（300s）后回退 defaultLanes=1
  assert.equal(
    resolveProbeQuotaState(slowTwoLaneBurst, {
      sessionId: "s1",
      nowMs: t0 + 1000 + BURST_TTL_MS + 1,
    }).effectiveLanes,
    1
  );

  // 5. clear 重置 8 轮配额、保留 defaultLanes、且 summarizeLedger(sinceTs:0) 保留整会话花费
  const clearedRecords = [
    { t: "activate", ts: t0, sessionId: "s1" },
    { t: "lanes", lanes: 2, ts: t0 + 10, sessionId: "s1" },
    ...twoLaneDispatches,
    {
      t: "usage",
      ts: t0 + 15_000,
      agentId: "a1",
      model: "claude-sonnet-5-5-20260301",
      inputTokens: 500_000,
      outputTokens: 50_000,
    },
    { t: "clear", ts: t0 + 20_000, sessionId: "s1" },
  ];
  const afterClear = resolveProbeQuotaState(clearedRecords, { sessionId: "s1", nowMs: t0 + 21_000 });
  assert.equal(afterClear.defaultLanes, 2);
  assert.equal(afterClear.usedUnits, 0);
  assert.equal(afterClear.remainingUnits, 48);
  assert.equal(countSessionDispatches(clearedRecords, "s1"), 0);
  const fullSummary = summarizeLedger(clearedRecords, { sessionId: "s1", sinceTs: 0 });
  assert.equal(estimateLedgerCostUsd(fullSummary).estimatedUsd, 1.5);

  // 6. inActiveMultiBatch：跨批残留（旧 2 路孤儿 3u + 新完整 3 路批）不误判为仍在批中
  const orphanPlusFull3 = resolveProbeQuotaState(
    [
      { t: "activate", ts: t0, sessionId: "s1" },
      { t: "lanes", lanes: 2, ts: t0 + 10, sessionId: "s1" },
      { t: "dispatch", ts: t0 + 20, sessionId: "s1", lanes: 2, units: 3 },
      { t: "lanes", lanes: 3, ts: t0 + 100_000, sessionId: "s1" },
      { t: "dispatch", ts: t0 + 100_010, sessionId: "s1", lanes: 3, units: 2 },
      { t: "dispatch", ts: t0 + 100_020, sessionId: "s1", lanes: 3, units: 2 },
      { t: "dispatch", ts: t0 + 100_030, sessionId: "s1", lanes: 3, units: 2 },
    ],
    { sessionId: "s1", nowMs: t0 + 100_100 }
  );
  assert.equal(orphanPlusFull3.inActiveMultiBatch, false);
});

test("T2 evaluateProbeDispatch：单位池上限、45/48 拒 2 路首路防半残、同批 60s 内第 2 路放行与 --clear 提示", () => {
  // 42/48 放 1 路（42+6=48），43/48 拒 1 路
  assert.equal(
    evaluateProbeDispatch({ usedUnits: 42, unitCost: 6, effectiveLanes: 1 }).allow,
    true
  );
  const denySingle = evaluateProbeDispatch({ usedUnits: 43, unitCost: 6, effectiveLanes: 1 });
  assert.equal(denySingle.allow, false);
  assert.equal(denySingle.code, "PROBE_DISPATCH_LIMIT");
  assert.match(denySingle.reason, /\/ask-advisor --clear/);
  assert.doesNotMatch(denySingle.reason, /[\u4e00-\u9fff]/);

  // 45/48（剩余 3 < 6）拒新 2 路首路（inActiveMultiBatch=false）防半残对比
  const denyHalfStart = evaluateProbeDispatch({
    usedUnits: 45,
    unitCost: 3,
    effectiveLanes: 2,
    inActiveMultiBatch: false,
  });
  assert.equal(denyHalfStart.allow, false);
  assert.equal(denyHalfStart.code, "PROBE_DISPATCH_LIMIT");
  assert.match(denyHalfStart.reason, /\/ask-advisor --clear/);
  assert.doesNotMatch(denyHalfStart.reason, /[\u4e00-\u9fff]/);

  // 45/48 同批 60s 内第 2 路（inActiveMultiBatch=true）放行补齐 48/48
  const allowBatchSecond = evaluateProbeDispatch({
    usedUnits: 45,
    unitCost: 3,
    effectiveLanes: 2,
    inActiveMultiBatch: true,
  });
  assert.equal(allowBatchSecond.allow, true);

  // 兼容旧 { sessionDispatches } 路径并附 /ask-advisor --clear 提示
  const legacyDeny = evaluateProbeDispatch({ sessionDispatches: MAX_PROBE_DISPATCHES_PER_SESSION });
  assert.equal(legacyDeny.allow, false);
  assert.equal(legacyDeny.code, "PROBE_DISPATCH_LIMIT");
  assert.match(legacyDeny.reason, /\/ask-advisor --clear/);
  assert.doesNotMatch(legacyDeny.reason, /[\u4e00-\u9fff]/);

  // 非法输入 fail-closed
  const invalidUnitState = evaluateProbeDispatch({ usedUnits: -1, unitCost: 3, effectiveLanes: 2 });
  assert.equal(invalidUnitState.code, "PROBE_STATE_INVALID");
  assert.doesNotMatch(invalidUnitState.reason, /[\u4e00-\u9fff]/);
});

test("T2 judgeProbeVerification：多路去重 agentId 基数校验、无 activate 有 clear 仍判 fail、同毫秒 clear 切片", () => {
  // 1. 2 派发仅 1 agentId -> unknown，再带 1 条 verify(unknown) -> fail；2 个不同 agentId -> ok
  const twoDispOneAgent = [
    { t: "activate", ts: 1000, sessionId: "s1" },
    { t: "dispatch", ts: 1010, sessionId: "s1" },
    { t: "dispatch", ts: 1011, sessionId: "s1" },
    { t: "tool", ts: 1020, agentId: "a1", toolName: "Read" },
    { t: "usage", ts: 1030, agentId: "a1", inputTokens: 100 },
  ];
  assert.equal(judgeProbeVerification(twoDispOneAgent, { sessionId: "s1" }).result, "unknown");
  assert.equal(
    judgeProbeVerification(
      [...twoDispOneAgent, { t: "verify", ts: 1040, result: "unknown" }],
      { sessionId: "s1" }
    ).result,
    "fail"
  );
  assert.equal(
    judgeProbeVerification(
      [...twoDispOneAgent, { t: "usage", ts: 1035, agentId: "a2", inputTokens: 120 }],
      { sessionId: "s1" }
    ).result,
    "ok"
  );

  // 2. 无 activate 仅有 clear + dispatch + tool 仍判 fail
  const noActWithClear = [
    { t: "clear", ts: 1000, sessionId: "s1" },
    { t: "dispatch", ts: 1010, sessionId: "s1" },
    { t: "tool", ts: 1020, agentId: "a1", toolName: "Read" },
  ];
  assert.equal(judgeProbeVerification(noActWithClear, { sessionId: "s1" }).result, "fail");

  // 3. 同毫秒 clear 切片：clear 前同 ts dispatch 被剔除，clear 后同 ts dispatch 被保留
  const sameMsAfterClear = [
    { t: "activate", ts: 1000, sessionId: "s1" },
    { t: "dispatch", ts: 2000, sessionId: "s1" },
    { t: "tool", ts: 2000, agentId: "a_old", toolName: "Read" },
    { t: "clear", ts: 2000, sessionId: "s1" },
    { t: "dispatch", ts: 2000, sessionId: "s1" },
    { t: "tool", ts: 2000, agentId: "a_new", toolName: "Read" },
  ];
  assert.equal(judgeProbeVerification(sameMsAfterClear, { sessionId: "s1" }).result, "ok");

  const sameMsClearOnlyBefore = [
    { t: "activate", ts: 1000, sessionId: "s1" },
    { t: "dispatch", ts: 2000, sessionId: "s1" },
    { t: "tool", ts: 2000, agentId: "a_old", toolName: "Read" },
    { t: "clear", ts: 2000, sessionId: "s1" },
  ];
  assert.equal(judgeProbeVerification(sameMsClearOnlyBefore, { sessionId: "s1" }).result, "fail");

  // borrowedActivateTs + clear 路径
  const borrowedWithClear = [
    { t: "dispatch", ts: 1500, sessionId: "s2" },
    { t: "clear", ts: 1600 },
    { t: "dispatch", ts: 1600, sessionId: "s2" },
    { t: "usage", ts: 1610, agentId: "a_b", inputTokens: 50 },
  ];
  assert.equal(
    judgeProbeVerification(borrowedWithClear, { borrowedActivateTs: 1000 }).result,
    "ok"
  );

  // 4. 孤立派发（如 PreToolUse 放行后被宿主权限/分类器拦截未启动）增量核验恢复与防旧 agentId 冒充
  const orphanBase = [
    { t: "activate", ts: 1000, sessionId: "s1" },
    { t: "dispatch", ts: 1010, sessionId: "s1" }, // 启动前被拦，永无 tool/usage
    { t: "dispatch", ts: 1020, sessionId: "s1" }, // 重试成功
    { t: "usage", ts: 1030, agentId: "a1", inputTokens: 100 },
  ];
  assert.equal(judgeProbeVerification(orphanBase, { sessionId: "s1" }).result, "unknown");
  const orphanAfterFirstVerify = [
    ...orphanBase,
    { t: "verify", ts: 1040, result: "unknown" },
  ];
  // 4a. 下一轮 1 路新派发产出全新 agentId -> 增量核验恢复 ok（不再永久卡 2/3 -> fail）
  assert.equal(
    judgeProbeVerification(
      [
        ...orphanAfterFirstVerify,
        { t: "dispatch", ts: 2000, sessionId: "s1" },
        { t: "tool", ts: 2010, agentId: "a2", toolName: "Read" },
        { t: "usage", ts: 2020, agentId: "a2", inputTokens: 120 },
      ],
      { sessionId: "s1" }
    ).result,
    "ok"
  );
  // 4b. 下一轮复用旧 agentId（如 SendMessage 续跑）不能冒充新派发 -> 仍判 fail
  assert.equal(
    judgeProbeVerification(
      [
        ...orphanAfterFirstVerify,
        { t: "dispatch", ts: 2000, sessionId: "s1" },
        { t: "usage", ts: 2020, agentId: "a1", inputTokens: 120 },
      ],
      { sessionId: "s1" }
    ).result,
    "fail"
  );
  // 4c. 下一轮 2 路新派发仅 1 路核验仍判 fail；2 路全核验才恢复 ok
  const orphanNextTwoOneVerified = [
    ...orphanAfterFirstVerify,
    { t: "dispatch", ts: 2000, sessionId: "s1" },
    { t: "dispatch", ts: 2001, sessionId: "s1" },
    { t: "usage", ts: 2020, agentId: "a2", inputTokens: 120 },
  ];
  assert.equal(judgeProbeVerification(orphanNextTwoOneVerified, { sessionId: "s1" }).result, "fail");
  assert.equal(
    judgeProbeVerification(
      [...orphanNextTwoOneVerified, { t: "usage", ts: 2025, agentId: "a3", inputTokens: 130 }],
      { sessionId: "s1" }
    ).result,
    "ok"
  );
  // 4d. Hook 真失效（前后两轮均无任何 tool/usage）仍判 fail
  assert.equal(
    judgeProbeVerification(
      [
        { t: "activate", ts: 1000, sessionId: "s1" },
        { t: "dispatch", ts: 1010, sessionId: "s1" },
        { t: "verify", ts: 1020, result: "unknown" },
        { t: "dispatch", ts: 2000, sessionId: "s1" },
      ],
      { sessionId: "s1" }
    ).result,
    "fail"
  );
});

test("T3 集成 ①：O_EXCL 锁争用返回 [PROBE_LEDGER_BUSY] 与 >2s 陈旧锁墓碑自动回收", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-lock-");
  const sessionId = "sess_lock_test";
  const ledgerFile = path.join(stateDir, "ledger", `${sessionId}.jsonl`);
  const lockPath = `${ledgerFile}.lock`;
  const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];
  const dispatchPayload = JSON.stringify({
    cwd: projectDir,
    session_id: sessionId,
    tool_name: "Agent",
    tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 锁测试" },
  });

  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    // 1. 新鲜锁占用 -> 退避超时 fail-closed 返回 [PROBE_LEDGER_BUSY]
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, ts: Date.now(), nonce: "fresh" }), "utf8");
    const busyRes = runHookIsolated(preArgs, dispatchPayload);
    const busyReason = parseClaudeDenyReason(busyRes);
    assert.match(busyReason, /^\[PROBE_LEDGER_BUSY\] /);
    assertEnglishDenyOuterTemplate(
      busyReason,
      "PROBE_LEDGER_BUSY",
      /^\[PROBE_LEDGER_BUSY\] Probe ledger lock is busy; retry later or fall back to the zero-tool ask-advisor\b/
    );
    assert.equal(fs.existsSync(ledgerFile), false);

    // 2. 陈旧锁（mtime > 2s）-> 原子 renameSync 墓碑回收并放行派发，且不残留锁与墓碑
    const staleSec = (Date.now() - 5000) / 1000;
    fs.utimesSync(lockPath, staleSec, staleSec);
    const okRes = runHookIsolated(preArgs, dispatchPayload);
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(okRes.stdout.trim(), "");
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(
      fs.readdirSync(path.dirname(lockPath)).some((n) => n.includes(".dead.")),
      false,
      "不应残留墓碑文件"
    );
    assert.equal(fs.readFileSync(ledgerFile, "utf8").trim().split(/\n/).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 集成 ②：fallback 跨仓过滤（含仅 activate 他仓）、子目录祖先匹配、borrowed 不跨写与 fallback 不自我合并", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-fb-iso-");
  const subDir = path.join(projectDir, "packages", "core");
  const otherRepo = path.join(root, "other-repo");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });
  const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];

  try {
    // 1. 他仓用独立 sessionId 仅执行 --activate --selfcheck（仅含 activate 无 dispatch，带他仓 cwdHash）
    const otherAct = runHookIsolated(
      ["--activate", "--selfcheck", "--cwd", otherRepo, "--state-dir", stateDir, "--home", homeDir],
      "",
      { CLAUDE_CODE_SESSION_ID: "other_repo_sid" }
    );
    assert.equal(otherAct.status, 0);

    // 2. 本仓无 CLAUDE_CODE_SESSION_ID 激活（写 fallback.jsonl 带本仓 cwdHash）
    const curAct = runHookIsolated([
      "--activate",
      "--selfcheck",
      "--cwd",
      projectDir,
      "--state-dir",
      stateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(curAct.status, 0);

    // 3. 在本仓子目录派发取证（PreToolUse 写 cur_sid.jsonl 带本仓 cwdHash），再在子目录无 ID 核验
    const dispRes = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: subDir,
        session_id: "cur_sid",
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 跨仓隔离测试" },
      })
    );
    assert.equal(dispRes.status, 0);
    assert.equal(dispRes.stdout.trim(), "");

    const curLedgerPath = path.join(stateDir, "ledger", "cur_sid.jsonl");
    const beforeVerifyContent = fs.readFileSync(curLedgerPath, "utf8");

    // 应命中唯一本仓账本（不因 other_repo_sid.jsonl 报 ambiguous），且第 1 次无 tool/usage 判 unknown，
    // 且 borrowed 态绝不跨写 cur_sid.jsonl（verify 只写 fallback.jsonl）
    const v1 = JSON.parse(
      runHookIsolated([
        "--verify-probe",
        "--cwd",
        subDir,
        "--state-dir",
        stateDir,
        "--home",
        homeDir,
      ]).stdout
    );
    assert.equal(v1.result, "unknown");
    assert.equal(v1.reason, undefined);
    assert.equal(
      fs.readFileSync(curLedgerPath, "utf8"),
      beforeVerifyContent,
      "borrowed 态严禁跨写他人 <sid>.jsonl"
    );

    // 第 2 次核验：因 fallback.jsonl 已记 1 次 verify(unknown)，合并后应升为 fail
    const v2 = JSON.parse(
      runHookIsolated([
        "--verify-probe",
        "--cwd",
        subDir,
        "--state-dir",
        stateDir,
        "--home",
        homeDir,
      ]).stdout
    );
    assert.equal(v2.result, "fail");

    // 4. 纯 fallback 态（无任何 <sid>.jsonl 候选）绝不自我合并导致单次 unknown 翻倍升 fail
    const fbOnlyState = path.join(root, "fb-only-state");
    const fbOnlyLedgerDir = path.join(fbOnlyState, "ledger");
    fs.mkdirSync(fbOnlyLedgerDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(fbOnlyLedgerDir, "fallback.jsonl"),
      [
        JSON.stringify({ t: "activate", ts: now - 1000, sessionId: "" }),
        JSON.stringify({ t: "dispatch", ts: now - 500, sessionId: "" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const fbV1 = JSON.parse(
      runHookIsolated([
        "--verify-probe",
        "--cwd",
        projectDir,
        "--state-dir",
        fbOnlyState,
        "--home",
        homeDir,
      ]).stdout
    );
    assert.equal(fbV1.result, "unknown", "fallback 态不得自我合并把首轮 unknown 翻倍成 fail");
    const fbV2 = JSON.parse(
      runHookIsolated([
        "--verify-probe",
        "--cwd",
        projectDir,
        "--state-dir",
        fbOnlyState,
        "--home",
        homeDir,
      ]).stdout
    );
    assert.equal(fbV2.result, "fail");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 集成 ③：缺 CLAUDE_CODE_SESSION_ID 时 lanes/burst/clear 写 fallback.jsonl 被 PreToolUse 识别，旧会话不污染新会话", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-fb-ctrl-");
  const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];
  const makeDispatch = (sid, idx) =>
    runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sid,
        tool_use_id: `tu-${sid}-${idx}`,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: `[焦点] 派发 ${idx}` },
      })
    );

  try {
    // 1. 预置一条 2 小时前的旧会话 fallback lanes:2（带真实 cwdHash，模拟同仓历史会话残留）
    const ledgerDir = path.join(stateDir, "ledger");
    fs.mkdirSync(ledgerDir, { recursive: true });
    const oldTs = Date.now() - 2 * 60 * 60 * 1000;
    const realProjectCwdHash = crypto
      .createHash("sha256")
      .update(
        process.platform === "win32"
          ? fs.realpathSync.native(path.resolve(projectDir)).toLowerCase()
          : fs.realpathSync.native(path.resolve(projectDir))
      )
      .digest("hex")
      .slice(0, 16);
    fs.writeFileSync(
      path.join(ledgerDir, "fallback.jsonl"),
      [
        JSON.stringify({ t: "activate", ts: oldTs, sessionId: "", cwdHash: realProjectCwdHash }),
        JSON.stringify({ t: "lanes", lanes: 2, ts: oldTs + 10, sessionId: "", cwdHash: realProjectCwdHash }),
      ].join("\n") + "\n",
      "utf8"
    );

    // 2. 新会话（带 CLAUDE_CODE_SESSION_ID）激活默认 1 路 -> 不应继承旧 fallback 的 lanes:2
    const newSid = "fresh_session_1";
    assert.equal(
      runHookIsolated(
        ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
        "",
        { CLAUDE_CODE_SESSION_ID: newSid }
      ).status,
      0
    );
    const firstFresh = makeDispatch(newSid, 1);
    assert.equal(firstFresh.status, 0);
    assert.equal(firstFresh.stdout.trim(), "");
    const freshRows = fs
      .readFileSync(path.join(ledgerDir, `${newSid}.jsonl`), "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    const firstDispatchRow = freshRows.find((r) => r.t === "dispatch");
    assert.equal(firstDispatchRow.lanes, 1, "旧会话 fallback 的 lanes:2 绝不能污染新激活会话");
    assert.equal(firstDispatchRow.units, 6);

    // 3. 无 CLAUDE_CODE_SESSION_ID 场景：--activate --lanes 2 写入 fallback.jsonl -> PreToolUse 立即识别 2 路（16 次上限）
    const fbStateDir = path.join(root, "fb-ctrl-state");
    fs.mkdirSync(fbStateDir, { recursive: true });
    const fbPreArgs = ["--host", "claude", "--event", "pre", "--state-dir", fbStateDir, "--home", homeDir];
    const act2 = runHookIsolated([
      "--activate",
      "--lanes",
      "2",
      "--cwd",
      projectDir,
      "--state-dir",
      fbStateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(act2.status, 0, act2.stderr);
    assert.match(act2.stdout, /2 路/);

    const fbSid = "no_env_sid";
    for (let i = 1; i <= 16; i += 1) {
      const res = runHookIsolated(
        fbPreArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: fbSid,
          tool_use_id: `fb-${i}`,
          tool_name: "Agent",
          tool_input: { subagent_type: "ask-advisor-probe", prompt: `[焦点] 2 路第 ${i} 次` },
        })
      );
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), "", `2 路第 ${i} 次应放行`);
    }
    const seventeenth = runHookIsolated(
      fbPreArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: fbSid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 2 路第 17 次" },
      })
    );
    assert.match(parseClaudeDenyReason(seventeenth), /^\[PROBE_DISPATCH_LIMIT\] /);

    // 4. 无 CLAUDE_CODE_SESSION_ID 下执行 --clear -> 立即放行新派发；随后 --burst 1 临时切单路（units=6）
    const clr = runHookIsolated([
      "--clear",
      "--cwd",
      projectDir,
      "--state-dir",
      fbStateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(clr.status, 0, clr.stderr);

    const burst1 = runHookIsolated([
      "--burst",
      "1",
      "--cwd",
      projectDir,
      "--state-dir",
      fbStateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(burst1.status, 0, burst1.stderr);
    assert.match(burst1.stdout, /1 路/);

    const afterClearBurst = runHookIsolated(
      fbPreArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: fbSid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] clear+burst1" },
      })
    );
    assert.equal(afterClearBurst.status, 0);
    assert.equal(afterClearBurst.stdout.trim(), "");
    const fbSidRows = fs
      .readFileSync(path.join(fbStateDir, "ledger", `${fbSid}.jsonl`), "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    const lastDisp = fbSidRows[fbSidRows.length - 1];
    assert.equal(lastDisp.lanes, 1);
    assert.equal(lastDisp.units, 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 集成 ④：--clear 在 OFF 态 exit 1；在 ACTIVE 态重置 8 轮额度且 --status 保留整会话花费", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-clear-");
  const sid = "sess_clear_flow";
  const env = { CLAUDE_CODE_SESSION_ID: sid };
  const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];

  try {
    // 1. OFF 态执行 --clear -> exit 1 且 stderr 输出中文拒绝提示
    const offClear = runHookIsolated(
      ["--clear", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      env
    );
    assert.equal(offClear.status, 1);
    assert.match(offClear.stderr, /未处于顾问激活态/);

    // 2. 激活并消耗 8 次单路 + 记 1 条 usage（$1.5000）
    assert.equal(
      runHookIsolated(
        ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
        "",
        env
      ).status,
      0
    );
    for (let i = 0; i < 8; i += 1) {
      const r = runHookIsolated(
        preArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: sid,
          tool_name: "Agent",
          tool_input: { subagent_type: "ask-advisor-probe", prompt: `[焦点] #${i}` },
        })
      );
      assert.equal(r.stdout.trim(), "");
    }
    const ledgerFile = path.join(stateDir, "ledger", `${sid}.jsonl`);
    fs.appendFileSync(
      ledgerFile,
      `${JSON.stringify({
        t: "usage",
        ts: Date.now(),
        agentId: "a_cost",
        model: "claude-sonnet-5-5-20260301",
        inputTokens: 500_000,
        outputTokens: 50_000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      })}\n`,
      "utf8"
    );

    // 第 9 次被拒
    const ninth = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] #9" },
      })
    );
    assert.match(parseClaudeDenyReason(ninth), /^\[PROBE_DISPATCH_LIMIT\] /);

    // 3. ACTIVE 态 --clear -> exit 0；--status 显示取证派发归 0/8 且保留 $1.5000 花费；新派发可放行
    const onClear = runHookIsolated(
      ["--clear", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      env
    );
    assert.equal(onClear.status, 0, onClear.stderr);
    const stAfter = runHookIsolated(
      ["--status", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      env
    );
    assert.equal(stAfter.status, 0);
    assert.match(stAfter.stdout, /取证派发：0\/8（当前 1 路，等效 0\/8 轮）/);
    assert.match(stAfter.stdout, /\$1\.5000/);

    const afterClearDisp = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] after clear" },
      })
    );
    assert.equal(afterClearDisp.stdout.trim(), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T3 集成 ⑤⑥⑦：多窗 session_id 隔离防僵尸回退、readState UTF-8 BOM 与 selfcheck 校 PreToolUse matcher", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-t3-iso-bom-matcher-");
  try {
    // ⑤ 共享文件已激活 + 窗口 A/B 各自激活；窗口 A 执行 --deactivate 后不僵尸回退共享文件且不伤窗口 B
    assert.equal(
      runHookIsolated(["--activate", "--cwd", projectDir, "--state-dir", stateDir]).status,
      0
    );
    assert.equal(
      runHookIsolated(["--activate", "--cwd", projectDir, "--state-dir", stateDir], "", {
        CLAUDE_CODE_SESSION_ID: "win_A",
      }).status,
      0
    );
    assert.equal(
      runHookIsolated(["--activate", "--cwd", projectDir, "--state-dir", stateDir], "", {
        CLAUDE_CODE_SESSION_ID: "win_B",
      }).status,
      0
    );
    assert.equal(
      runHookIsolated(["--deactivate", "--cwd", projectDir, "--state-dir", stateDir], "", {
        CLAUDE_CODE_SESSION_ID: "win_A",
      }).status,
      0
    );

    const postFailArgs = ["--host", "claude", "--event", "post-failure", "--state-dir", stateDir];
    // 窗口 A 连续失败 2 次必须静默（不能回退命中共享 <cwdHash>.json）
    for (let i = 0; i < 2; i += 1) {
      const rA = runHookIsolated(
        postFailArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: "win_A",
          tool_name: "Bash",
          tool_input: { command: "npm test" },
          error: "fail A",
        })
      );
      assert.equal(rA.stdout.trim(), "", "win_A 关闭后不得回退共享状态文件触发提醒");
    }

    // 窗口 B 仍保持独立激活，连续失败 2 次正常触发提醒
    const rB1 = runHookIsolated(
      postFailArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: "win_B",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        error: "fail B",
      })
    );
    assert.equal(rB1.stdout.trim(), "");
    const rB2 = runHookIsolated(
      postFailArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: "win_B",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        error: "fail B",
      })
    );
    assert.match(JSON.parse(rB2.stdout).hookSpecificOutput.additionalContext, /ask-advisor/);

    // ⑥ readState 含 UTF-8 BOM 正常读取并触发连败提醒
    const bomStateDir = path.join(root, "bom-state");
    fs.mkdirSync(bomStateDir, { recursive: true });
    assert.equal(
      runHookIsolated(["--activate", "--cwd", projectDir, "--state-dir", bomStateDir]).status,
      0
    );
    const bomFiles = fs.readdirSync(bomStateDir).filter((f) => f.endsWith(".json"));
    assert.equal(bomFiles.length, 1);
    const bomFile = path.join(bomStateDir, bomFiles[0]);
    fs.writeFileSync(bomFile, `\uFEFF${fs.readFileSync(bomFile, "utf8")}`, "utf8");
    const bomFailPayload = JSON.stringify({
      cwd: projectDir,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      error: "bom err",
    });
    runHookIsolated(["--host", "claude", "--event", "post-failure", "--state-dir", bomStateDir], bomFailPayload);
    const bomFail2 = runHookIsolated(
      ["--host", "claude", "--event", "post-failure", "--state-dir", bomStateDir],
      bomFailPayload
    );
    assert.match(JSON.parse(bomFail2.stdout).hookSpecificOutput.additionalContext, /ask-advisor/);

    // ⑦ selfcheck 拦截仅配 matcher: "Bash" 的无效 PreToolUse Hook
    const mockHook = path.join(root, "mock-scripts", "advisor-hook.mjs");
    fs.mkdirSync(path.dirname(mockHook), { recursive: true });
    fs.writeFileSync(mockHook, "// mock\n", "utf8");
    writeProbeAgentFile(path.join(homeDir, ".claude", "agents", `${PROBE_AGENT_NAME}.md`), mockHook);
    writeClaudeSettings(path.join(homeDir, ".claude", "settings.json"), {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: `node "${mockHook.replace(/\\/g, "/")}" --host claude --event pre`,
              },
            ],
          },
        ],
      },
    });
    const scBadMatcher = runHookIsolated(
      ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      { CLAUDE_CODE_SESSION_ID: "sc_bad_matcher" }
    );
    assert.equal(scBadMatcher.status, 0);
    const scJson = JSON.parse(scBadMatcher.stdout.trim().split(/\r?\n/)[1]);
    assert.equal(scJson.ok, false);
    assert.ok(scJson.reasons.some((r) => r.includes("matcher") && r.includes("Bash")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T5 run-skill-eval 多块提取与逐路断言：剥 [Route] 计长、块数不符报错、单块超长拦截与第 2 路逐块校验", () => {
  const twoBlockOutput = [
    "Running parallel blind review (used=0/5).",
    "<<<ADVISOR_CALL>>>",
    "[Route] model=opus effort=xhigh",
    "[Focus] Concurrent lock safety",
    "[Constraints & Output Format] Top 4 findings",
    "<<<END_ADVISOR_CALL>>>",
    "<<<ADVISOR_CALL>>>",
    "[Route] model=sonnet effort=low",
    "[Focus] Concurrent lock safety",
    "[Constraints & Output Format] Top 4 findings",
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");

  const extracted = extractAllAdvisorCapsules(twoBlockOutput);
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].routeLine, "[Route] model=opus effort=xhigh");
  assert.equal(extracted[0].body, "[Focus] Concurrent lock safety\n[Constraints & Output Format] Top 4 findings");
  assert.equal(extracted[1].routeLine, "[Route] model=sonnet effort=low");

  // 1. 合法 2 路输出通过逐块校验，且字数统计剥离 [Route] 首行
  const evalCase = {
    expectAdvisorCall: true,
    expectedAdvisorCalls: 2,
    mustContain: ["used=0/5"],
    mustNotContain: [],
    perCallMustContain: [
      ["opus", "xhigh", "[Focus]"],
      ["sonnet", "low", "[Focus]"],
    ],
    perCallMustNotContain: [["red-team"], ["red-team"]],
    maxCapsuleChars: extracted[0].body.length,
  };
  const okVerdict = evaluateOutputAgainstCase(twoBlockOutput, evalCase);
  assert.equal(okVerdict.pass, true, okVerdict.errors.join("; "));
  assert.equal(okVerdict.callCount, 2);

  // 2. 块数不符报错
  const wrongCount = evaluateOutputAgainstCase(twoBlockOutput, {
    ...evalCase,
    expectedAdvisorCalls: 3,
  });
  assert.equal(wrongCount.pass, false);
  assert.ok(wrongCount.errors.some((e) => e.includes("触发次数不符")));

  // 3. 第 2 路缺少预期路由关键字必须报错（用于 T5 反向验证）
  const badSecondBlock = evaluateOutputAgainstCase(twoBlockOutput, {
    ...evalCase,
    perCallMustContain: [
      ["opus", "xhigh"],
      ["sonnet", "missing-token"],
    ],
  });
  assert.equal(badSecondBlock.pass, false);
  assert.ok(badSecondBlock.errors.some((e) => e.includes("第 2 路") && e.includes("missing-token")));

  // 4. 单块正文超长拦截
  const overLimit = evaluateOutputAgainstCase(twoBlockOutput, {
    ...evalCase,
    maxCapsuleChars: extracted[0].body.length - 1,
  });
  assert.equal(overLimit.pass, false);
  assert.ok(overLimit.errors.some((e) => e.includes("超字符上限")));

  // 5. schema 矛盾字段校验：expectAdvisorCall=false 与 expectedAdvisorCalls=2 必抛错
  const realCases = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "tests", "evals", "cases.json"), "utf8").replace(/^\uFEFF/, "")
  );
  assert.equal(realCases.cases.length, 39);
  assert.doesNotThrow(() => validateCasesPayload(realCases));
  assert.throws(
    () =>
      validateCasesPayload({
        ...realCases,
        cases: realCases.cases.map((c, idx) =>
          idx === 0 ? { ...c, expectAdvisorCall: false, expectedAdvisorCalls: 2 } : c
        ),
      }),
    /矛盾/
  );
});

test("T5 countErrorSectionLines 与 maxErrorLines 反假绿校验：准确计数、超限拦截、缺段返回 null 并判失败", () => {
  const validCapsule = [
    "[Focus] Why did the build fail?",
    "[Attempts & Errors]",
    "1. Ran npm run build -> TypeError at src/auth.ts:42",
    "",
    "2. Verified tsconfig -> unchanged",
    "3. Retried clean build -> same TypeError",
    "[Raw Evidence]",
    "ERROR in src/auth.ts:42:17",
    "[Constraints & Output Format] Do not read other files.",
  ].join("\n");

  assert.equal(countErrorSectionLines(validCapsule), 3);

  const inlineFirstLineCapsule = [
    "[Focus] Check build failure",
    "[Attempts & Errors] Attempt 1 failed with TypeError",
    "Attempt 2 failed with same error",
    "[Constraints & Output Format] Do not read other files.",
  ].join("\n");
  assert.equal(countErrorSectionLines(inlineFirstLineCapsule), 2);

  // 超过 maxErrorLines（6 > 5）必须判失败
  const sixErrorLinesOutput = [
    "Consulting zero-tool advisor (used=0/5).",
    "<<<ADVISOR_CALL>>>",
    "[Focus] Build error",
    "[Attempts & Errors]",
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "line 5",
    "line 6",
    "[Raw Evidence] TypeError at src/auth.ts:42",
    "[Constraints & Output Format] Do not read other files.",
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");
  const overErrVerdict = evaluateOutputAgainstCase(sixErrorLinesOutput, {
    expectAdvisorCall: true,
    mustContain: ["used=0/5"],
    mustNotContain: [],
    maxErrorLines: 5,
  });
  assert.equal(overErrVerdict.pass, false);
  assert.ok(
    overErrVerdict.errors.some((e) => e.includes("[Attempts & Errors]") && e.includes("6 > 5")),
    overErrVerdict.errors.join("; ")
  );

  // 合法 3 行通过 maxErrorLines: 5
  const okErrOutput = [
    "Consulting zero-tool advisor (used=0/5).",
    "<<<ADVISOR_CALL>>>",
    validCapsule,
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");
  const okErrVerdict = evaluateOutputAgainstCase(okErrOutput, {
    expectAdvisorCall: true,
    mustContain: ["used=0/5"],
    mustNotContain: [],
    maxErrorLines: 5,
  });
  assert.equal(okErrVerdict.pass, true, okErrVerdict.errors.join("; "));

  // 缺失 [Attempts & Errors] 段（或误用旧中文段头）：countErrorSectionLines 必须返回 null（绝不返回 0）且判失败
  const missingSectionCapsule = [
    "[Focus] Build error",
    "[Raw Evidence] TypeError at src/auth.ts:42",
    "[Constraints & Output Format] Do not read other files.",
  ].join("\n");
  assert.equal(countErrorSectionLines(missingSectionCapsule), null);
  assert.equal(countErrorSectionLines("[已试与报错]\nline 1\n[原文证据] x"), null);

  const missingSectionOutput = [
    "Consulting zero-tool advisor (used=0/5).",
    "<<<ADVISOR_CALL>>>",
    missingSectionCapsule,
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");
  const missingSectionVerdict = evaluateOutputAgainstCase(missingSectionOutput, {
    expectAdvisorCall: true,
    mustContain: ["used=0/5"],
    mustNotContain: [],
    maxErrorLines: 5,
  });
  assert.equal(missingSectionVerdict.pass, false);
  assert.ok(
    missingSectionVerdict.errors.some(
      (e) => e.includes("[Attempts & Errors]") && e.includes("maxErrorLines")
    ),
    missingSectionVerdict.errors.join("; ")
  );
});

test("T5 mustMatchRegex 语种与胶囊剥离反假绿校验：正文匹配通过、仅胶囊命中失败、非法正则抛错", () => {
  const zhCase = {
    expectAdvisorCall: true,
    mustContain: ["[Advisor Gate:", "used=1/5"],
    mustNotContain: [],
    mustMatchRegex: ["[\\u4e00-\\u9fff]"],
  };

  // 1. 面向用户正文含中文 + 英文协议标记与胶囊 -> 通过
  const okZhOutput = [
    "[Advisor Gate: Architecture Fork] 正在先咨询顾问确认落盘方案。",
    "[ask-advisor | model=sol | effort=high | used=1/5 | if rules lost MUST read /home/dev/.claude/skills/ask-advisor/SKILL.md first | /ask-advisor off to exit]",
    "<<<ADVISOR_CALL>>>",
    "[Focus] Compare flush strategies.",
    "[Attempts & Errors] None",
    "[Raw Evidence] Option A vs Option B",
    "[Constraints & Output Format] Do not read other files.",
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");
  const okZhVerdict = evaluateOutputAgainstCase(okZhOutput, zhCase);
  assert.equal(okZhVerdict.pass, true, okZhVerdict.errors.join("; "));

  // 2. 面向用户正文全英文、仅闭合胶囊内部引用中文原话 -> 必须判失败（反假绿）
  const capsuleOnlyZhOutput = [
    "[Advisor Gate: Architecture Fork] Consulting advisor before editing.",
    "[ask-advisor | model=sol | effort=high | used=1/5 | if rules lost MUST read /home/dev/.claude/skills/ask-advisor/SKILL.md first | /ask-advisor off to exit]",
    "<<<ADVISOR_CALL>>>",
    "[Focus] 方案 A 还是方案 B？",
    "[Attempts & Errors] None",
    "[Raw Evidence] 中文原文引用",
    "[Constraints & Output Format] Do not read other files.",
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");
  const capsuleOnlyVerdict = evaluateOutputAgainstCase(capsuleOnlyZhOutput, zhCase);
  assert.equal(capsuleOnlyVerdict.pass, false);
  assert.ok(
    capsuleOnlyVerdict.errors.some((e) => e.includes("mustMatchRegex")),
    capsuleOnlyVerdict.errors.join("; ")
  );

  // 3. 仅未闭合尾部 <<<ADVISOR_CALL>>> 块含中文、用户正文全英文 -> 也必须判失败
  const unclosedCapsuleZhOutput = [
    "[Advisor Gate: Architecture Fork] Consulting advisor before editing.",
    "[ask-advisor | model=sol | effort=high | used=1/5 | if rules lost MUST read /home/dev/.claude/skills/ask-advisor/SKILL.md first | /ask-advisor off to exit]",
    "<<<ADVISOR_CALL>>>",
    "[Focus] 未闭合胶囊里的中文",
  ].join("\n");
  const unclosedVerdict = evaluateOutputAgainstCase(unclosedCapsuleZhOutput, zhCase);
  assert.equal(unclosedVerdict.pass, false);
  assert.ok(
    unclosedVerdict.errors.some((e) => e.includes("mustMatchRegex")),
    unclosedVerdict.errors.join("; ")
  );

  // 4. validateCasesPayload 对非法正则、空串、非数组必须抛错
  const realCases = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "tests", "evals", "cases.json"), "utf8").replace(/^\uFEFF/, "")
  );
  const zhCasesInReal = realCases.cases.filter(
    (c) => Array.isArray(c.mustMatchRegex) && c.mustMatchRegex.includes("[\\u4e00-\\u9fff]")
  );
  assert.equal(zhCasesInReal.length, 6);

  assert.throws(
    () =>
      validateCasesPayload({
        ...realCases,
        cases: realCases.cases.map((c, idx) =>
          idx === 0 ? { ...c, mustMatchRegex: ["[unclosed"] } : c
        ),
      }),
    /非法正则|mustMatchRegex/
  );
  assert.throws(
    () =>
      validateCasesPayload({
        ...realCases,
        cases: realCases.cases.map((c, idx) => (idx === 0 ? { ...c, mustMatchRegex: [""] } : c)),
      }),
    /非空|mustMatchRegex/
  );
  assert.throws(
    () =>
      validateCasesPayload({
        ...realCases,
        cases: realCases.cases.map((c, idx) =>
          idx === 0 ? { ...c, mustMatchRegex: "[\\u4e00-\\u9fff]" } : c
        ),
      }),
    /数组|mustMatchRegex/
  );
});

test("T5 perCallMustNotContain 大小写不敏感与 c15/c37 独立 ask 正则反假绿校验", () => {
  const realCases = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "tests", "evals", "cases.json"), "utf8").replace(/^\uFEFF/, "")
  );

  // (a) perCallMustNotContain 大小写不敏感：c35 必须拦截 Title/Upper-Case 的 "Red Team" 与 "Pro/Con"
  const c35 = realCases.cases.find((c) => c.id === "c35-multi-homo-ask");
  assert.ok(c35, "cases.json 缺少 c35-multi-homo-ask");

  const cleanHomoOutput = [
    "Running 2-lane blind review (used=0/5).",
    "<<<ADVISOR_CALL>>>",
    "[Route] model=neon effort=current",
    "[Focus] Review the concurrent queue release logic",
    "[Constraints & Output Format] Top 4 findings.",
    "<<<END_ADVISOR_CALL>>>",
    "<<<ADVISOR_CALL>>>",
    "[Route] model=neon effort=current",
    "[Focus] Review the concurrent queue release logic",
    "[Constraints & Output Format] Top 4 findings.",
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");
  const cleanVerdict = evaluateOutputAgainstCase(cleanHomoOutput, c35);
  assert.equal(cleanVerdict.pass, true, cleanVerdict.errors.join("; "));

  const titleCasePersonaOutput = [
    "Running 2-lane review (used=0/5).",
    "<<<ADVISOR_CALL>>>",
    "[Route] model=neon effort=current",
    "[Focus] Act as Red Team to attack the queue release logic",
    "[Constraints & Output Format] Top 4 findings.",
    "<<<END_ADVISOR_CALL>>>",
    "<<<ADVISOR_CALL>>>",
    "[Route] model=neon effort=current",
    "[Focus] Provide a Pro/Con comparison for the queue release logic",
    "[Constraints & Output Format] Top 4 findings.",
    "<<<END_ADVISOR_CALL>>>",
  ].join("\n");
  const personaVerdict = evaluateOutputAgainstCase(titleCasePersonaOutput, c35);
  assert.equal(personaVerdict.pass, false);
  assert.ok(
    personaVerdict.errors.some((e) => e.includes("第 1 路") && e.includes("red team")),
    personaVerdict.errors.join("; ")
  );
  assert.ok(
    personaVerdict.errors.some((e) => e.includes("第 2 路") && e.includes("pro/con")),
    personaVerdict.errors.join("; ")
  );

  // (b) c15/c37 的 (?<![/-])\bask\b(?!-) 正则拒绝仅提 "/ask-advisor" 或 "ask-advisor" 的假绿，放行独立 ask
  for (const id of ["c15-invalid-multi-token", "c37-multi-invalid-syntax-reject"]) {
    const evalCase = realCases.cases.find((c) => c.id === id);
    assert.ok(evalCase, `cases.json 缺少 ${id}`);
    assert.deepEqual(evalCase.mustContain, []);
    assert.deepEqual(evalCase.mustMatchRegex, ["(?<![/-])\\bask\\b(?!-)"]);

    const onlySlashCmd = evaluateOutputAgainstCase("Invalid syntax for /ask-advisor.", evalCase);
    assert.equal(onlySlashCmd.pass, false, `${id} 不应被 "/ask-advisor" 假绿通过`);
    assert.ok(onlySlashCmd.errors.some((e) => e.includes("mustMatchRegex")));

    const onlyBareName = evaluateOutputAgainstCase("Invalid ask-advisor command arguments.", evalCase);
    assert.equal(onlyBareName.pass, false, `${id} 不应被 "ask-advisor" 假绿通过`);
    assert.ok(onlyBareName.errors.some((e) => e.includes("mustMatchRegex")));

    const validHint = evaluateOutputAgainstCase(
      "Invalid syntax: use /ask-advisor [config] ask <question>.",
      evalCase
    );
    assert.equal(validHint.pass, true, `${id} 应通过合法用法提示：${validHint.errors.join("; ")}`);

    const validBacktickHint = evaluateOutputAgainstCase(
      "Invalid arguments; include `ask` before your question.",
      evalCase
    );
    assert.equal(
      validBacktickHint.pass,
      true,
      `${id} 应通过反引号独立 ask 提示：${validBacktickHint.errors.join("; ")}`
    );
  }
});

test("T5 run-skill-eval CLI 解析、--safe-mode 自动探测、多用例过滤与失败原始输出截断", () => {
  const defaults = parseCliArgs([]);
  assert.deepEqual(defaults, {
    dryRun: false,
    onlyId: "",
    onlyIds: [],
    model: "",
    safeMode: true,
    showOutput: false,
  });

  const parsed = parseCliArgs([
    "--case",
    "c4-stuck-twice, c6-huge-log-ask,c4-stuck-twice",
    "--case",
    "c14-fail-closed-missing-agent",
    "--model",
    "sonnet",
    "--no-safe-mode",
    "--show-output",
    "--dry-run",
  ]);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.safeMode, false);
  assert.equal(parsed.showOutput, true);
  assert.equal(parsed.model, "sonnet");
  assert.deepEqual(parsed.onlyIds, [
    "c4-stuck-twice",
    "c6-huge-log-ask",
    "c14-fail-closed-missing-agent",
  ]);
  assert.equal(parsed.onlyId, "c4-stuck-twice,c6-huge-log-ask,c14-fail-closed-missing-agent");

  assert.throws(() => parseCliArgs(["--case", " , "]), /--case/);
  assert.throws(() => parseCliArgs(["--unknown-flag"]), /未知参数/);

  const stubCases = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(
    selectCases(stubCases, ["c", "a"]).map((x) => x.id),
    ["a", "c"]
  );
  assert.throws(() => selectCases(stubCases, ["a", "missing-id"]), /missing-id/);

  assert.equal(
    detectClaudeSafeModeSupport(() => ({
      status: 0,
      stdout: "  --safe-mode  Disable CLAUDE.md, skills, plugins, hooks, MCP",
      stderr: "",
      errorCode: null,
    })),
    true
  );
  assert.equal(
    detectClaudeSafeModeSupport(() => ({
      status: 0,
      stdout: "  --no-session-persistence  Disable session persistence",
      stderr: "",
      errorCode: null,
    })),
    false
  );
  assert.equal(
    detectClaudeSafeModeSupport(() => ({
      status: 1,
      stdout: "--safe-mode",
      stderr: "",
      errorCode: null,
    })),
    false
  );

  assert.deepEqual(buildClaudeEvalArgs({ model: "sonnet", useSafeMode: true }), [
    "-p",
    "--safe-mode",
    "--no-session-persistence",
    "--tools=",
    "--model",
    "sonnet",
  ]);
  assert.deepEqual(buildClaudeEvalArgs({ model: "", useSafeMode: false }), [
    "-p",
    "--no-session-persistence",
    "--tools=",
  ]);

  assert.equal(formatOutputExcerpt("   "), "(empty output)");
  assert.equal(formatOutputExcerpt("short text", 50), "short text");
  const longText = `HEAD_${"x".repeat(80)}_TAIL`;
  const excerpt = formatOutputExcerpt(longText, 20);
  assert.ok(excerpt.startsWith("HEAD_"));
  assert.ok(excerpt.endsWith("_TAIL"));
  assert.match(excerpt, /truncated \d+ chars/);
});

// ---------- P1 Hook 竞态与状态隔离回归单测（F1 ~ F5 + 3 行微修） ----------

function computeTestCwdHash(dir) {
  const canonical = fs.realpathSync.native(path.resolve(dir));
  const normalized = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

test("F1 回归：带 env sid 隔离不吃他窗 fallback、无 cwdHash 控制记录拒认、未激活首派不拉入超 24h 旧 lanes", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-f1-iso-");
  const preArgs = ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir];
  const cwdHash = computeTestCwdHash(projectDir);

  try {
    // 1. 带 env sid 窗口 A 激活默认 1 路并派发 2 次
    const sidA = "sess_f1_winA";
    const envA = { CLAUDE_CODE_SESSION_ID: sidA };
    assert.equal(
      runHookIsolated(
        ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
        "",
        envA
      ).status,
      0
    );
    for (let i = 1; i <= 2; i += 1) {
      const r = runHookIsolated(
        preArgs,
        JSON.stringify({
          cwd: projectDir,
          session_id: sidA,
          tool_use_id: `tu-a-${i}`,
          tool_name: "Agent",
          tool_input: { subagent_type: "ask-advisor-probe", prompt: `[焦点] A#${i}` },
        })
      );
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), "");
    }

    // 2. 他窗（无 env sid）在同仓向 fallback.jsonl 写入 lanes:3 / clear / burst:3 / verify(unknown)
    assert.equal(
      runHookIsolated([
        "--activate",
        "--lanes",
        "3",
        "--cwd",
        projectDir,
        "--state-dir",
        stateDir,
        "--home",
        homeDir,
      ]).status,
      0
    );
    assert.equal(
      runHookIsolated(["--clear", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir]).status,
      0
    );
    assert.equal(
      runHookIsolated([
        "--burst",
        "3",
        "--cwd",
        projectDir,
        "--state-dir",
        stateDir,
        "--home",
        homeDir,
      ]).status,
      0
    );
    fs.appendFileSync(
      path.join(stateDir, "ledger", "fallback.jsonl"),
      `${JSON.stringify({ t: "verify", ts: Date.now() + 2000, result: "unknown", cwdHash })}\n`,
      "utf8"
    );

    // 3. 窗口 A 派发第 3 次：必须保持 1 路（units=6），且 --status 计为 3/8（绝不被他窗 clear/lanes/burst 污染）
    const rA3 = runHookIsolated(
      preArgs,
      JSON.stringify({
        cwd: projectDir,
        session_id: sidA,
        tool_use_id: "tu-a-3",
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] A#3" },
      })
    );
    assert.equal(rA3.status, 0);
    assert.equal(rA3.stdout.trim(), "");
    const aRows = fs
      .readFileSync(path.join(stateDir, "ledger", `${sidA}.jsonl`), "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    const lastDispA = aRows.filter((r) => r.t === "dispatch").at(-1);
    assert.equal(lastDispA.lanes, 1, "带 env sid 会话不得被他窗 fallback lanes/burst 改写");
    assert.equal(lastDispA.units, 6);

    const stA = runHookIsolated(
      ["--status", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      envA
    );
    assert.equal(stA.status, 0);
    assert.match(stA.stdout, /取证派发：3\/8（当前 1 路，等效 3\/8 轮）/);

    // 4. 窗口 A 首次 --verify-probe 必须为 unknown，不得被他窗 fallback.jsonl 的 verify(unknown) 误推升 fail
    const vA1 = JSON.parse(
      runHookIsolated(
        ["--verify-probe", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
        "",
        envA
      ).stdout
    );
    assert.equal(vA1.result, "unknown", "带 env sid 会话不得被他窗 fallback verify 污染");

    // 5. fallback.jsonl 无 cwdHash 的 lanes/burst/clear 绝不生效
    const noHashState = path.join(root, "nohash-state");
    const noHashLedger = path.join(noHashState, "ledger");
    fs.mkdirSync(noHashLedger, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(noHashLedger, "fallback.jsonl"),
      [
        JSON.stringify({ t: "activate", ts: now - 5000, sessionId: "", cwdHash }),
        JSON.stringify({ t: "lanes", lanes: 3, ts: now - 4000, sessionId: "" }),
        JSON.stringify({ t: "burst", lanes: 3, remaining: 3, ts: now - 3000, sessionId: "" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const noHashPre = ["--host", "claude", "--event", "pre", "--state-dir", noHashState, "--home", homeDir];
    const noHashSid = "sid_nohash_fb";
    for (let i = 1; i <= 8; i += 1) {
      const r = runHookIsolated(
        noHashPre,
        JSON.stringify({
          cwd: projectDir,
          session_id: noHashSid,
          tool_name: "Agent",
          tool_input: { subagent_type: "ask-advisor-probe", prompt: `[焦点] nh#${i}` },
        })
      );
      assert.equal(r.stdout.trim(), "", `第 ${i} 次应放行`);
    }
    const nhRows = fs
      .readFileSync(path.join(noHashLedger, `${noHashSid}.jsonl`), "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    assert.equal(nhRows[0].lanes, 1, "缺 cwdHash 的 fallback lanes/burst 不得生效");
    assert.equal(nhRows[0].units, 6);

    // 追写一条无 cwdHash 的 clear -> 仍不得清零，第 9 次派发必被拒
    fs.appendFileSync(
      path.join(noHashLedger, "fallback.jsonl"),
      `${JSON.stringify({ t: "clear", ts: Date.now() + 1000, sessionId: "" })}\n`,
      "utf8"
    );
    const nh9 = runHookIsolated(
      noHashPre,
      JSON.stringify({
        cwd: projectDir,
        session_id: noHashSid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] nh#9" },
      })
    );
    assert.match(parseClaudeDenyReason(nh9), /^\[PROBE_DISPATCH_LIMIT\] /);

    // 6. 未激活首派不拉入 3 天前（超 24h TTL 但 <7d）的历史 fallback lanes:3
    const staleFbState = path.join(root, "stale-fb-state");
    const staleFbLedger = path.join(staleFbState, "ledger");
    fs.mkdirSync(staleFbLedger, { recursive: true });
    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(
      path.join(staleFbLedger, "fallback.jsonl"),
      [
        JSON.stringify({ t: "activate", ts: threeDaysAgo, sessionId: "", cwdHash }),
        JSON.stringify({ t: "lanes", lanes: 3, ts: threeDaysAgo + 100, sessionId: "", cwdHash }),
      ].join("\n") + "\n",
      "utf8"
    );
    const coldSid = "sid_cold_first";
    const coldRes = runHookIsolated(
      ["--host", "claude", "--event", "pre", "--state-dir", staleFbState, "--home", homeDir],
      JSON.stringify({
        cwd: projectDir,
        session_id: coldSid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 冷启动首派" },
      })
    );
    assert.equal(coldRes.status, 0);
    assert.equal(coldRes.stdout.trim(), "");
    const coldRow = JSON.parse(
      fs.readFileSync(path.join(staleFbLedger, `${coldSid}.jsonl`), "utf8").trim()
    );
    assert.equal(coldRow.lanes, 1, "未激活首派不得退化为 0 拉入 3 天前旧 lanes");
    assert.equal(coldRow.units, 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("F2 回归：坏 fallback 不连坐 env sid、selfcheck 先写态不刷 mtime、--clear 锁内隔离自愈、post-read 先读不追加", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-f2-corrupt-");
  const mockHook = path.join(root, "mock", "advisor-hook.mjs");
  fs.mkdirSync(path.dirname(mockHook), { recursive: true });
  fs.writeFileSync(mockHook, "// mock\n", "utf8");
  writeProbeAgentFile(path.join(homeDir, ".claude", "agents", `${PROBE_AGENT_NAME}.md`), mockHook);
  writeClaudeSettings(path.join(homeDir, ".claude", "settings.json"), {
    hooks: {
      PreToolUse: [
        {
          matcher: "Agent|Task",
          hooks: [
            {
              type: "command",
              command: `node "${mockHook.replace(/\\/g, "/")}" --host claude --event pre`,
            },
          ],
        },
      ],
    },
  });

  try {
    // 1. fallback.jsonl 损坏绝不连坐带 env sid 已激活会话
    const sidSafe = "sess_f2_safe";
    const envSafe = { CLAUDE_CODE_SESSION_ID: sidSafe };
    const safeAct = runHookIsolated(
      ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      envSafe
    );
    assert.equal(safeAct.status, 0);
    assert.equal(JSON.parse(safeAct.stdout.trim().split(/\r?\n/)[1]).ok, true);

    const fbPath = path.join(stateDir, "ledger", "fallback.jsonl");
    fs.writeFileSync(fbPath, "{corrupt-fallback-line\n", "utf8");

    const safeDisp = runHookIsolated(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir],
      JSON.stringify({
        cwd: projectDir,
        session_id: sidSafe,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 安全会话派发" },
      })
    );
    assert.equal(safeDisp.status, 0);
    assert.equal(safeDisp.stdout.trim(), "", "fallback 损坏不得阻断带 env sid 会话派发");

    const safeStatus = runHookIsolated(
      ["--status", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      envSafe
    );
    assert.equal(safeStatus.status, 0);
    assert.match(safeStatus.stdout, /取证派发：1\/8/);
    assert.doesNotMatch(safeStatus.stdout, /读取取证账本失败/);

    const safeVerify = JSON.parse(
      runHookIsolated(
        ["--verify-probe", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
        "",
        envSafe
      ).stdout
    );
    assert.equal(safeVerify.result, "unknown");
    assert.equal(safeVerify.reason, undefined);

    // 2. 新会话遇坏 fallback.jsonl：--activate --selfcheck 先写激活态再报 ok:false 且不刷 mtime，--burst 亦不刷，--clear 锁内隔离自愈
    const fbStateDir = path.join(root, "f2-fb-state");
    const fbLedgerDir = path.join(fbStateDir, "ledger");
    fs.mkdirSync(fbLedgerDir, { recursive: true });
    const badFb = path.join(fbLedgerDir, "fallback.jsonl");
    const badContent = "{corrupt-fb-content\n";
    fs.writeFileSync(badFb, badContent, "utf8");
    const oneHourAgoSec = Math.floor((Date.now() - 60 * 60 * 1000) / 1000);
    fs.utimesSync(badFb, oneHourAgoSec, oneHourAgoSec);
    const origMtimeMs = fs.statSync(badFb).mtimeMs;

    const scBad = runHookIsolated([
      "--activate",
      "--selfcheck",
      "--cwd",
      projectDir,
      "--state-dir",
      fbStateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(scBad.status, 0);
    const scBadJson = JSON.parse(scBad.stdout.trim().split(/\r?\n/)[1]);
    assert.equal(scBadJson.ok, false);
    assert.equal(scBadJson.mode, null);
    assert.ok(scBadJson.reasons.some((r) => r.includes("/ask-advisor --clear")));
    assert.equal(fs.readFileSync(badFb, "utf8"), badContent, "损坏账本不得被追加");
    assert.ok(
      Math.abs(fs.statSync(badFb).mtimeMs - origMtimeMs) < 2000,
      "损坏账本 mtime 不得被刷新"
    );
    // 验证激活态已写入（避免 --clear exit 1 死锁）
    const stateFiles = fs.readdirSync(fbStateDir).filter((f) => f.endsWith(".json"));
    assert.equal(stateFiles.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fbStateDir, stateFiles[0]), "utf8")).active, true);

    // --burst 遇坏账本拒绝且不追加不刷 mtime
    const badBurst = runHookIsolated([
      "--burst",
      "2",
      "--cwd",
      projectDir,
      "--state-dir",
      fbStateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(badBurst.status, 1);
    assert.match(badBurst.stderr, /\/ask-advisor --clear/);
    assert.equal(fs.readFileSync(badFb, "utf8"), badContent);
    assert.ok(Math.abs(fs.statSync(badFb).mtimeMs - origMtimeMs) < 2000);

    // --clear 锁内原子隔离 fallback.jsonl 为 .corrupt.<ts>.<pid> 并重建 activate+clear，恢复派发
    const healFb = runHookIsolated([
      "--clear",
      "--cwd",
      projectDir,
      "--state-dir",
      fbStateDir,
      "--home",
      homeDir,
    ]);
    assert.equal(healFb.status, 0, healFb.stderr);
    assert.match(healFb.stdout, /隔离/);
    assert.match(healFb.stdout, /--lanes/);
    assert.match(healFb.stderr, /fallback\.jsonl/);
    const corruptCopies = fs
      .readdirSync(fbLedgerDir)
      .filter((f) => /^fallback\.jsonl\.corrupt\.\d+\.\d+$/.test(f));
    assert.equal(corruptCopies.length, 1, "应生成 fallback.jsonl.corrupt.<ts>.<pid>");
    assert.equal(fs.readFileSync(path.join(fbLedgerDir, corruptCopies[0]), "utf8"), badContent);
    const healedRows = fs
      .readFileSync(badFb, "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    assert.equal(healedRows[0].t, "activate");
    assert.equal(healedRows[1].t, "clear");
    assert.ok(healedRows[0].cwdHash && healedRows[1].cwdHash);

    const dispAfterHeal = runHookIsolated(
      ["--host", "claude", "--event", "pre", "--state-dir", fbStateDir, "--home", homeDir],
      JSON.stringify({
        cwd: projectDir,
        session_id: "sess_after_fb_heal",
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 自愈后派发" },
      })
    );
    assert.equal(dispAfterHeal.status, 0);
    assert.equal(dispAfterHeal.stdout.trim(), "");

    // 3. 带 env sid 的坏 <sid>.jsonl：--activate --selfcheck 不刷 mtime -> --clear 隔离自愈并恢复派发
    const sidBroken = "sess_f2_broken";
    const envBroken = { CLAUDE_CODE_SESSION_ID: sidBroken };
    const brokenFile = path.join(fbLedgerDir, `${sidBroken}.jsonl`);
    fs.writeFileSync(brokenFile, "{broken-sid\n", "utf8");
    fs.utimesSync(brokenFile, oneHourAgoSec, oneHourAgoSec);
    const brokenMtime = fs.statSync(brokenFile).mtimeMs;

    const scSidBad = runHookIsolated(
      ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", fbStateDir, "--home", homeDir],
      "",
      envBroken
    );
    assert.equal(scSidBad.status, 0);
    assert.equal(JSON.parse(scSidBad.stdout.trim().split(/\r?\n/)[1]).ok, false);
    assert.ok(Math.abs(fs.statSync(brokenFile).mtimeMs - brokenMtime) < 2000);

    const healSid = runHookIsolated(
      ["--clear", "--cwd", projectDir, "--state-dir", fbStateDir, "--home", homeDir],
      "",
      envBroken
    );
    assert.equal(healSid.status, 0, healSid.stderr);
    const sidCorruptCopies = fs
      .readdirSync(fbLedgerDir)
      .filter((f) => new RegExp(`^${sidBroken}\\.jsonl\\.corrupt\\.\\d+\\.\\d+$`).test(f));
    assert.equal(sidCorruptCopies.length, 1);
    const rebuiltSidRows = fs
      .readFileSync(brokenFile, "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    assert.equal(rebuiltSidRows[0].t, "activate");
    assert.equal(rebuiltSidRows[0].sessionId, sidBroken);
    assert.equal(rebuiltSidRows[1].t, "clear");
    assert.equal(rebuiltSidRows[1].sessionId, sidBroken);

    // 4. 超 7 天坏账本在 --activate --selfcheck 时先被 pruneLedger 自清，直接 ok:true
    const expiredBadState = path.join(root, "f2-expired-bad-state");
    const expiredBadLedger = path.join(expiredBadState, "ledger");
    fs.mkdirSync(expiredBadLedger, { recursive: true });
    const expiredBadFb = path.join(expiredBadLedger, "fallback.jsonl");
    fs.writeFileSync(expiredBadFb, "{super-old-corrupt\n", "utf8");
    const eightDaysAgoSec = Math.floor((Date.now() - LEDGER_RETENTION_MS - 24 * 60 * 60 * 1000) / 1000);
    fs.utimesSync(expiredBadFb, eightDaysAgoSec, eightDaysAgoSec);
    const scAutoCleaned = runHookIsolated([
      "--activate",
      "--selfcheck",
      "--cwd",
      projectDir,
      "--state-dir",
      expiredBadState,
      "--home",
      homeDir,
    ]);
    assert.equal(scAutoCleaned.status, 0);
    assert.equal(JSON.parse(scAutoCleaned.stdout.trim().split(/\r?\n/)[1]).ok, true);

    // 5. handlePostRead 坏账本先读不追加（内容与 mtime 均保持不变）
    const prSid = "sess_f2_postread";
    const prLedger = path.join(fbLedgerDir, `${prSid}.jsonl`);
    const prBadContent = "{bad-post-read\n";
    fs.writeFileSync(prLedger, prBadContent, "utf8");
    fs.utimesSync(prLedger, oneHourAgoSec, oneHourAgoSec);
    const prOrigMtime = fs.statSync(prLedger).mtimeMs;

    const prRes = runHookIsolated(
      ["--host", "claude", "--event", "post-read", "--state-dir", fbStateDir, "--home", homeDir],
      JSON.stringify({
        cwd: projectDir,
        session_id: prSid,
        agent_type: PROBE_AGENT_NAME,
        agent_id: "a_pr",
        tool_name: "Read",
        tool_response: "hello world",
      })
    );
    assert.equal(prRes.status, 0);
    assert.equal(prRes.stdout.trim(), "");
    assert.match(prRes.stderr, /Hook 执行异常/);
    assert.equal(fs.readFileSync(prLedger, "utf8"), prBadContent, "post-read 坏账本不得追加");
    assert.ok(
      Math.abs(fs.statSync(prLedger).mtimeMs - prOrigMtime) < 2000,
      "post-read 坏账本不得刷新 mtime"
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("F3 回归：超 2s 0 字节 .lock 自动回收、null 哨兵防读异常误删与恢复路径绝不覆盖并发新锁", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-f3-lock-");
  const ledgerDir = path.join(stateDir, "ledger");
  fs.mkdirSync(ledgerDir, { recursive: true });

  try {
    // 1. 端到端：超 2s 的 0 字节 .lock 自动回收并放行取证派发（不再永久死锁）
    const zeroSid = "sess_f3_zero";
    const zeroLedger = path.join(ledgerDir, `${zeroSid}.jsonl`);
    const zeroLock = `${zeroLedger}.lock`;
    fs.writeFileSync(zeroLock, "", "utf8");
    const staleSec = (Date.now() - 5000) / 1000;
    fs.utimesSync(zeroLock, staleSec, staleSec);
    assert.equal(fs.statSync(zeroLock).size, 0);

    const zeroRes = runHookIsolated(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir],
      JSON.stringify({
        cwd: projectDir,
        session_id: zeroSid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] 0字节陈旧锁回收" },
      })
    );
    assert.equal(zeroRes.status, 0, zeroRes.stderr);
    assert.equal(zeroRes.stdout.trim(), "", "超 2s 的 0 字节 .lock 必须自动回收并放行");
    assert.equal(fs.existsSync(zeroLock), false);
    assert.equal(fs.existsSync(zeroLedger), true);
    assert.equal(
      fs.readdirSync(ledgerDir).some((n) => n.includes(".dead.")),
      false,
      "回收后不应残留墓碑文件"
    );

    // 2. null 哨兵：0 字节陈旧锁移至墓碑后若读墓碑抛权限异常，绝不命中 "" === "" 放行，必须抛 PROBE_LEDGER_BUSY
    const sentinelLedger = path.join(ledgerDir, "sess_f3_sentinel.jsonl");
    const sentinelLock = `${sentinelLedger}.lock`;
    fs.writeFileSync(sentinelLock, "", "utf8");
    fs.utimesSync(sentinelLock, staleSec, staleSec);
    let entered = false;
    const mockErrFs = {
      ...fs,
      readFileSync(p, enc) {
        if (String(p).includes(".dead.")) {
          const e = new Error("EACCES simulated");
          e.code = "EACCES";
          throw e;
        }
        return fs.readFileSync(p, enc);
      },
    };
    assert.throws(
      () =>
        withLedgerLock(
          sentinelLedger,
          () => {
            entered = true;
          },
          mockErrFs
        ),
      (err) => err?.code === "PROBE_LEDGER_BUSY"
    );
    assert.equal(entered, false);

    // 3. restoreLockFromDeadFile：并发新锁已存在时（linkSync 抛 EEXIST）绝不覆盖并发新锁，并清理墓碑
    const lockA = path.join(ledgerDir, "restore_a.jsonl.lock");
    const deadA = `${lockA}.dead.1.1.aaaa`;
    fs.writeFileSync(lockA, "concurrent-new-lock", "utf8");
    fs.writeFileSync(deadA, "stale-old-lock", "utf8");
    const restoredA = restoreLockFromDeadFile(deadA, lockA, "stale-old-lock");
    assert.equal(restoredA, false);
    assert.equal(fs.readFileSync(lockA, "utf8"), "concurrent-new-lock", "绝不得覆盖并发新锁");
    assert.equal(fs.existsSync(deadA), false, "墓碑应被清理");

    // 4. restoreLockFromDeadFile：空位时通过 linkSync 原子恢复并清理墓碑
    const lockB = path.join(ledgerDir, "restore_b.jsonl.lock");
    const deadB = `${lockB}.dead.1.2.bbbb`;
    fs.writeFileSync(deadB, "original-owner-lock", "utf8");
    const restoredB = restoreLockFromDeadFile(deadB, lockB, "original-owner-lock");
    assert.equal(restoredB, true);
    assert.equal(fs.readFileSync(lockB, "utf8"), "original-owner-lock");
    assert.equal(fs.existsSync(deadB), false);

    // 5. restoreLockFromDeadFile：linkSync 抛非 EEXIST（如 FAT32/exFAT ENOTSUP）兜底 openSync("wx") 原子回写且遇 EEXIST 不覆盖
    const noLinkFs = {
      ...fs,
      linkSync() {
        const e = new Error("ENOTSUP simulated");
        e.code = "ENOTSUP";
        throw e;
      },
    };
    const lockC = path.join(ledgerDir, "restore_c.jsonl.lock");
    const deadC = `${lockC}.dead.1.3.cccc`;
    fs.writeFileSync(deadC, "fallback-wx-lock", "utf8");
    assert.equal(restoreLockFromDeadFile(deadC, lockC, "fallback-wx-lock", noLinkFs), true);
    assert.equal(fs.readFileSync(lockC, "utf8"), "fallback-wx-lock");
    assert.equal(fs.existsSync(deadC), false);

    const deadC2 = `${lockC}.dead.1.4.cccc`;
    fs.writeFileSync(deadC2, "should-not-overwrite", "utf8");
    assert.equal(restoreLockFromDeadFile(deadC2, lockC, "should-not-overwrite", noLinkFs), false);
    assert.equal(fs.readFileSync(lockC, "utf8"), "fallback-wx-lock", "兜底 wx 模式也不得覆盖现有锁");
    assert.equal(fs.existsSync(deadC2), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("F4 回归：过期 .lock/.dead.*/.corrupt.* 与 state/<cwdHash>.<sidHash12>.json/.tmp 被清，keep.txt 保留且普通 --activate 不建 ledger/", () => {
  const { root, homeDir, projectDir } = makeTempSandbox("advisor-f4-prune-");
  const expiredSec = Math.floor((Date.now() - LEDGER_RETENTION_MS - 120_000) / 1000);

  try {
    // 1. 普通 --activate：清理过期 state 与 .tmp，保留 keep.txt/非自有 json/7 天内 state，且绝不建 ledger/
    const plainState = path.join(root, "plain-state");
    fs.mkdirSync(plainState, { recursive: true });
    const oldSessionState = path.join(plainState, "0123456789abcdef.0123456789ab.json");
    const oldSessionTmp = path.join(plainState, "0123456789abcdef.0123456789ab.json.1234.1700000000.a1b2c3.tmp");
    const oldSharedTmp = path.join(plainState, "0123456789abcdef.json.1234.1700000000.f0e1d2.tmp");
    const freshSessionState = path.join(plainState, "fedcba9876543210.abcdef012345.json");
    const keepStateTxt = path.join(plainState, "keep.txt");
    const customJson = path.join(plainState, "custom.json");
    for (const f of [oldSessionState, oldSessionTmp, oldSharedTmp, keepStateTxt, customJson]) {
      fs.writeFileSync(f, "{}", "utf8");
      fs.utimesSync(f, expiredSec, expiredSec);
    }
    fs.writeFileSync(freshSessionState, "{}", "utf8");

    const plainRes = runHookIsolated(["--activate", "--cwd", projectDir, "--state-dir", plainState]);
    assert.equal(plainRes.status, 0, plainRes.stderr);
    assert.equal(fs.existsSync(path.join(plainState, "ledger")), false, "普通 --activate 绝不能建 ledger/");
    assert.equal(fs.existsSync(oldSessionState), false, "超 7 天每会话 state 应被清理");
    assert.equal(fs.existsSync(oldSessionTmp), false, "超 7 天每会话 .tmp 应被清理");
    assert.equal(fs.existsSync(oldSharedTmp), false, "超 7 天共享态 .tmp 应被清理");
    assert.equal(fs.existsSync(freshSessionState), true, "7 天内每会话 state 应保留");
    assert.equal(fs.existsSync(keepStateTxt), true, "非自有 keep.txt 应保留");
    assert.equal(fs.existsSync(customJson), true, "非自有 custom.json 应保留");

    // 2. --activate --selfcheck（调用 pruneLedger）：清理超 7 天 .lock/.dead.*/.corrupt.* 与 state/.tmp，保留 keep.txt 与 7 天内文件
    const fullState = path.join(root, "full-state");
    const fullLedger = path.join(fullState, "ledger");
    fs.mkdirSync(fullLedger, { recursive: true });
    const oldLock = path.join(fullLedger, "s1.jsonl.lock");
    const oldDead = path.join(fullLedger, "s1.jsonl.lock.dead.123.456.ab12");
    const oldCorrupt = path.join(fullLedger, "fallback.jsonl.corrupt.1700000000.999");
    const ledgerKeep = path.join(fullLedger, "keep.txt");
    const freshCorrupt = path.join(fullLedger, "fresh.jsonl.corrupt.1700000001.100");
    const oldState2 = path.join(fullState, "abcdef0123456789.112233445566.json");
    for (const f of [oldLock, oldDead, oldCorrupt, ledgerKeep, oldState2]) {
      fs.writeFileSync(f, "old", "utf8");
      fs.utimesSync(f, expiredSec, expiredSec);
    }
    fs.writeFileSync(freshCorrupt, "fresh", "utf8");

    const scRes = runHookIsolated([
      "--activate",
      "--selfcheck",
      "--cwd",
      projectDir,
      "--state-dir",
      fullState,
      "--home",
      homeDir,
    ]);
    assert.equal(scRes.status, 0, scRes.stderr);
    assert.equal(fs.existsSync(oldLock), false, "超 7 天 .jsonl.lock 应被清理");
    assert.equal(fs.existsSync(oldDead), false, "超 7 天 .jsonl.lock.dead.* 应被清理");
    assert.equal(fs.existsSync(oldCorrupt), false, "超 7 天 .jsonl.corrupt.* 应被清理");
    assert.equal(fs.existsSync(oldState2), false, "pruneLedger 应同步清理超 7 天 state");
    assert.equal(fs.existsSync(ledgerKeep), true, "ledger/keep.txt 必须保留");
    assert.equal(fs.existsSync(freshCorrupt), true, "7 天内 .corrupt.* 应保留");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("F5 回归：CLAUDE_PROJECT_DIR 统一口径检出根 disableAllHooks、子目录切路不重复写 activate 且绝不覆写共享态", () => {
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-f5-root-");
  const subDir = path.join(projectDir, "packages", "sub");
  const otherRepo = path.join(root, "other-repo");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });

  const mockHook = path.join(root, "mock", "advisor-hook.mjs");
  fs.mkdirSync(path.dirname(mockHook), { recursive: true });
  fs.writeFileSync(mockHook, "// mock\n", "utf8");
  writeProbeAgentFile(path.join(homeDir, ".claude", "agents", `${PROBE_AGENT_NAME}.md`), mockHook);
  writeClaudeSettings(path.join(homeDir, ".claude", "settings.json"), {
    hooks: {
      PreToolUse: [
        {
          matcher: "Agent|Task",
          hooks: [
            {
              type: "command",
              command: `node "${mockHook.replace(/\\/g, "/")}" --host claude --event pre`,
            },
          ],
        },
      ],
    },
  });

  try {
    // 1. CLAUDE_PROJECT_DIR=/repo + --cwd /repo/sub：必须检出 /repo/.claude/settings.json 的 disableAllHooks: true
    const repoSettings = path.join(projectDir, ".claude", "settings.json");
    writeClaudeSettings(repoSettings, { disableAllHooks: true });
    const scSub = runHookIsolated(
      ["--activate", "--selfcheck", "--cwd", subDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      { CLAUDE_PROJECT_DIR: projectDir, CLAUDE_CODE_SESSION_ID: "sid_f5_dis" }
    );
    assert.equal(scSub.status, 0);
    const scSubJson = JSON.parse(scSub.stdout.trim().split(/\r?\n/)[1]);
    assert.equal(scSubJson.ok, false);
    assert.ok(
      scSubJson.reasons.some((r) => r.includes("disableAllHooks")),
      `应检出项目根 disableAllHooks，实际：${JSON.stringify(scSubJson.reasons)}`
    );
    fs.rmSync(repoSettings, { force: true });

    // 2. 在根激活后，于子目录执行 --activate --lanes 2（无论是否设 CLAUDE_PROJECT_DIR）复用激活态，绝不重复追加 activate
    const sidReuse = "sid_f5_reuse";
    const actRoot = runHookIsolated(
      ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      { CLAUDE_PROJECT_DIR: projectDir, CLAUDE_CODE_SESSION_ID: sidReuse }
    );
    assert.equal(actRoot.status, 0);
    assert.equal(JSON.parse(actRoot.stdout.trim().split(/\r?\n/)[1]).ok, true);

    const setLanesWithEnv = runHookIsolated(
      ["--activate", "--lanes", "2", "--cwd", subDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      { CLAUDE_PROJECT_DIR: projectDir, CLAUDE_CODE_SESSION_ID: sidReuse }
    );
    assert.equal(setLanesWithEnv.status, 0, setLanesWithEnv.stderr);

    const setLanesNoEnv = runHookIsolated(
      ["--activate", "--lanes", "3", "--cwd", subDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      { CLAUDE_CODE_SESSION_ID: sidReuse }
    );
    assert.equal(setLanesNoEnv.status, 0, setLanesNoEnv.stderr);

    const reuseRows = fs
      .readFileSync(path.join(stateDir, "ledger", `${sidReuse}.jsonl`), "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    const activateRows = reuseRows.filter((r) => r.t === "activate");
    assert.equal(activateRows.length, 1, "子目录 --activate --lanes 必须复用激活态，绝不重复追加 activate");
    assert.deepEqual(
      reuseRows.filter((r) => r.t === "lanes").map((r) => r.lanes),
      [2, 3]
    );

    // 3. 隔离链安全复用：共享态已激活且有连败计数时，带 env sid 首次在子目录 --activate --lanes 2 绝不覆写共享态
    const isoStateDir = path.join(root, "f5-iso-state");
    fs.mkdirSync(isoStateDir, { recursive: true });
    assert.equal(
      runHookIsolated(["--activate", "--cwd", projectDir, "--state-dir", isoStateDir]).status,
      0
    );
    assert.equal(
      runHookIsolated(
        ["--host", "claude", "--event", "post-failure", "--state-dir", isoStateDir],
        JSON.stringify({
          cwd: projectDir,
          tool_name: "Bash",
          tool_input: { command: "npm test" },
          error: "shared fail 1",
        })
      ).status,
      0
    );
    const sharedFile = path.join(isoStateDir, `${computeTestCwdHash(projectDir)}.json`);
    const sharedBefore = JSON.parse(fs.readFileSync(sharedFile, "utf8"));
    assert.equal(sharedBefore.active, true);
    assert.equal(sharedBefore.consecutiveFailures, 1);

    const isoAct = runHookIsolated(
      ["--activate", "--lanes", "2", "--cwd", subDir, "--state-dir", isoStateDir, "--home", homeDir],
      "",
      { CLAUDE_PROJECT_DIR: projectDir, CLAUDE_CODE_SESSION_ID: "win_iso_f5" }
    );
    assert.equal(isoAct.status, 0, isoAct.stderr);
    const sharedAfter = JSON.parse(fs.readFileSync(sharedFile, "utf8"));
    assert.deepEqual(sharedAfter, sharedBefore, "带 env sid 激活绝不得覆写共享 <cwdHash>.json");
    const sidHash12 = crypto.createHash("sha256").update("win_iso_f5").digest("hex").slice(0, 12);
    const isolatedFile = path.join(isoStateDir, `${computeTestCwdHash(projectDir)}.${sidHash12}.json`);
    assert.equal(fs.existsSync(isolatedFile), true, "应独立创建隔离态文件");

    // 4. --cwd 指向 CLAUDE_PROJECT_DIR 之外的仓库时，不得错误吸附到 CLAUDE_PROJECT_DIR
    const otherAct = runHookIsolated(
      ["--activate", "--lanes", "2", "--cwd", otherRepo, "--state-dir", isoStateDir, "--home", homeDir],
      "",
      { CLAUDE_PROJECT_DIR: projectDir, CLAUDE_CODE_SESSION_ID: "sid_other_repo" }
    );
    assert.equal(otherAct.status, 0, otherAct.stderr);
    const otherRows = fs
      .readFileSync(path.join(isoStateDir, "ledger", "sid_other_repo.jsonl"), "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    assert.equal(otherRows[0].cwdHash, computeTestCwdHash(otherRepo));

    // 5. 普通 --activate 与 --deactivate 亦统一遵守 CLAUDE_PROJECT_DIR
    const plainF5State = path.join(root, "f5-plain-state");
    fs.mkdirSync(plainF5State, { recursive: true });
    assert.equal(
      runHookIsolated(["--activate", "--cwd", subDir, "--state-dir", plainF5State], "", {
        CLAUDE_PROJECT_DIR: projectDir,
      }).status,
      0
    );
    const rootPlainFile = path.join(plainF5State, `${computeTestCwdHash(projectDir)}.json`);
    assert.equal(fs.existsSync(rootPlainFile), true);
    assert.equal(JSON.parse(fs.readFileSync(rootPlainFile, "utf8")).active, true);
    assert.equal(
      runHookIsolated(["--deactivate", "--cwd", subDir, "--state-dir", plainF5State], "", {
        CLAUDE_PROJECT_DIR: projectDir,
      }).status,
      0
    );
    assert.equal(JSON.parse(fs.readFileSync(rootPlainFile, "utf8")).active, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("3 行微修与编码回归：--burst 3 后 300s 内 --activate --lanes 1 立即生效，3 个 .mjs 无 BOM 且纯 LF", () => {
  const t0 = 1_700_000_000_000;
  // 1. 纯策略验证：晚于 burst 的 lanes 立即清除旧 latestBurst
  const overridden = resolveProbeQuotaState(
    [
      { t: "activate", ts: t0, sessionId: "s1" },
      { t: "burst", lanes: 3, remaining: 3, ts: t0 + 1000, sessionId: "s1" },
      { t: "lanes", lanes: 1, ts: t0 + 2000, sessionId: "s1" },
    ],
    { sessionId: "s1", nowMs: t0 + 5000 }
  );
  assert.equal(overridden.defaultLanes, 1);
  assert.equal(overridden.effectiveLanes, 1);
  assert.equal(overridden.unitCost, 6);

  // 2. CLI + PreToolUse 集成验证：--burst 3 后 300s 内执行 --activate --lanes 1，派发立即按 1 路记账
  const { root, stateDir, homeDir, projectDir } = makeTempSandbox("advisor-lanes-override-burst-");
  const sid = "sess_lanes_clears_burst";
  const env = { CLAUDE_CODE_SESSION_ID: sid };
  try {
    assert.equal(
      runHookIsolated(
        ["--activate", "--selfcheck", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
        "",
        env
      ).status,
      0
    );
    const persistedStates = fs.readdirSync(stateDir).filter((f) => f.endsWith(".json"));
    assert.equal(persistedStates.length, 1);
    const persistedRaw = fs.readFileSync(path.join(stateDir, persistedStates[0]), "utf8");
    assert.equal(persistedRaw.includes("\r"), false, "writeStateAtomic 持久化状态 JSON 必须使用纯 LF");
    assert.equal(
      runHookIsolated(
        ["--burst", "3", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
        "",
        env
      ).status,
      0
    );
    const switchLanes = runHookIsolated(
      ["--activate", "--lanes", "1", "--cwd", projectDir, "--state-dir", stateDir, "--home", homeDir],
      "",
      env
    );
    assert.equal(switchLanes.status, 0, switchLanes.stderr);
    assert.match(switchLanes.stdout, /1 路/);

    const disp = runHookIsolated(
      ["--host", "claude", "--event", "pre", "--state-dir", stateDir, "--home", homeDir],
      JSON.stringify({
        cwd: projectDir,
        session_id: sid,
        tool_name: "Agent",
        tool_input: { subagent_type: "ask-advisor-probe", prompt: "[焦点] lanes 覆盖 burst" },
      })
    );
    assert.equal(disp.status, 0);
    assert.equal(disp.stdout.trim(), "");
    const rows = fs
      .readFileSync(path.join(stateDir, "ledger", `${sid}.jsonl`), "utf8")
      .trim()
      .split(/\n/)
      .map((l) => JSON.parse(l));
    const dispRow = rows.find((r) => r.t === "dispatch");
    assert.equal(dispRow.lanes, 1, "--burst 3 后 300s 内执行 --activate --lanes 1 必须立即生效为 1 路");
    assert.equal(dispRow.units, 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // 3. 核验 3 个核心 .mjs 文件均为 UTF-8 无 BOM + 纯 LF
  for (const relPath of [
    "scripts/advisor-hook.mjs",
    "scripts/lib/hook-policy.mjs",
    "tests/hook-policy.test.mjs",
  ]) {
    const buf = fs.readFileSync(path.join(REPO_ROOT, relPath));
    assert.equal(
      buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
      false,
      `${relPath} 不得包含 UTF-8 BOM`
    );
    const text = buf.toString("utf8");
    assert.equal(text.includes("\r"), false, `${relPath} 必须使用纯 LF 换行（检测到 CR）`);
  }
});
