#!/usr/bin/env node
/**
 * ask-advisor 一键双宿主（Claude Code / Antigravity）安装与可选 Hook 合并脚本
 * 零第三方依赖 Node.js ESM（>= 18）。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALL_HOSTS = ["antigravity", "claude"];
export const VALID_SCOPES = new Set(["global", "project"]);

const HOOK_MARKER = "advisor-hook.mjs";
const HOOK_PLACEHOLDER = "<ADVISOR_HOOK_SCRIPT>";
const EXAMPLE_MD_REGEX = /(?:\.|-)example\.md$/i;
const PROBE_AGENT_FILENAME = "ask-advisor-probe.md";
const PROBE_AGENT_WARN =
  "WARN 检测到已安装的取证代理 ask-advisor-probe.md；如需继续使用取证模式请加 --with-hooks 重装以同步升级，否则可手动删除该文件";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

/**
 * 计算单个宿主的安装目标路径。
 * @param {string} host
 * @param {"global"|"project"} scope
 * @param {string} homeDir
 * @param {string} projectDir
 */
export function resolveTargets(host, scope, homeDir, projectDir) {
  if (!ALL_HOSTS.includes(host)) {
    throw new Error(`不支持的宿主名称：${host}`);
  }
  if (!VALID_SCOPES.has(scope)) {
    throw new Error(`不支持的 --scope 参数：${scope}`);
  }

  const rawBase = scope === "global" ? homeDir : projectDir;
  if (typeof rawBase !== "string" || rawBase.trim().length === 0) {
    const label = scope === "global" ? "homeDir" : "projectDir";
    throw new Error(`无效的 ${label} 路径：必须为非空字符串。`);
  }
  const base = path.resolve(rawBase);
  const scriptsRoot = path.join(base, ".ask-advisor", "scripts");

  if (host === "antigravity") {
    return {
      host,
      scope,
      scriptsRoot,
      hostDir: scope === "global" ? path.join(base, ".gemini") : path.join(base, ".agents"),
      skillDir:
        scope === "global"
          ? path.join(base, ".gemini", "config", "skills", "ask-advisor")
          : path.join(base, ".agents", "skills", "ask-advisor"),
      agentDir: null,
      hookFile: null,
    };
  }

  return {
    host,
    scope,
    scriptsRoot,
    hostDir: path.join(base, ".claude"),
    skillDir: path.join(base, ".claude", "skills", "ask-advisor"),
    agentDir: path.join(base, ".claude", "agents"),
    hookFile: path.join(base, ".claude", "settings.json"),
  };
}

function describePathConflict(state) {
  return state === "broken-symlink" ? "悬空符号链接" : "非目录文件";
}

/**
 * 探测路径的目录状态：区分有效目录、缺失、非目录占位与悬空符号链接；
 * 对 EACCES/EPERM/ELOOP/EIO/ENOTDIR 等非 ENOENT 异常一律显式抛出，严禁吞错。
 * @param {string} dirPath
 * @param {{ lstatSync: typeof fs.lstatSync, statSync: typeof fs.statSync }} [fsImpl]
 * @returns {"dir" | "missing" | "not-directory" | "broken-symlink"}
 */
export function probeDirState(dirPath, fsImpl = fs) {
  let lstat;
  try {
    lstat = fsImpl.lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return "missing";
    }
    const code = err && err.code ? `${err.code}: ` : "";
    throw new Error(`探测目录状态失败（${dirPath}）：${code}${err?.message || String(err)}`, {
      cause: err,
    });
  }

  if (lstat.isDirectory()) {
    return "dir";
  }

  if (lstat.isSymbolicLink()) {
    let stat;
    try {
      stat = fsImpl.statSync(dirPath);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return "broken-symlink";
      }
      const code = err && err.code ? `${err.code}: ` : "";
      throw new Error(`解析符号链接目标失败（${dirPath}）：${code}${err?.message || String(err)}`, {
        cause: err,
      });
    }
    return stat.isDirectory() ? "dir" : "not-directory";
  }

  return "not-directory";
}

