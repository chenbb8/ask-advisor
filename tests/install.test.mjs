import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertSafeFrontmatterHookPath,
  mergeHooksConfig,
  parseJsonFileSafe,
  probeDirState,
  resolveTargets,
  runInstall,
} from "../scripts/install.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_SCRIPT = path.resolve(__dirname, "../scripts/install.mjs");

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [options.script || INSTALL_SCRIPT, ...args], {
    encoding: "utf8",
    cwd: options.cwd,
  });
}

test("全局安装（--host all --with-hooks）：双宿主目录均存在时路径完整、拷贝 lib 依赖、保留原有 Hook 并生成 .bak", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-home-"));
  const tmpProj = path.join(tmpHome, "workspace");
  fs.mkdirSync(tmpProj, { recursive: true });
  try {
    // 预置双宿主根目录（模拟本机已安装双宿主）以及已有 Claude settings.json
    fs.mkdirSync(path.join(tmpHome, ".gemini"), { recursive: true });

    const claudeSettings = path.join(tmpHome, ".claude", "settings.json");
    const originalClaudeRaw = JSON.stringify({
      theme: "dark",
      hooks: {
        PreToolUse: [{ matcher: "Custom", hooks: [{ type: "command", command: "echo keep-me" }] }],
      },
    });
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, originalClaudeRaw, "utf8");

    const res = runCli([
      "--host",
      "all",
      "--scope",
      "global",
      "--with-hooks",
      "--home",
      tmpHome,
      "--project",
      tmpProj,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Antigravity 无需伪 Hook/);

    // 双宿主 SKILL.md + references
    for (const host of ["antigravity", "claude"]) {
      const t = resolveTargets(host, "global", tmpHome, tmpProj);
      assert.equal(fs.existsSync(path.join(t.skillDir, "SKILL.md")), true);
      assert.equal(fs.existsSync(path.join(t.skillDir, "references", "host-adapters.md")), true);
    }

    // 共享脚本、skills/ 与 adapters/ 完整同步至 .ask-advisor/
    assert.equal(fs.existsSync(path.join(tmpHome, ".ask-advisor", "scripts", "install.mjs")), true);
    assert.equal(
      fs.existsSync(path.join(tmpHome, ".ask-advisor", "scripts", "advisor-hook.mjs")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(tmpHome, ".ask-advisor", "scripts", "lib", "hook-policy.mjs")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(tmpHome, ".ask-advisor", "skills", "ask-advisor", "SKILL.md")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(tmpHome, ".ask-advisor", "adapters", "hooks", "claude-code.hooks.json")),
      true
    );

    // 仅安装正式只读/零工具代理与取证代理
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "agents", "ask-advisor.md")), true);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "agents", "ask-advisor-probe.md")), true);

    // Hook 备份与保留原有用户条目，且幂等重跑不重复追加、不覆写首次 .bak
    assert.equal(fs.existsSync(`${claudeSettings}.bak`), true);
    assert.equal(fs.readFileSync(`${claudeSettings}.bak`, "utf8"), originalClaudeRaw);
    const mergedClaude = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    assert.equal(mergedClaude.theme, "dark");
    assert.equal(mergedClaude.hooks.PreToolUse.length, 2);
    assert.equal(mergedClaude.hooks.PostToolUseFailure.length, 1);

    // 再次安装验证幂等不重复追加，且首次 .bak 内容绝对不被覆写
    const res2 = runCli([
      "--host",
      "claude",
      "--scope",
      "global",
      "--with-hooks",
      "--home",
      tmpHome,
      "--project",
      tmpProj,
    ]);
    assert.equal(res2.status, 0);
    const mergedClaude2 = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
    assert.equal(mergedClaude2.hooks.PreToolUse.length, 2);
    assert.equal(fs.readFileSync(`${claudeSettings}.bak`, "utf8"), originalClaudeRaw);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("脱离原仓库独立运行：从 ~/.ask-advisor/scripts/install.mjs 补装宿主与 --with-hooks，缺失源码提示 --repo-root", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-standalone-"));
  try {
    fs.mkdirSync(path.join(tmpHome, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, ".gemini"), { recursive: true });

    // 1. 先从仓库仅安装 antigravity
    const first = runCli(["--host", "antigravity", "--home", tmpHome]);
    assert.equal(first.status, 0, first.stderr);

    // 2. 脱离原仓库（cwd 设在 tmpHome），直接调用 ~/.ask-advisor/scripts/install.mjs 补装 claude + hooks
    const installedCli = path.join(tmpHome, ".ask-advisor", "scripts", "install.mjs");
    const second = runCli(["--host", "claude", "--with-hooks", "--home", tmpHome], {
      script: installedCli,
      cwd: tmpHome,
    });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(
      fs.existsSync(path.join(tmpHome, ".claude", "skills", "ask-advisor", "SKILL.md")),
      true
    );
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "agents", "ask-advisor.md")), true);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "agents", "ask-advisor-probe.md")), true);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "settings.json")), true);

    // 3. 若缺失 skills/ 源码，报错中明确提示 --repo-root
    fs.rmSync(path.join(tmpHome, ".ask-advisor", "skills"), { recursive: true, force: true });
    const missing = runCli(["--host", "claude", "--home", tmpHome], {
      script: installedCli,
      cwd: tmpHome,
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /--repo-root/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("BOM 与损坏 JSON 预检：UTF-8 BOM 无损合并；任一配置损坏报错带路径且不产生半截安装", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-json-guard-"));
  const tmpProj = path.join(tmpHome, "proj");
  fs.mkdirSync(tmpProj, { recursive: true });
  try {
    // 1. UTF-8 BOM 的 Claude settings.json 正常解析并合并
    const claudeSettings = path.join(tmpHome, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, '\uFEFF{"theme":"light"}', "utf8");
    const bomParsed = parseJsonFileSafe(claudeSettings);
    assert.equal(bomParsed.theme, "light");

    const okBom = runCli(["--host", "claude", "--with-hooks", "--home", tmpHome, "--project", tmpProj]);
    assert.equal(okBom.status, 0, okBom.stderr);
    assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).theme, "light");

    // 2. 全量预检：Claude settings.json 损坏时，--host all --with-hooks 应提前中止，不写已存在的 antigravity
    const freshHome = path.join(tmpHome, "fresh-home");
    fs.mkdirSync(path.join(freshHome, ".gemini"), { recursive: true });
    const brokenClaude = path.join(freshHome, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(brokenClaude), { recursive: true });
    fs.writeFileSync(brokenClaude, "{broken-json", "utf8");

    const failed = runCli([
      "--host",
      "all",
      "--with-hooks",
      "--home",
      freshHome,
      "--project",
      tmpProj,
    ]);
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr.includes(brokenClaude), `stderr 应包含损坏文件路径：${failed.stderr}`);
    assert.equal(
      fs.existsSync(path.join(freshHome, ".gemini", "config", "skills", "ask-advisor", "SKILL.md")),
      false,
      "预检失败时不应产生半截安装"
    );
    assert.equal(fs.existsSync(path.join(freshHome, ".ask-advisor")), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("按宿主目录存在性条件安装（全局）：空目录退出 1 不建 .ask-advisor；仅装已存在宿主；普通文件不误判；--force 强制创建", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-detect-"));
  const tmpProj = path.join(tmpHome, "proj");
  fs.mkdirSync(tmpProj, { recursive: true });
  try {
    // 校验 resolveTargets 的全局与项目级 hostDir 映射
    assert.equal(
      resolveTargets("antigravity", "global", tmpHome, tmpProj).hostDir,
      path.join(tmpHome, ".gemini")
    );
    assert.equal(
      resolveTargets("antigravity", "project", tmpHome, tmpProj).hostDir,
      path.join(tmpProj, ".agents")
    );
    assert.equal(
      resolveTargets("claude", "global", tmpHome, tmpProj).hostDir,
      path.join(tmpHome, ".claude")
    );
    assert.equal(
      resolveTargets("claude", "project", tmpHome, tmpProj).hostDir,
      path.join(tmpProj, ".claude")
    );

    // 1. 空白 HOME 下运行 --host all --with-hooks：返回 1，不建任何宿主目录与 .ask-advisor
    const emptyAll = runCli([
      "--host",
      "all",
      "--with-hooks",
      "--home",
      tmpHome,
      "--project",
      tmpProj,
    ]);
    assert.equal(emptyAll.status, 1);
    assert.match(emptyAll.stderr, /未检测到任何已安装宿主目录/);
    assert.match(emptyAll.stderr, /--force/);
    assert.ok(emptyAll.stderr.includes(path.join(tmpHome, ".gemini")));
    assert.ok(emptyAll.stderr.includes(path.join(tmpHome, ".claude")));
    assert.equal(fs.existsSync(path.join(tmpHome, ".ask-advisor")), false);
    assert.equal(fs.existsSync(path.join(tmpHome, ".gemini")), false);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude")), false);

    // 2. 空白 HOME 下显式指定单宿主（无 --force）：同样返回 1、不创建目录、不重复提示 --host <name>
    const emptySingle = runCli(["--host", "claude", "--home", tmpHome, "--project", tmpProj]);
    assert.equal(emptySingle.status, 1);
    assert.match(emptySingle.stderr, /--force/);
    assert.doesNotMatch(emptySingle.stderr, /--host <name>/);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude")), false);
    assert.equal(fs.existsSync(path.join(tmpHome, ".ask-advisor")), false);

    // 3. 仅存在 .gemini 且 .claude 为同名普通文件而非目录：跳过 .claude（不提示 --force），仅装 antigravity
    fs.mkdirSync(path.join(tmpHome, ".gemini"), { recursive: true });
    const claudeFilePath = path.join(tmpHome, ".claude");
    fs.writeFileSync(claudeFilePath, "not-a-directory", "utf8");

    const partialFile = runCli([
      "--host",
      "all",
      "--with-hooks",
      "--home",
      tmpHome,
      "--project",
      tmpProj,
    ]);
    assert.equal(partialFile.status, 0, partialFile.stderr);
    const claudeSkipLine = partialFile.stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith("SKIP claude："));
    assert.ok(claudeSkipLine, `应输出 claude 跳过说明：${partialFile.stdout}`);
    assert.match(claudeSkipLine, /非目录文件占用/);
    assert.doesNotMatch(claudeSkipLine, /--force/);
    assert.match(partialFile.stdout, /hosts=antigravity, skipped=claude/);
    assert.equal(
      fs.existsSync(path.join(tmpHome, ".gemini", "config", "skills", "ask-advisor", "SKILL.md")),
      true
    );
    assert.equal(fs.statSync(claudeFilePath).isFile(), true);
    assert.equal(fs.readFileSync(claudeFilePath, "utf8"), "not-a-directory");

    // 4. 移除普通文件占位后缺失 .claude：--host all 跳过缺失宿主；追加 --force 可强制创建并安装
    fs.rmSync(claudeFilePath, { force: true });
    const partialMissing = runCli(["--host", "all", "--home", tmpHome, "--project", tmpProj]);
    assert.equal(partialMissing.status, 0, partialMissing.stderr);
    assert.match(partialMissing.stdout, /SKIP claude：未检测到宿主目录/);
    assert.equal(fs.existsSync(claudeFilePath), false);

    const forced = runCli([
      "--host",
      "claude",
      "--with-hooks",
      "--force",
      "--home",
      tmpHome,
      "--project",
      tmpProj,
    ]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stdout, /force=true/);
    assert.equal(
      fs.existsSync(path.join(tmpHome, ".claude", "skills", "ask-advisor", "SKILL.md")),
      true
    );
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "agents", "ask-advisor.md")), true);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "settings.json")), true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("项目级安装（--scope project）、目录检测与 --force / --dry-run 零落盘", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-proj-"));
  const homeDir = path.join(tmpRoot, "home");
  const projDir = path.join(tmpRoot, "proj");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  try {
    // 1. 空白项目无 --force：即使 --dry-run 也返回 1 且零落盘
    const dryEmpty = runCli([
      "--host",
      "all",
      "--scope",
      "project",
      "--with-hooks",
      "--dry-run",
      "--home",
      homeDir,
      "--project",
      projDir,
    ]);
    assert.equal(dryEmpty.status, 1);
    assert.match(dryEmpty.stderr, /--force/);
    assert.deepEqual(fs.readdirSync(projDir), []);

    // 2. 空白项目追加 --force --dry-run：返回 0 且零落盘
    const dryForced = runCli([
      "--host",
      "all",
      "--scope",
      "project",
      "--with-hooks",
      "--force",
      "--dry-run",
      "--home",
      homeDir,
      "--project",
      projDir,
    ]);
    assert.equal(dryForced.status, 0, dryForced.stderr);
    assert.deepEqual(fs.readdirSync(projDir), []);

    // 3. 空白项目不带 --force 真实运行单宿主：返回 1 且不建目录
    const missingProj = runCli([
      "--host",
      "antigravity",
      "--scope",
      "project",
      "--home",
      homeDir,
      "--project",
      projDir,
    ]);
    assert.equal(missingProj.status, 1);
    assert.deepEqual(fs.readdirSync(projDir), []);

    // 4. 仅预建 .agents 后跑 --host all --scope project：只装 antigravity，不创建其他宿主目录
    fs.mkdirSync(path.join(projDir, ".agents"), { recursive: true });
    const partialProj = runCli([
      "--host",
      "all",
      "--scope",
      "project",
      "--home",
      homeDir,
      "--project",
      projDir,
    ]);
    assert.equal(partialProj.status, 0, partialProj.stderr);
    assert.equal(
      fs.existsSync(path.join(projDir, ".agents", "skills", "ask-advisor", "SKILL.md")),
      true
    );
    assert.equal(fs.existsSync(path.join(projDir, ".claude")), false);

    // 5. 追加 --force 为项目内尚不存在的 claude 强制安装
    const forcedProj = runCli([
      "--host",
      "claude",
      "--scope",
      "project",
      "--force",
      "--home",
      homeDir,
      "--project",
      projDir,
    ]);
    assert.equal(forcedProj.status, 0, forcedProj.stderr);
    assert.equal(
      fs.existsSync(path.join(projDir, ".claude", "skills", "ask-advisor", "SKILL.md")),
      true
    );
    assert.equal(fs.existsSync(path.join(projDir, ".claude", "agents", "ask-advisor.md")), true);

    // 6. 参数缺值绝不能吞掉后续 --dry-run
    const swallowHome = runCli(["--home", "--dry-run"], { cwd: projDir });
    assert.equal(swallowHome.status, 1);
    assert.match(swallowHome.stderr, /缺少有效的值/);
    assert.equal(fs.existsSync(path.join(projDir, "--dry-run")), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("mergeHooksConfig：非法宿主抛出显式错误；防御式拒绝含引号或 Shell 元字符的 Hook 安装路径", () => {
  assert.throws(() => mergeHooksConfig({}, "antigravity", "/tmp/hook.mjs"), /不支持/);

  // 含双引号、$、反引号或换行的不安全路径必须被拒绝，杜绝 Shell 引号断裂与命令注入
  for (const unsafePath of [
    '/tmp/my"quote/advisor-hook.mjs',
    "/tmp/$HOME/advisor-hook.mjs",
    "/tmp/`id`/advisor-hook.mjs",
    "/tmp/line1\nline2/advisor-hook.mjs",
  ]) {
    assert.throws(
      () => mergeHooksConfig({}, "claude", unsafePath),
      /不安全字符/,
      `应拒绝不安全 Hook 路径：${unsafePath}`
    );
  }

  // 合法的带空格普通路径应正常替换且生成合法 JSON
  const safePath = "C:\\Users\\Alice Smith\\.ask-advisor\\scripts\\advisor-hook.mjs";
  const merged = mergeHooksConfig({}, "claude", safePath);
  const reparsed = JSON.parse(JSON.stringify(merged));
  assert.ok(
    reparsed.hooks.PreToolUse[0].hooks[0].command.includes(
      "C:/Users/Alice Smith/.ask-advisor/scripts/advisor-hook.mjs"
    )
  );
});

test("mergeHooksConfig 升级：旧版仅 Bash 的顾问 Hook 被替换为含 PowerShell 的新条目且不重复，保留用户其他 Hook", () => {
  const hookPath = "/home/u/.ask-advisor/scripts/advisor-hook.mjs";
  const oldCmd = `node "${hookPath}" --host claude --event post-failure`;
  const userEntry = { matcher: "Bash", hooks: [{ type: "command", command: "echo user" }] };
  const existing = {
    hooks: {
      PostToolUseFailure: [
        userEntry,
        { matcher: "Bash", hooks: [{ type: "command", command: oldCmd, timeout: 10 }] },
      ],
    },
  };
  const merged = mergeHooksConfig(existing, "claude", hookPath);
  const list = merged.hooks.PostToolUseFailure;
  const advisorEntries = list.filter((e) => JSON.stringify(e).includes("advisor-hook.mjs"));
  assert.equal(advisorEntries.length, 1);
  assert.equal(advisorEntries[0].matcher, "Bash|PowerShell");
  assert.deepEqual(list[0], userEntry);
  assert.match(merged.hooks.PreToolUse[0].matcher, /\bPowerShell\b/);
  assert.equal(merged.hooks.PostToolUse[0].matcher, "Bash|PowerShell");
});

test("全量路径预检原子性：--force / --dry-run 遇非目录占位与已存在宿主子路径冲突零半截安装", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-preflight-"));
  try {
    // 1. .gemini 为目录、.claude 为同名普通文件：--host all --force（含 --dry-run）与单宿主 --host claude 均提前中止，零半截安装
    const homeForce = path.join(tmpRoot, "home-force");
    fs.mkdirSync(path.join(homeForce, ".gemini"), { recursive: true });
    fs.writeFileSync(path.join(homeForce, ".claude"), "occupied-file", "utf8");

    const dryForce = runCli(["--host", "all", "--with-hooks", "--force", "--dry-run", "--home", homeForce]);
    assert.equal(dryForce.status, 1);
    assert.match(dryForce.stderr, /宿主目录冲突/);
    assert.doesNotMatch(dryForce.stderr, /--force/);

    const realForce = runCli(["--host", "all", "--with-hooks", "--force", "--home", homeForce]);
    assert.equal(realForce.status, 1);
    assert.match(realForce.stderr, /宿主目录冲突/);
    assert.equal(fs.existsSync(path.join(homeForce, ".ask-advisor")), false, "冲突中止时不应创建 .ask-advisor");
    assert.equal(
      fs.existsSync(path.join(homeForce, ".gemini", "config", "skills", "ask-advisor", "SKILL.md")),
      false,
      "冲突中止时不应半截写入 .gemini"
    );

    // 显式单宿主（无论是否带 --force）遇非目录占位直接报错，且不建议 --force
    for (const extra of [[], ["--force"]]) {
      const singleConflict = runCli(["--host", "claude", ...extra, "--home", homeForce]);
      assert.equal(singleConflict.status, 1);
      assert.match(singleConflict.stderr, /宿主目录冲突/);
      assert.doesNotMatch(singleConflict.stderr, /--force/);
      assert.equal(fs.existsSync(path.join(homeForce, ".ask-advisor")), false);
    }

    // 2. 双宿主路径全部被普通文件占用时（无 --force），返回 1 且绝不提示 --force
    const homeAllConflict = path.join(tmpRoot, "home-all-conflict");
    fs.mkdirSync(homeAllConflict, { recursive: true });
    for (const name of [".gemini", ".claude"]) {
      fs.writeFileSync(path.join(homeAllConflict, name), "file", "utf8");
    }
    const allConflictRes = runCli(["--host", "all", "--home", homeAllConflict]);
    assert.equal(allConflictRes.status, 1);
    assert.doesNotMatch(allConflictRes.stderr, /--force/);
    assert.match(allConflictRes.stderr, /亦未同步/);
    assert.equal(fs.existsSync(path.join(homeAllConflict, ".ask-advisor")), false);

    // 3. --home 指向普通文件时直接报目标目录冲突
    const fileAsHome = path.join(tmpRoot, "home-is-file");
    fs.writeFileSync(fileAsHome, "not-a-dir", "utf8");
    const badBase = runCli(["--host", "all", "--home", fileAsHome]);
    assert.equal(badBase.status, 1);
    assert.match(badBase.stderr, /目标目录冲突/);

    // 4. 无需 --force：已存在宿主下子路径冲突（.claude/skills 为普通文件）→ 真实与 --dry-run 均提前中止，零半截安装
    const homeSubConflict = path.join(tmpRoot, "home-sub-conflict");
    fs.mkdirSync(path.join(homeSubConflict, ".gemini"), { recursive: true });
    fs.mkdirSync(path.join(homeSubConflict, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(homeSubConflict, ".claude", "skills"), "not-a-dir", "utf8");

    for (const extra of [["--dry-run"], []]) {
      const subRes = runCli(["--host", "all", "--with-hooks", ...extra, "--home", homeSubConflict]);
      assert.equal(subRes.status, 1);
      assert.match(subRes.stderr, /目标目录冲突/);
      assert.equal(fs.existsSync(path.join(homeSubConflict, ".ask-advisor")), false);
      assert.equal(
        fs.existsSync(path.join(homeSubConflict, ".gemini", "config", "skills", "ask-advisor", "SKILL.md")),
        false
      );
    }

    // 5. 无需 --force：hookFile（.claude/settings.json）被同名目录占用 → 提前中止，零半截安装
    const homeHookDir = path.join(tmpRoot, "home-hook-dir");
    fs.mkdirSync(path.join(homeHookDir, ".gemini"), { recursive: true });
    fs.mkdirSync(path.join(homeHookDir, ".claude", "settings.json"), { recursive: true });

    for (const extra of [["--dry-run"], []]) {
      const hookDirRes = runCli(["--host", "all", "--with-hooks", ...extra, "--home", homeHookDir]);
      assert.equal(hookDirRes.status, 1);
      assert.match(hookDirRes.stderr, /目标文件冲突/);
      assert.equal(fs.existsSync(path.join(homeHookDir, ".ask-advisor")), false);
      assert.equal(
        fs.existsSync(path.join(homeHookDir, ".gemini", "config", "skills", "ask-advisor", "SKILL.md")),
        false
      );
    }

    // 6. 无需 --force：目标拷贝文件（SKILL.md）被同名目录占用，或 .ask-advisor 被普通文件占用 → 零半截安装
    const homeSkillFileDir = path.join(tmpRoot, "home-skill-file-dir");
    fs.mkdirSync(path.join(homeSkillFileDir, ".gemini"), { recursive: true });
    fs.mkdirSync(path.join(homeSkillFileDir, ".claude", "skills", "ask-advisor", "SKILL.md"), {
      recursive: true,
    });
    const skillDirClash = runCli(["--host", "all", "--home", homeSkillFileDir]);
    assert.equal(skillDirClash.status, 1);
    assert.match(skillDirClash.stderr, /目标文件冲突/);
    assert.equal(fs.existsSync(path.join(homeSkillFileDir, ".ask-advisor")), false);

    const homeBundleFile = path.join(tmpRoot, "home-bundle-file");
    fs.mkdirSync(path.join(homeBundleFile, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(homeBundleFile, ".ask-advisor"), "file", "utf8");
    const bundleClash = runCli(["--host", "claude", "--home", homeBundleFile]);
    assert.equal(bundleClash.status, 1);
    assert.match(bundleClash.stderr, /目标目录冲突/);
    assert.equal(
      fs.existsSync(path.join(homeBundleFile, ".claude", "skills", "ask-advisor", "SKILL.md")),
      false
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("符号链接边界与 probeDirState 非 ENOENT 异常可观测性", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-symlink-"));
  try {
    // 1. 真实文件系统的基本三态探测
    const realDir = path.join(tmpRoot, "real-dir");
    const realFile = path.join(tmpRoot, "real-file");
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(realFile, "content", "utf8");
    assert.equal(probeDirState(realDir), "dir");
    assert.equal(probeDirState(realFile), "not-directory");
    assert.equal(probeDirState(path.join(tmpRoot, "does-not-exist")), "missing");

    // 2. 注入 stub 验证符号链接三态与非 ENOENT 异常（EACCES/EPERM/ELOOP/EIO）绝不静默吞错
    const mkStat = (isDir, isSym) => ({
      isDirectory: () => isDir,
      isSymbolicLink: () => isSym,
    });
    const mkErr = (code, msg) => Object.assign(new Error(msg), { code });

    assert.equal(
      probeDirState("/fake/sym-dir", {
        lstatSync: () => mkStat(false, true),
        statSync: () => mkStat(true, false),
      }),
      "dir"
    );
    assert.equal(
      probeDirState("/fake/sym-file", {
        lstatSync: () => mkStat(false, true),
        statSync: () => mkStat(false, false),
      }),
      "not-directory"
    );
    assert.equal(
      probeDirState("/fake/sym-broken", {
        lstatSync: () => mkStat(false, true),
        statSync: () => {
          throw mkErr("ENOENT", "no such file");
        },
      }),
      "broken-symlink"
    );

    for (const code of ["EACCES", "EPERM", "EIO", "ENOTDIR"]) {
      assert.throws(
        () =>
          probeDirState("/restricted/.claude", {
            lstatSync: () => {
              throw mkErr(code, "blocked");
            },
            statSync: () => mkStat(true, false),
          }),
        (err) => err.message.includes("/restricted/.claude") && err.message.includes(code),
        `lstatSync 遇 ${code} 必须显式报错且包含路径与错误码`
      );
    }

    assert.throws(
      () =>
        probeDirState("/loop/.claude", {
          lstatSync: () => mkStat(false, true),
          statSync: () => {
            throw mkErr("ELOOP", "too many symbolic links");
          },
        }),
      (err) => err.message.includes("/loop/.claude") && err.message.includes("ELOOP")
    );

    // 3. 真实符号链接/Windows junction 端到端集成（受限于无权限的受控沙箱时仅在 EPERM/EACCES 时跳过真软链子段）
    const linkHome = path.join(tmpRoot, "link-home");
    const targetDotClaude = path.join(tmpRoot, "dotfiles-claude");
    const missingTarget = path.join(tmpRoot, "deleted-target");
    fs.mkdirSync(linkHome, { recursive: true });
    fs.mkdirSync(targetDotClaude, { recursive: true });
    fs.mkdirSync(missingTarget, { recursive: true });

    let canLinkDir = true;
    const claudeLink = path.join(linkHome, ".claude");
    const geminiBrokenLink = path.join(linkHome, ".gemini");
    try {
      const dirLinkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(targetDotClaude, claudeLink, dirLinkType);
      fs.symlinkSync(missingTarget, geminiBrokenLink, dirLinkType);
      fs.rmSync(missingTarget, { recursive: true, force: true });
    } catch (err) {
      if (err && (err.code === "EPERM" || err.code === "EACCES")) {
        canLinkDir = false;
      } else {
        throw err;
      }
    }

    if (canLinkDir) {
      assert.equal(probeDirState(claudeLink), "dir");
      assert.equal(probeDirState(geminiBrokenLink), "broken-symlink");

      // 无 --force：有效目录软链/junction 正常安装，悬空软链跳过且不建议 --force
      const symRes = runCli(["--host", "all", "--home", linkHome]);
      assert.equal(symRes.status, 0, symRes.stderr);
      assert.equal(
        fs.existsSync(path.join(targetDotClaude, "skills", "ask-advisor", "SKILL.md")),
        true
      );
      const geminiSkipLine = symRes.stdout
        .split(/\r?\n/)
        .find((line) => line.startsWith("SKIP antigravity："));
      assert.ok(geminiSkipLine);
      assert.match(geminiSkipLine, /悬空符号链接/);
      assert.doesNotMatch(geminiSkipLine, /--force/);

      // 带 --force 或单宿主指向悬空软链：预检直接报错，不建议 --force
      const brokenForce = runCli(["--host", "antigravity", "--force", "--home", linkHome]);
      assert.equal(brokenForce.status, 1);
      assert.match(brokenForce.stderr, /悬空符号链接/);
      assert.doesNotMatch(brokenForce.stderr, /--force/);
    }

    // 尝试创建文件级符号链接测试（指向普通文件与悬空 hookFile 软链）
    const fileLinkHome = path.join(tmpRoot, "file-link-home");
    fs.mkdirSync(path.join(fileLinkHome, ".claude"), { recursive: true });
    let canLinkFile = true;
    const geminiFileLink = path.join(fileLinkHome, ".gemini");
    const brokenHookLink = path.join(fileLinkHome, ".claude", "settings.json");
    try {
      fs.symlinkSync(realFile, geminiFileLink, "file");
      fs.symlinkSync(path.join(tmpRoot, "missing-settings.json"), brokenHookLink, "file");
    } catch (err) {
      if (err && (err.code === "EPERM" || err.code === "EACCES")) {
        canLinkFile = false;
      } else {
        throw err;
      }
    }
    if (canLinkFile) {
      assert.equal(probeDirState(geminiFileLink), "not-directory");
      const symFileHost = runCli(["--host", "antigravity", "--force", "--home", fileLinkHome]);
      assert.equal(symFileHost.status, 1);
      assert.match(symFileHost.stderr, /宿主目录冲突/);

      // 悬空 hookFile 软链必须在预检阶段即拦截（解决 existsSync 返回 false 漏检漏洞）
      const brokenHookRes = runCli(["--host", "claude", "--with-hooks", "--home", fileLinkHome]);
      assert.equal(brokenHookRes.status, 1);
      assert.match(brokenHookRes.stderr, /悬空符号链接/);
      assert.equal(fs.existsSync(path.join(fileLinkHome, ".ask-advisor")), false);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("跨 scope 隔离、仅 .gemini + --with-hooks、参数防御与 runInstall 直接调用契约", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-contract-"));
  const homeWithClaude = path.join(tmpRoot, "home-with-claude");
  const emptyProj = path.join(tmpRoot, "empty-proj");
  const emptyHome = path.join(tmpRoot, "empty-home");
  const projWithClaude = path.join(tmpRoot, "proj-with-claude");
  const onlyGeminiHome = path.join(tmpRoot, "only-gemini");
  fs.mkdirSync(path.join(homeWithClaude, ".claude"), { recursive: true });
  fs.mkdirSync(emptyProj, { recursive: true });
  fs.mkdirSync(emptyHome, { recursive: true });
  fs.mkdirSync(path.join(projWithClaude, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(onlyGeminiHome, ".gemini"), { recursive: true });
  try {
    // 1. 跨 scope 隔离反证：全局有 .claude 但项目为空 → --scope project 必须返回 1 且零落盘
    const projIsolated = runCli([
      "--host",
      "all",
      "--scope",
      "project",
      "--home",
      homeWithClaude,
      "--project",
      emptyProj,
    ]);
    assert.equal(projIsolated.status, 1);
    assert.deepEqual(fs.readdirSync(emptyProj), []);

    // 反向隔离：项目有 .claude 但全局为空 → --scope global 必须返回 1 且零落盘
    const globalIsolated = runCli([
      "--host",
      "all",
      "--scope",
      "global",
      "--home",
      emptyHome,
      "--project",
      projWithClaude,
    ]);
    assert.equal(globalIsolated.status, 1);
    assert.deepEqual(fs.readdirSync(emptyHome), []);

    // 2. 仅 .gemini 单宿主 + --with-hooks：安装 antigravity 与 .ask-advisor/，日志提示无需伪 Hook
    const onlyGemini = runCli(["--host", "all", "--with-hooks", "--home", onlyGeminiHome]);
    assert.equal(onlyGemini.status, 0, onlyGemini.stderr);
    assert.match(onlyGemini.stdout, /Antigravity 无需伪 Hook/);
    assert.match(onlyGemini.stdout, /hosts=antigravity, skipped=claude/);
    assert.equal(
      fs.existsSync(path.join(onlyGeminiHome, ".gemini", "config", "skills", "ask-advisor", "SKILL.md")),
      true
    );
    assert.equal(fs.existsSync(path.join(onlyGeminiHome, ".ask-advisor", "scripts", "install.mjs")), true);
    assert.equal(fs.existsSync(path.join(onlyGeminiHome, ".claude")), false);

    // 3. 空串/纯空白路径拒收，--help 单行且含 --force，--home --force 防吞值
    assert.throws(() => resolveTargets("claude", "global", "", emptyProj), /无效的 homeDir/);
    assert.throws(() => resolveTargets("claude", "global", "   ", emptyProj), /无效的 homeDir/);
    assert.throws(() => resolveTargets("claude", "project", homeWithClaude, ""), /无效的 projectDir/);
    assert.throws(() => resolveTargets("claude", "project", homeWithClaude, "  \t "), /无效的 projectDir/);

    const blankHomeCli = runCli(["--host", "all", "--home", "   "]);
    assert.equal(blankHomeCli.status, 1);
    assert.match(blankHomeCli.stderr, /缺少有效的值/);

    const swallowForce = runCli(["--home", "--force"], { cwd: emptyHome });
    assert.equal(swallowForce.status, 1);
    assert.match(swallowForce.stderr, /缺少有效的值/);
    assert.equal(fs.existsSync(path.join(emptyHome, "--force")), false);

    const helpCli = runCli(["--help"]);
    assert.equal(helpCli.status, 0);
    const helpLines = helpCli.stdout.trim().split(/\r?\n/);
    assert.equal(helpLines.length, 1);
    assert.match(helpLines[0], /--force/);
    assert.match(helpLines[0], /all\|antigravity\|claude/);

    // 4. 直接调用导出函数 runInstall() 契约校验与非法参数拒收
    const helpDirect = runInstall(["--help"]);
    assert.equal(helpDirect.exitCode, 0);
    assert.equal(helpDirect.errorMessage, undefined);
    assert.equal(helpDirect.logLines.length, 1);

    const zeroHitDirect = runInstall(["--host", "all", "--home", emptyHome]);
    assert.equal(zeroHitDirect.exitCode, 1);
    assert.equal(typeof zeroHitDirect.errorMessage, "string");
    assert.match(zeroHitDirect.errorMessage, /亦未同步/);
    assert.match(zeroHitDirect.errorMessage, /--force/);

    const okDirect = runInstall(["--host", "claude", "--home", homeWithClaude, "--dry-run"]);
    assert.equal(okDirect.exitCode, 0);
    assert.equal(okDirect.errorMessage, undefined);
    assert.ok(okDirect.logLines.some((l) => l.includes("hosts=claude")));

    assert.throws(() => runInstall(["--host", "unsupported"]), /无效的 --host 参数/);
    assert.throws(() => runInstall(["--unknown-flag"]), /未知命令行参数/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Claude 取证代理条件安装：--with-hooks 替换占位符并保持模板行尾；无 --with-hooks 不安装且已有时保留并 WARN；--dry-run 零落盘", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-probe-install-"));
  const expectedWarn =
    "WARN 检测到已安装的取证代理 ask-advisor-probe.md；如需继续使用取证模式请加 --with-hooks 重装以同步升级，否则可手动删除该文件";
  try {
    fs.mkdirSync(path.join(tmpHome, ".claude"), { recursive: true });
    const probeAgentPath = path.join(tmpHome, ".claude", "agents", "ask-advisor-probe.md");
    const expectedHookScript = path
      .join(tmpHome, ".ask-advisor", "scripts", "advisor-hook.mjs")
      .replace(/\\/g, "/");

    // 1. --with-hooks --dry-run：输出 COPY 行但零落盘
    const dryWithHooks = runCli([
      "--host",
      "claude",
      "--with-hooks",
      "--dry-run",
      "--home",
      tmpHome,
    ]);
    assert.equal(dryWithHooks.status, 0, dryWithHooks.stderr);
    assert.equal(
      dryWithHooks.stdout.split(/\r?\n/).includes(`COPY ${probeAgentPath}`),
      true,
      `dry-run 应包含取证代理 COPY 行：${dryWithHooks.stdout}`
    );
    assert.equal(fs.existsSync(probeAgentPath), false);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "settings.json")), false);
    assert.equal(fs.existsSync(path.join(tmpHome, ".ask-advisor")), false);

    // 2. 不带 --with-hooks --dry-run：无取证代理 COPY 行、无 WARN、零落盘
    const dryNoHooks = runCli(["--host", "claude", "--dry-run", "--home", tmpHome]);
    assert.equal(dryNoHooks.status, 0, dryNoHooks.stderr);
    assert.equal(dryNoHooks.stdout.split(/\r?\n/).includes(`COPY ${probeAgentPath}`), false);
    assert.equal(dryNoHooks.stdout.includes(expectedWarn), false);
    assert.equal(fs.existsSync(probeAgentPath), false);
    assert.equal(fs.existsSync(path.join(tmpHome, ".ask-advisor")), false);

    // 3. 不带 --with-hooks 真实安装：仅装零工具代理，不装 ask-advisor-probe.md 且无 WARN
    const realNoHooks = runCli(["--host", "claude", "--home", tmpHome]);
    assert.equal(realNoHooks.status, 0, realNoHooks.stderr);
    assert.equal(fs.existsSync(path.join(tmpHome, ".claude", "agents", "ask-advisor.md")), true);
    assert.equal(fs.existsSync(probeAgentPath), false);
    assert.equal(realNoHooks.stdout.includes(expectedWarn), false);

    // 4. --host claude --with-hooks 真实安装：生成 ask-advisor-probe.md，无占位符、含正斜杠实际路径且无 BOM/混用行尾并与源模板一致
    const realWithHooks = runCli(["--host", "claude", "--with-hooks", "--home", tmpHome]);
    assert.equal(realWithHooks.status, 0, realWithHooks.stderr);
    assert.equal(fs.existsSync(probeAgentPath), true);
    const probeBuf = fs.readFileSync(probeAgentPath);
    assert.equal(
      probeBuf.length >= 3 && probeBuf[0] === 0xef && probeBuf[1] === 0xbb && probeBuf[2] === 0xbf,
      false,
      "写入的 ask-advisor-probe.md 不应包含 UTF-8 BOM"
    );
    const probeText = probeBuf.toString("utf8");
    assert.equal(probeText.includes("<ADVISOR_HOOK_SCRIPT>"), false);
    assert.equal(probeText.includes(`'node "${expectedHookScript}" --host claude --event pre'`), true);
    assert.equal(
      probeText.includes(`'node "${expectedHookScript}" --host claude --event post-read'`),
      true
    );
    assert.equal(
      probeText.includes(`'node "${expectedHookScript}" --host claude --event subagent-stop'`),
      true
    );
    const probeHasCrlf = probeText.includes("\r\n");
    const probeHasLoneLf = /(^|[^\r])\n/.test(probeText);
    assert.equal(probeHasCrlf && probeHasLoneLf, false, "写入的 ask-advisor-probe.md 不能混用 CRLF 与孤立 LF");
    const srcProbeTemplate = fs.readFileSync(
      path.resolve(__dirname, "../adapters/claude-code/agents-hooked/ask-advisor-probe.md"),
      "utf8"
    );
    assert.equal(
      probeHasCrlf,
      srcProbeTemplate.includes("\r\n"),
      "写入的 ask-advisor-probe.md 行尾风格应与源模板一致"
    );

    // 5. 已有 ask-advisor-probe.md 时不带 --with-hooks 重装（--dry-run 与真实均验证）：不删除不改写，输出精确 WARN
    const sentinel = `${probeText}\r\n<!-- keep-existing -->\r\n`;
    fs.writeFileSync(probeAgentPath, sentinel, "utf8");

    for (const extra of [["--dry-run"], []]) {
      const warnRes = runCli(["--host", "claude", ...extra, "--home", tmpHome]);
      assert.equal(warnRes.status, 0, warnRes.stderr);
      const lines = warnRes.stdout.split(/\r?\n/);
      assert.equal(lines.includes(expectedWarn), true, `应输出精确 WARN 行：${warnRes.stdout}`);
      assert.equal(lines.includes(`COPY ${probeAgentPath}`), false);
      assert.equal(fs.existsSync(probeAgentPath), true);
      assert.equal(fs.readFileSync(probeAgentPath, "utf8"), sentinel);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("assertSafeFrontmatterHookPath 与 --with-hooks 含单引号/% 路径预检拒收（零半截安装）", () => {
  // 直接调用单测：放行常规含空格路径，拒绝 '、%、\0 及基础不安全字符
  assert.doesNotThrow(() =>
    assertSafeFrontmatterHookPath("C:\\Users\\Alice Smith\\.ask-advisor\\scripts\\advisor-hook.mjs")
  );
  for (const badPath of [
    "/tmp/o'brien/.ask-advisor/scripts/advisor-hook.mjs",
    "C:\\Users\\a%TEMP%b\\.ask-advisor\\scripts\\advisor-hook.mjs",
    "/tmp/null\0byte/advisor-hook.mjs",
  ]) {
    assert.throws(
      () => assertSafeFrontmatterHookPath(badPath),
      /不安全字符/,
      `应拒绝 frontmatter 不安全路径：${JSON.stringify(badPath)}`
    );
  }
  assert.throws(() => assertSafeFrontmatterHookPath('/tmp/a"b/advisor-hook.mjs'), /不安全字符/);
  assert.throws(() => assertSafeFrontmatterHookPath(""), /不能为空/);

  // 端到端预检：含 ' 与 % 的 --home 在 --host claude --with-hooks 下被拒且零半截安装
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-fm-path-"));
  try {
    for (const dirName of ["home'quote", "home%ENV%dir"]) {
      const badHome = path.join(tmpRoot, dirName);
      fs.mkdirSync(path.join(badHome, ".claude"), { recursive: true });
      for (const extra of [["--dry-run"], []]) {
        const res = runCli(["--host", "claude", "--with-hooks", ...extra, "--home", badHome]);
        assert.equal(res.status, 1, `路径 ${dirName} 应被拒收`);
        assert.match(res.stderr, /不安全字符/);
        assert.equal(fs.existsSync(path.join(badHome, ".ask-advisor")), false, "预检失败严禁半截安装 .ask-advisor");
        assert.equal(fs.existsSync(path.join(badHome, ".claude", "skills")), false, "预检失败严禁半截写入 skills");
        assert.equal(fs.existsSync(path.join(badHome, ".claude", "agents")), false, "预检失败严禁半截写入 agents");
        assert.equal(fs.existsSync(path.join(badHome, ".claude", "settings.json")), false);
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("mergeHooksConfig（Claude）全事件清理模板外旧条目、保留用户自定义与原空数组并保持二次幂等", () => {
  const hookPath = "/home/u/.ask-advisor/scripts/advisor-hook.mjs";
  const legacyStopEntry = {
    hooks: [{ type: "command", command: `node "${hookPath}" --host claude --event subagent-stop` }],
  };
  const legacyStartEntry = {
    matcher: "ask-advisor",
    hooks: [{ type: "command", command: `node "${hookPath}" --host claude --event subagent-start` }],
  };
  const userStartEntry = {
    matcher: "CustomAgent",
    hooks: [{ type: "command", command: "echo keep-subagent-start" }],
  };
  const legacyPostEntry = {
    matcher: "Read",
    hooks: [{ type: "command", command: `node "${hookPath}" --host claude --event post-read` }],
  };
  const userPostEntry = {
    matcher: "Write",
    hooks: [{ type: "command", command: "echo keep-post" }],
  };
  const existing = {
    theme: "dark",
    hooks: {
      SubagentStop: [legacyStopEntry],
      SubagentStart: [userStartEntry, legacyStartEntry],
      PostToolUse: [userPostEntry, legacyPostEntry],
      Notification: [],
    },
  };

  const merged1 = mergeHooksConfig(existing, "claude", hookPath);
  assert.equal(merged1.theme, "dark");
  assert.equal("SubagentStop" in merged1.hooks, false, "过滤后变空的模板外旧事件键应被删除");
  assert.deepEqual(merged1.hooks.SubagentStart, [userStartEntry], "应保留模板外事件中的用户自定义条目");
  assert.deepEqual(merged1.hooks.Notification, [], "原本为空数组的事件键应原样保留");

  const postAdvisorEntries = merged1.hooks.PostToolUse.filter((e) =>
    JSON.stringify(e).includes("advisor-hook.mjs")
  );
  assert.equal(postAdvisorEntries.length, 1);
  assert.equal(postAdvisorEntries[0].matcher, "Bash|PowerShell");
  assert.deepEqual(merged1.hooks.PostToolUse[0], userPostEntry);

  // 二次安装严格幂等
  const merged2 = mergeHooksConfig(merged1, "claude", hookPath);
  assert.deepEqual(merged2, merged1);
});

test("Claude settings.json 行尾保留：已有 LF 保纯 LF、已有 CRLF 保纯 CRLF、新建写纯 LF", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-settings-eol-"));
  try {
    // 1. 已有纯 LF settings.json -> 安装后保持纯 LF
    const lfHome = path.join(tmpRoot, "lf-home");
    const lfSettings = path.join(lfHome, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(lfSettings), { recursive: true });
    fs.writeFileSync(lfSettings, '{\n  "theme": "dark"\n}\n', "utf8");

    const lfRes = runCli(["--host", "claude", "--with-hooks", "--home", lfHome]);
    assert.equal(lfRes.status, 0, lfRes.stderr);
    const lfBuf = fs.readFileSync(lfSettings);
    assert.equal(lfBuf.includes(0x0d), false, "已有纯 LF settings.json 安装后不应引入 CR");
    assert.equal(
      lfBuf.length >= 3 && lfBuf[0] === 0xef && lfBuf[1] === 0xbb && lfBuf[2] === 0xbf,
      false,
      "已有纯 LF settings.json 安装后不应包含 UTF-8 BOM"
    );
    const lfText = lfBuf.toString("utf8");
    assert.equal(lfText.endsWith("\n"), true);
    assert.equal(JSON.parse(lfText).theme, "dark");

    // 2. 已有纯 CRLF settings.json -> 安装后保持纯 CRLF（不能混用孤立 LF）
    const crlfHome = path.join(tmpRoot, "crlf-home");
    const crlfSettings = path.join(crlfHome, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(crlfSettings), { recursive: true });
    fs.writeFileSync(crlfSettings, '{\r\n  "theme": "light"\r\n}\r\n', "utf8");

    const crlfRes = runCli(["--host", "claude", "--with-hooks", "--home", crlfHome]);
    assert.equal(crlfRes.status, 0, crlfRes.stderr);
    const crlfBuf = fs.readFileSync(crlfSettings);
    assert.equal(
      crlfBuf.length >= 3 && crlfBuf[0] === 0xef && crlfBuf[1] === 0xbb && crlfBuf[2] === 0xbf,
      false,
      "已有纯 CRLF settings.json 安装后不应包含 UTF-8 BOM"
    );
    const crlfText = crlfBuf.toString("utf8");
    assert.equal(crlfText.includes("\r\n"), true, "已有纯 CRLF settings.json 安装后应保留 CRLF");
    assert.equal(/(^|[^\r])\n/.test(crlfText), false, "已有纯 CRLF settings.json 安装后不能混入孤立 LF");
    assert.equal(crlfText.endsWith("\r\n"), true);
    assert.equal(JSON.parse(crlfText).theme, "light");

    // 3. 新建 settings.json -> 写入纯 LF
    const newHome = path.join(tmpRoot, "new-home");
    fs.mkdirSync(path.join(newHome, ".claude"), { recursive: true });
    const newSettings = path.join(newHome, ".claude", "settings.json");

    const newRes = runCli(["--host", "claude", "--with-hooks", "--home", newHome]);
    assert.equal(newRes.status, 0, newRes.stderr);
    const newBuf = fs.readFileSync(newSettings);
    assert.equal(newBuf.includes(0x0d), false, "新建 settings.json 必须写入纯 LF");
    assert.equal(
      newBuf.length >= 3 && newBuf[0] === 0xef && newBuf[1] === 0xbb && newBuf[2] === 0xbf,
      false,
      "新建 settings.json 不应包含 UTF-8 BOM"
    );
    const newText = newBuf.toString("utf8");
    assert.equal(newText.endsWith("\n"), true);
    assert.ok(JSON.parse(newText).hooks);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