function assertWritableDirChain(dirPath) {
  const abs = path.resolve(dirPath);
  let cur = abs;
  while (true) {
    let state;
    try {
      state = probeDirState(cur);
    } catch (err) {
      // POSIX 下若某祖先是普通文件，对子路径 lstatSync 会抛 ENOTDIR；继续上溯定位精确冲突节点
      if (err && err.cause && err.cause.code === "ENOTDIR") {
        const parent = path.dirname(cur);
        if (parent !== cur) {
          cur = parent;
          continue;
        }
      }
      throw err;
    }
    if (state === "dir") {
      return;
    }
    if (state === "not-directory" || state === "broken-symlink") {
      const detail = cur === abs ? "" : `（阻碍路径 ${abs}）`;
      throw new Error(
        `目标目录冲突：${cur} 已存在且为${describePathConflict(state)}${detail}，请先清理或更换路径。`
      );
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return;
    }
    cur = parent;
  }
}

/**
 * 校验待写入目标文件路径：父目录链不可被非目录/悬空软链占位，文件本身若存在不可为目录或悬空软链。
 * @param {string} filePath
 * @returns {"file" | "missing"}
 */
function assertWritableFilePath(filePath) {
  const abs = path.resolve(filePath);
  assertWritableDirChain(path.dirname(abs));

  let lstat;
  try {
    lstat = fs.lstatSync(abs);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return "missing";
    }
    const code = err && err.code ? `${err.code}: ` : "";
    throw new Error(`探测目标文件状态失败（${abs}）：${code}${err?.message || String(err)}`, {
      cause: err,
    });
  }

  if (lstat.isDirectory()) {
    throw new Error(`目标文件冲突：${abs} 已存在且为目录，无法覆盖写入，请先清理。`);
  }

  if (lstat.isSymbolicLink()) {
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        throw new Error(`目标文件冲突：${abs} 为悬空符号链接，无法写入，请先清理。`);
      }
      const code = err && err.code ? `${err.code}: ` : "";
      throw new Error(`解析目标符号链接失败（${abs}）：${code}${err?.message || String(err)}`, {
        cause: err,
      });
    }
    if (stat.isDirectory()) {
      throw new Error(`目标文件冲突：${abs} 是指向目录的符号链接，无法覆盖写入，请先清理。`);
    }
    if (!stat.isFile()) {
      throw new Error(`目标文件冲突：${abs} 指向非普通文件，无法覆盖写入，请先清理。`);
    }
    return "file";
  }

  if (!lstat.isFile()) {
    throw new Error(`目标文件冲突：${abs} 已存在且为非普通文件，无法覆盖写入，请先清理。`);
  }
  return "file";
}

function assertCopyDirTargets(srcDir, destDir, skipExamples = true) {
  if (isSameResolvedPath(srcDir, destDir)) {
    return;
  }
  assertWritableDirChain(destDir);
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      assertCopyDirTargets(srcPath, destPath, skipExamples);
    } else if (entry.isFile()) {
      if (skipExamples && /(?:\.|-)example\.md$/i.test(entry.name)) {
        continue;
      }
      if (isSameResolvedPath(srcPath, destPath)) {
        continue;
      }
      assertWritableFilePath(destPath);
    }
  }
}

function isSameResolvedPath(a, b) {
  if (!a || !b) {
    return false;
  }
  const absA = path.resolve(a);
  const absB = path.resolve(b);
  try {
    if (fs.existsSync(absA) && fs.existsSync(absB)) {
      const realA = fs.realpathSync(absA);
      const realB = fs.realpathSync(absB);
      return process.platform === "win32"
        ? realA.toLowerCase() === realB.toLowerCase()
        : realA === realB;
    }
  } catch {
    // 回退到逻辑路径比较
  }
  return process.platform === "win32"
    ? absA.toLowerCase() === absB.toLowerCase()
    : absA === absB;
}

/**
 * 安全读取并解析 JSON 对象文件：自动剥离 UTF-8 BOM，解析失败抛出含文件路径的可读错误。
 * @param {string} filePath
 * @returns {object}
 */
export function parseJsonFileSafe(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`读取 JSON 文件失败（${filePath}）：${err.message}`);
  }
  const stripped = raw.replace(/^\uFEFF/, "");
  try {
    const parsed = JSON.parse(stripped);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("顶层 JSON 必须是对象");
    }
    return parsed;
  } catch (err) {
    throw new Error(`解析 JSON 文件失败（${filePath}）：${err.message}`);
  }
}

function replacePlaceholderDeep(value, placeholder, replacement) {
  if (typeof value === "string") {
    return value.replaceAll(placeholder, replacement);
  }
  if (Array.isArray(value)) {
    return value.map((item) => replacePlaceholderDeep(item, placeholder, replacement));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = replacePlaceholderDeep(v, placeholder, replacement);
    }
    return out;
  }
  return value;
}

const UNSAFE_HOOK_PATH_REGEX = /["$`\r\n]/;
const UNSAFE_FRONTMATTER_HOOK_PATH_REGEX = /['%\0]/;

function assertSafeHookScriptPath(hookScriptPath) {
  if (typeof hookScriptPath !== "string" || hookScriptPath.trim().length === 0) {
    throw new Error("无效的 Hook 脚本路径：不能为空。");
  }
  if (UNSAFE_HOOK_PATH_REGEX.test(hookScriptPath)) {
    throw new Error(
      `Hook 安装路径包含不安全字符（禁止包含双引号 "、$、反引号 \` 或换行符，防止 Shell 引号断裂/注入）：${hookScriptPath}`
    );
  }
}

/**
 * 校验写入代理 frontmatter YAML 单引号命令的 Hook 脚本路径，
 * 除基础 Shell 元字符外，额外拒绝单引号 '、% 与空字节 \0。
 * @param {string} hookScriptPath
 */
export function assertSafeFrontmatterHookPath(hookScriptPath) {
  assertSafeHookScriptPath(hookScriptPath);
  if (UNSAFE_FRONTMATTER_HOOK_PATH_REGEX.test(hookScriptPath)) {
    throw new Error(
      `取证代理 frontmatter Hook 路径包含不安全字符（禁止包含单引号 '、% 或 \\0，防止破坏 YAML 单引号字符串与 Windows cmd.exe 双引号内环境变量展开）：${hookScriptPath}`
    );
  }
}

function loadHookTemplate(repoRoot, host, hookScriptPath) {
  const map = {
    claude: "claude-code.hooks.json",
  };
  const fileName = map[host];
  if (!fileName) {
    throw new Error(`不支持为宿主 "${host}" 合并 Hook 配置。`);
  }
  assertSafeHookScriptPath(hookScriptPath);
  const templateFile = path.join(repoRoot, "adapters", "hooks", fileName);
  if (!fs.existsSync(templateFile)) {
    throw new Error(
      `未找到 Hook 模板文件：${templateFile}。如脱离原仓库运行，请通过 --repo-root <仓库根目录> 指定源码路径。`
    );
  }
  const parsed = parseJsonFileSafe(templateFile);
  const normalizedScriptPath = hookScriptPath.replace(/\\/g, "/");
  return replacePlaceholderDeep(parsed, HOOK_PLACEHOLDER, normalizedScriptPath);
}

function containsAdvisorHook(entry) {
  return JSON.stringify(entry).includes(HOOK_MARKER);
}

/**
 * 幂等合并宿主 Hook 配置，保留用户原有其他 Hook 条目。
 * @param {object} existingObj
 * @param {"claude"} host
 * @param {string} hookScriptPath
 * @param {string} [repoRoot]
 * @returns {object}
 */
export function mergeHooksConfig(existingObj, host, hookScriptPath, repoRoot = DEFAULT_REPO_ROOT) {
  const existing =
    existingObj && typeof existingObj === "object" && !Array.isArray(existingObj)
      ? structuredClone(existingObj)
      : {};
  const template = loadHookTemplate(repoRoot, host, hookScriptPath);

  if (host === "claude") {
    const mergedHooks =
      existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
        ? { ...existing.hooks }
        : {};
    // 先遍历全部已有事件键清理历史遗留的 advisor-hook.mjs 条目，保留用户自定义条目与原空数组
    for (const [eventName, currentList] of Object.entries(mergedHooks)) {
      if (!Array.isArray(currentList) || currentList.length === 0) {
        continue;
      }
      const kept = currentList.filter((item) => !containsAdvisorHook(item));
      if (kept.length === 0) {
        delete mergedHooks[eventName];
      } else {
        mergedHooks[eventName] = kept;
      }
    }
    for (const [eventName, entries] of Object.entries(template.hooks)) {
      const currentList = Array.isArray(mergedHooks[eventName]) ? mergedHooks[eventName] : [];
      mergedHooks[eventName] = [...currentList, ...entries];
    }
    return { ...existing, hooks: mergedHooks };
  }

  throw new Error(`不支持为宿主 "${host}" 合并 Hook 配置。`);
}

function copyDirFiltered(srcDir, destDir, dryRun, logLines, skipExamples = true) {
  if (isSameResolvedPath(srcDir, destDir)) {
    return;
  }
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, dryRun, logLines, skipExamples);
    } else if (entry.isFile()) {
      if (skipExamples && /(?:\.|-)example\.md$/i.test(entry.name)) {
        continue;
      }
      if (isSameResolvedPath(srcPath, destPath)) {
        continue;
      }
      logLines.push(`COPY ${destPath}`);
      if (!dryRun) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}

function writeTextFile(filePath, content, dryRun, logLines, backupIfExists = false) {
  if (backupIfExists && fs.existsSync(filePath)) {
    const bakPath = `${filePath}.bak`;
    // 仅首次不存在 .bak 时备份原始用户文件，避免重复运行覆盖原始备份
    if (!fs.existsSync(bakPath)) {
      logLines.push(`BACKUP ${bakPath}`);
      if (!dryRun) {
        fs.copyFileSync(filePath, bakPath);
      }
    }
  }
  logLines.push(`WRITE ${filePath}`);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
  }
}

function copyTemplatedMdDir(srcDir, destDir, placeholder, replacement, dryRun, logLines) {
  if (isSameResolvedPath(srcDir, destDir)) {
    return;
  }
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTemplatedMdDir(srcPath, destPath, placeholder, replacement, dryRun, logLines);
    } else if (entry.isFile()) {
      if (EXAMPLE_MD_REGEX.test(entry.name) || !entry.name.toLowerCase().endsWith(".md")) {
        continue;
      }
      if (isSameResolvedPath(srcPath, destPath)) {
        continue;
      }
      logLines.push(`COPY ${destPath}`);
      if (!dryRun) {
        const raw = fs.readFileSync(srcPath, "utf8");
        const rendered = raw.replaceAll(placeholder, replacement);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, rendered, "utf8");
      }
    }
  }
}

function consumeOptionValue(argv, index, flagName, rejectSingleDash = false) {
  const next = argv[index + 1];
  const looksLikeFlag =
    next === undefined ||
    typeof next !== "string" ||
    next.trim() === "" ||
    next.startsWith("--") ||
    next === "-h" ||
    (rejectSingleDash && next.startsWith("-"));
  if (looksLikeFlag) {
    throw new Error(`参数 ${flagName} 缺少有效的值（收到：${next ?? "<空>"}）。`);
  }
  return next;
}

function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error("runInstall 参数 argv 必须为字符串数组。");
  }
  const opts = {
    host: "all",
    scope: "global",
    withHooks: false,
    force: false,
    dryRun: false,
    homeDir: os.homedir(),
    projectDir: process.cwd(),
    repoRoot: DEFAULT_REPO_ROOT,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--host") {
      opts.host = consumeOptionValue(argv, i, "--host", true);
      i += 1;
    } else if (arg === "--scope") {
      opts.scope = consumeOptionValue(argv, i, "--scope", true);
      i += 1;
    } else if (arg === "--with-hooks") {
      opts.withHooks = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--home") {
      opts.homeDir = consumeOptionValue(argv, i, "--home");
      i += 1;
    } else if (arg === "--project") {
      opts.projectDir = consumeOptionValue(argv, i, "--project");
      i += 1;
    } else if (arg === "--repo-root") {
      opts.repoRoot = consumeOptionValue(argv, i, "--repo-root");
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`未知命令行参数：${arg}`);
    }
  }

  if (!VALID_SCOPES.has(opts.scope)) {
    throw new Error(`无效的 --scope 参数（仅支持 global|project）：${opts.scope}`);
  }
  if (opts.host !== "all" && !ALL_HOSTS.includes(opts.host)) {
    throw new Error(
      `无效的 --host 参数（仅支持 all|antigravity|claude）：${opts.host}`
    );
  }

  return opts;
}

/**
 * 执行双宿主（Claude Code / Antigravity）安装与可选 Hook 合并。
 *
 * 返回与抛错契约：
 * - 正常完成（含 `--help` 与 `--dry-run`）返回 `{ exitCode: 0, logLines }`；
 * - 条件安装未命中任何已存在宿主目录（且未指定 `--force`）时，
 *   不写盘并返回 `{ exitCode: 1, logLines, errorMessage }`；
 * - 参数非法、源码缺失、目标路径被非目录/悬空符号链接占用、JSON 损坏或文件系统/权限异常一律抛出 `Error`。
 *
 * @param {string[]} argv
 * @returns {{ exitCode: number, logLines: string[], errorMessage?: string }}
 */
export function runInstall(argv) {
  const opts = parseCliArgs(argv);
  const logLines = [];

  if (opts.help) {
    logLines.push(
      "用法: node scripts/install.mjs [--host all|antigravity|claude] [--scope global|project] [--with-hooks] [--force] [--dry-run]"
    );
    return { exitCode: 0, logLines };
  }

  const hosts = opts.host === "all" ? ALL_HOSTS : [opts.host];
  const skillsSrcRoot = path.join(opts.repoRoot, "skills");
  const adaptersSrcRoot = path.join(opts.repoRoot, "adapters");
  const skillSrcDir = path.join(skillsSrcRoot, "ask-advisor");
  if (!fs.existsSync(path.join(skillSrcDir, "SKILL.md"))) {
    throw new Error(
      `未在源码目录找到 skills/ask-advisor/SKILL.md：${skillSrcDir}。如脱离原仓库运行，请通过 --repo-root <仓库根目录> 指定源码路径。`
    );
  }

  const scriptsToCopy = [
    ["install.mjs", "install.mjs"],
    ["advisor-hook.mjs", "advisor-hook.mjs"],
    [path.join("lib", "hook-policy.mjs"), path.join("lib", "hook-policy.mjs")],
  ];
  for (const [srcRel] of scriptsToCopy) {
    const srcFile = path.join(opts.repoRoot, "scripts", srcRel);
    if (!fs.existsSync(srcFile)) {
      throw new Error(
        `未在源码目录找到脚本文件：${srcFile}。如脱离原仓库运行，请通过 --repo-root <仓库根目录> 指定源码路径。`
      );
    }
  }

  const candidateTargets = hosts.map((host) =>
    resolveTargets(host, opts.scope, opts.homeDir, opts.projectDir)
  );
  const sampleTarget = candidateTargets[0];
  const installBundleRoot = path.dirname(sampleTarget.scriptsRoot);
  const installedHookScript = path.join(sampleTarget.scriptsRoot, "advisor-hook.mjs");
  const baseDir =
    opts.scope === "global" ? path.resolve(opts.homeDir) : path.resolve(opts.projectDir);
  assertWritableDirChain(baseDir);

  const activeTargetConfigs = [];
  const skippedTargets = [];
  for (const target of candidateTargets) {
    const state = probeDirState(target.hostDir);
    if (state === "dir") {
      activeTargetConfigs.push(target);
    } else if (state === "missing") {
      if (opts.force) {
        activeTargetConfigs.push(target);
      } else {
        skippedTargets.push({ target, reason: "missing" });
        logLines.push(
          `SKIP ${target.host}：未检测到宿主目录 ${target.hostDir}（如需强制创建请追加 --force）。`
        );
      }
    } else if (opts.force || opts.host !== "all") {
      throw new Error(
        `宿主目录冲突（${target.host}）：${target.hostDir} 已存在且为${describePathConflict(state)}，无法安装，请先清理或更换路径。`
      );
    } else {
      skippedTargets.push({ target, reason: state });
      logLines.push(
        `SKIP ${target.host}：目标路径 ${target.hostDir} 已被${describePathConflict(state)}占用，已跳过（请先清理后再安装）。`
      );
    }
  }

  if (activeTargetConfigs.length === 0) {
    const hasMissing = skippedTargets.some((item) => item.reason === "missing");
    const hasConflict = skippedTargets.some((item) => item.reason !== "missing");
    const checkedSummary = skippedTargets
      .map(({ target, reason }) =>
        reason === "missing"
          ? `${target.host}=${target.hostDir}`
          : `${target.host}=${target.hostDir}（${describePathConflict(reason)}）`
      )
      .join(", ");

    let errorMessage;
    if (!hasMissing && hasConflict) {
      errorMessage = `未检测到任何可用宿主目录（已检测路径均被非目录文件或悬空符号链接占用：${checkedSummary}），未写入任何宿主配置，亦未同步 ${installBundleRoot}。请先清理冲突路径后再重试。`;
    } else if (opts.host === "all" && hasConflict) {
      errorMessage = `未检测到任何已安装宿主目录（已检测：${checkedSummary}），未写入任何宿主配置，亦未同步 ${installBundleRoot}。如需为未初始化宿主强制创建，请配合 --host <name> --force 指定非冲突宿主（冲突路径请先清理）。`;
    } else if (opts.host === "all") {
      errorMessage = `未检测到任何已安装宿主目录（已检测：${checkedSummary}），未写入任何宿主配置，亦未同步 ${installBundleRoot}。如需强制创建请追加 --force（也可配合 --host <name> 指定目标宿主）。`;
    } else {
      errorMessage = `未检测到任何已安装宿主目录（已检测：${checkedSummary}），未写入任何宿主配置，亦未同步 ${installBundleRoot}。如需强制创建请追加 --force。`;
    }
    return {
      exitCode: 1,
      logLines,
      errorMessage,
    };
  }

  // 全量预检：在修改任何磁盘文件前校验所有待写目录链、待写目标文件、源目录与待合并 JSON 文件，杜绝半截安装
  assertWritableDirChain(installBundleRoot);
  assertWritableDirChain(sampleTarget.scriptsRoot);
  for (const [srcRel, dstRel] of scriptsToCopy) {
    const srcFile = path.join(opts.repoRoot, "scripts", srcRel);
    const dstFile = path.join(sampleTarget.scriptsRoot, dstRel);
    if (!isSameResolvedPath(srcFile, dstFile)) {
      assertWritableFilePath(dstFile);
    }
  }
  assertCopyDirTargets(skillsSrcRoot, path.join(installBundleRoot, "skills"), false);
  const hasAdaptersSrc = probeDirState(adaptersSrcRoot) === "dir";
  if (hasAdaptersSrc) {
    assertCopyDirTargets(adaptersSrcRoot, path.join(installBundleRoot, "adapters"), false);
  }

  const targets = [];
  const preparedHooks = new Map();
  for (const target of activeTargetConfigs) {
    const { host } = target;
    assertWritableDirChain(target.hostDir);
    assertCopyDirTargets(skillSrcDir, target.skillDir, true);

    let agentsSrcDir = null;
    let hookedAgentsSrcDir = null;
    if (target.agentDir) {
      const adapterDirName = host === "claude" ? "claude-code" : host;
      agentsSrcDir = path.join(adaptersSrcRoot, adapterDirName, "agents");
      if (probeDirState(agentsSrcDir) !== "dir") {
        throw new Error(
          `未在源码目录找到宿主代理模板目录：${agentsSrcDir}。如脱离原仓库运行，请通过 --repo-root <仓库根目录> 指定源码路径。`
        );
      }
      assertCopyDirTargets(agentsSrcDir, target.agentDir, true);
      if (host === "claude" && opts.withHooks) {
        hookedAgentsSrcDir = path.join(adaptersSrcRoot, "claude-code", "agents-hooked");
        if (probeDirState(hookedAgentsSrcDir) !== "dir") {
          throw new Error(
            `未在源码目录找到 Claude Code 取证代理模板目录：${hookedAgentsSrcDir}。如脱离原仓库运行，请通过 --repo-root <仓库根目录> 指定源码路径。`
          );
        }
        assertSafeFrontmatterHookPath(installedHookScript);
        assertCopyDirTargets(hookedAgentsSrcDir, target.agentDir, true);
      }
    }
    if (opts.withHooks && target.hookFile) {
      const hookFileState = assertWritableFilePath(target.hookFile);
      if (hookFileState === "file") {
        const bakPath = `${target.hookFile}.bak`;
        if (probeDirState(bakPath) === "broken-symlink") {
          throw new Error(`目标文件冲突：备份路径 ${bakPath} 为悬空符号链接，请先清理。`);
        }
      }
      const existing = hookFileState === "file" ? parseJsonFileSafe(target.hookFile) : {};
      const merged = mergeHooksConfig(existing, host, installedHookScript, opts.repoRoot);
      preparedHooks.set(host, merged);
    }
    targets.push({ host, target, agentsSrcDir, hookedAgentsSrcDir });
  }

  // 同步辅助脚本与完整 skills/、adapters/ 资产至 <base>/.ask-advisor/，支持脱离原仓库独立补装与 --with-hooks
  for (const [srcRel, dstRel] of scriptsToCopy) {
    const srcFile = path.join(opts.repoRoot, "scripts", srcRel);
    const dstFile = path.join(sampleTarget.scriptsRoot, dstRel);
    if (isSameResolvedPath(srcFile, dstFile)) {
      continue;
    }
    logLines.push(`COPY ${dstFile}`);
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(dstFile), { recursive: true });
      fs.copyFileSync(srcFile, dstFile);
    }
  }
  copyDirFiltered(
    skillsSrcRoot,
    path.join(installBundleRoot, "skills"),
    opts.dryRun,
    logLines,
    false
  );
  if (hasAdaptersSrc) {
    copyDirFiltered(
      adaptersSrcRoot,
      path.join(installBundleRoot, "adapters"),
      opts.dryRun,
      logLines,
      false
    );
  }

  const normalizedInstalledHookScript = installedHookScript.replace(/\\/g, "/");
  for (const { host, target, agentsSrcDir, hookedAgentsSrcDir } of targets) {
    copyDirFiltered(skillSrcDir, target.skillDir, opts.dryRun, logLines, true);

    if (target.agentDir && agentsSrcDir) {
      copyDirFiltered(agentsSrcDir, target.agentDir, opts.dryRun, logLines, true);
    }

    if (host === "claude" && target.agentDir) {
      if (opts.withHooks && hookedAgentsSrcDir) {
        copyTemplatedMdDir(
          hookedAgentsSrcDir,
          target.agentDir,
          HOOK_PLACEHOLDER,
          normalizedInstalledHookScript,
          opts.dryRun,
          logLines
        );
      } else if (!opts.withHooks) {
        const existingProbeAgent = path.join(target.agentDir, PROBE_AGENT_FILENAME);
        if (fs.existsSync(existingProbeAgent)) {
          logLines.push(PROBE_AGENT_WARN);
        }
      }
    }

    if (opts.withHooks) {
      if (!target.hookFile) {
        logLines.push("SKIP antigravity：Antigravity 无需伪 Hook，已跳过。");
      } else {
        const merged = preparedHooks.get(host);
        const existingHookRaw = fs.existsSync(target.hookFile)
          ? fs.readFileSync(target.hookFile, "utf8")
          : "";
        const hookEol = existingHookRaw.includes("\r\n") ? "\r\n" : "\n";
        const serializedHook = JSON.stringify(merged, null, 2).replace(/\n/g, hookEol) + hookEol;
        writeTextFile(target.hookFile, serializedHook, opts.dryRun, logLines, true);
      }
    }
  }

  const installedHosts = targets.map((item) => item.host);
  const skippedSummary =
    skippedTargets.length > 0
      ? `, skipped=${skippedTargets.map((item) => item.target.host).join(",")}`
      : "";
  const forceSummary = opts.force ? ", force=true" : "";
  logLines.push(
    `完成：已${opts.dryRun ? "演练（未落盘）" : "安装"} ask-advisor（hosts=${installedHosts.join(",")}${skippedSummary}, scope=${opts.scope}, withHooks=${opts.withHooks}${forceSummary}）。`
  );
  return { exitCode: 0, logLines };
}

const isDirectRun = isSameResolvedPath(process.argv[1], __filename);

if (isDirectRun) {
  try {
    const res = runInstall(process.argv.slice(2));
    for (const line of res.logLines) {
      process.stdout.write(`${line}\n`);
    }
    if (res.errorMessage) {
      process.stderr.write(`[ask-advisor install] 失败：${res.errorMessage}\n`);
    }
    process.exit(res.exitCode);
  } catch (err) {
    process.stderr.write(`[ask-advisor install] 失败：${err.message}\n`);
    process.exit(1);
  }
}
