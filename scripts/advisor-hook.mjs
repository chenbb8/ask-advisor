#!/usr/bin/env node
/**
 * ask-advisor Claude Code 可选轻量 Hook 入口
 * 仅负责 CLI 参数解析、双链状态持久化、取证账本并发锁与 Claude Code stdin/stdout/exitCode 协议映射；
 * 核心判定全部委托给 ./lib/hook-policy.mjs。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADVISOR_TARGET_REGEX,
  FALLBACK_MATCH_TTL_MS,
  LANE_QUOTA_UNIT_COST,
  LEDGER_RETENTION_MS,
  PROBE_AGENT_NAME,
  PROBE_HANDBACK_HINT,
  PROBE_MAX_SINGLE_READ_BYTES,
  STATE_TTL_MS,
  USAGE_READ_RETRY_COUNT,
  USAGE_READ_RETRY_DELAY_MS,
  estimateLedgerCostUsd,
  evaluatePostToolUse,
  evaluatePreToolUse,
  evaluateProbeDispatch,
  evaluateProbeToolCall,
  formatProbeBudgetNotice,
  isPathWithinRoots,
  isProbeAgent,
  isProbePassthroughTool,
  judgeProbeVerification,
  normalizeComparablePath,
  normalizeLanes,
  resolveProbeQuotaState,
  resolveProbeTarget,
  resolveReadableRoots,
  summarizeLedger,
  summarizeProbeAgent,
  utf8BytesOfStrings,
} from "./lib/hook-policy.mjs";

const __filename = fileURLToPath(import.meta.url);
const SUPPORTED_HOSTS = new Set(["claude"]);
const SUPPORTED_EVENTS = new Set([
  "pre",
  "post",
  "post-failure",
  "post-read",
  "subagent-stop",
]);
const CLAUDE_SUBAGENT_TOOL_NAMES = new Set(["agent", "task"]);
const EXEC_TOOL_NAMES = new Set(["bash", "powershell", "shell", "run_command"]);
const EDIT_TOOL_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "delete",
  "edit_file",
  "write_file",
]);
const SESSION_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const LANES_ARG_REGEX = /^[1-3]$/;
const LEDGER_DIR_NAME = "ledger";
const FALLBACK_LEDGER_FILENAME = "fallback.jsonl";
const LEDGER_FILE_EXT = ".jsonl";
const LEDGER_LOCK_STALE_MS = 2000;
const LEDGER_LOCK_RETRY_MS = 25;
const LEDGER_LOCK_MAX_ATTEMPTS = 20;
const FALLBACK_CONTROL_TYPES = new Set(["verify", "clear", "lanes", "burst"]);
const FALLBACK_REQUIRE_CWD_HASH_TYPES = new Set(["clear", "lanes", "burst"]);
const PRUNE_LEDGER_FILE_REGEX = /\.jsonl(?:\.lock(?:\.dead\.[^/\\]+)?|\.corrupt\.[^/\\]+)?$/i;
const PRUNE_STATE_FILE_REGEX =
  /^[0-9a-f]{16}(?:\.[0-9a-f]{12})?\.json(?:\.\d+\.\d+\.[0-9a-f]{1,8}\.tmp)?$/i;
const RECORD_TYPE_ORDER = Object.freeze({
  activate: 0,
  clear: 1,
  lanes: 2,
  burst: 3,
  dispatch: 4,
  tool: 5,
  read: 6,
  usage: 7,
  verify: 8,
});
const HOOK_SCRIPT_BASENAME = "advisor-hook.mjs";
const HOOK_SCRIPT_PLACEHOLDER = "<ADVISOR_HOOK_SCRIPT>";
const REQUIRED_PROBE_EVENTS = Object.freeze(["pre", "post-read", "subagent-stop"]);
const USAGE_TOKEN_FIELDS = Object.freeze([
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
]);
const MAX_SYMLINK_HOPS = 40;
const BYTES_PER_KB = 1024;
const USD_FRACTION_DIGITS = 4;
const STDIN_FD = 0;
const EXIT_ALLOW = 0;
const EXIT_CLI_ERROR = 1;
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function defaultStateDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".ask-advisor", "state");
}

function sleepSync(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return;
  }
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function resolveCanonicalPath(inputPath) {
  const resolved = path.resolve(inputPath || process.cwd());
  const missingParts = [];
  let cur = resolved;
  let symlinkHops = 0;

  while (true) {
    try {
      const canonical = fs.realpathSync.native(cur);
      return missingParts.length > 0 ? path.join(canonical, ...missingParts) : canonical;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      // 悬空软链/目录联接时展开其目标，防止指向根外不存在路径被误判为根内
      let linkStat = null;
      try {
        linkStat = fs.lstatSync(cur);
      } catch (lstatErr) {
        if (lstatErr?.code !== "ENOENT") {
          throw lstatErr;
        }
      }
      if (linkStat && linkStat.isSymbolicLink()) {
        symlinkHops += 1;
        if (symlinkHops > MAX_SYMLINK_HOPS) {
          const loopErr = new Error(`符号链接层级过深（超过 ${MAX_SYMLINK_HOPS} 层）：${resolved}`);
          loopErr.code = "ELOOP";
          throw loopErr;
        }
        const linkTarget = fs.readlinkSync(cur);
        cur = path.resolve(path.dirname(cur), linkTarget);
        continue;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return missingParts.length > 0 ? path.join(cur, ...missingParts) : cur;
      }
      missingParts.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function computeCwdHash(cwd) {
  const canonical = resolveCanonicalPath(cwd);
  const normalizedCwd = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  return crypto.createHash("sha256").update(normalizedCwd).digest("hex").slice(0, 16);
}

function computeAncestorCwdHashes(cwd) {
  const hashes = new Set();
  let current = resolveCanonicalPath(cwd);
  while (current) {
    hashes.add(computeCwdHash(current));
    const parent = path.dirname(current);
    if (!parent || parent === current) {
      break;
    }
    current = parent;
  }
  return hashes;
}

function resolveEffectiveProjectRoot(rawCwd) {
  const trimmedCwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
  const envProjectDir = (process.env.CLAUDE_PROJECT_DIR || "").trim();
  if (!trimmedCwd) {
    return envProjectDir || process.cwd();
  }
  if (!envProjectDir) {
    return trimmedCwd;
  }
  try {
    const canonicalCwd = resolveCanonicalPath(trimmedCwd);
    const canonicalEnv = resolveCanonicalPath(envProjectDir);
    if (isPathWithinRoots(canonicalCwd, [canonicalEnv])) {
      return envProjectDir;
    }
  } catch {
    // 路径规范化失败时保守保留显式传入路径
  }
  return trimmedCwd;
}

function computeEffectiveAncestorHashes(cwd) {
  const effectiveRoot = resolveEffectiveProjectRoot(cwd);
  const hashes = computeAncestorCwdHashes(cwd || effectiveRoot);
  for (const h of computeAncestorCwdHashes(effectiveRoot)) {
    hashes.add(h);
  }
  return hashes;
}

function extractValidSessionId(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  return SESSION_ID_REGEX.test(trimmed) ? trimmed : "";
}

function getSessionStateFilePath(stateDir, cwd, sessionId = "") {
  const cwdHash = computeCwdHash(cwd);
  const validSid = extractValidSessionId(sessionId);
  if (validSid) {
    const sidHash12 = crypto.createHash("sha256").update(validSid).digest("hex").slice(0, 12);
    return path.join(stateDir, `${cwdHash}.${sidHash12}.json`);
  }
  return path.join(stateDir, `${cwdHash}.json`);
}

function emptyState() {
  return {
    active: false,
    consecutiveFailures: 0,
    lastErrorSig: "",
    lastCommandSig: "",
    updatedAt: null,
    activatedAt: null,
    expired: false,
  };
}

function readState(stateFile) {
  try {
    if (!fs.existsSync(stateFile)) {
      return emptyState();
    }
    const raw = fs.readFileSync(stateFile, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    return {
      active: Boolean(parsed.active),
      consecutiveFailures: Number.isInteger(parsed.consecutiveFailures)
        ? parsed.consecutiveFailures
        : 0,
      lastErrorSig: typeof parsed.lastErrorSig === "string" ? parsed.lastErrorSig : "",
      lastCommandSig: typeof parsed.lastCommandSig === "string" ? parsed.lastCommandSig : "",
      updatedAt:
        typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : null,
      activatedAt:
        typeof parsed.activatedAt === "number" && Number.isFinite(parsed.activatedAt)
          ? parsed.activatedAt
          : null,
      expired: Boolean(parsed.expired),
    };
  } catch (err) {
    process.stderr.write(`[ask-advisor] 读取状态文件失败，已按默认空状态继续：${err.message}\n`);
    return emptyState();
  }
}

function isStateActiveAndFresh(state, now = Date.now()) {
  if (!state || !state.active) {
    return false;
  }
  if (typeof state.updatedAt === "number" && Number.isFinite(state.updatedAt)) {
    return now - state.updatedAt <= STATE_TTL_MS;
  }
  return true;
}

function expireStaleStateFile(stateFile, now) {
  try {
    writeStateAtomic(stateFile, {
      active: false,
      consecutiveFailures: 0,
      lastErrorSig: "",
      lastCommandSig: "",
      updatedAt: now,
      activatedAt: null,
      expired: true,
    });
  } catch (err) {
    process.stderr.write(`[ask-advisor] 清理过期 Hook 状态文件失败：${err.message}\n`);
  }
}

function walkStateChain(stateDir, canonicalStart, now, sidForPath, stopOnExplicitInactive) {
  let current = canonicalStart;
  while (current) {
    const candidateFile = getSessionStateFilePath(stateDir, current, sidForPath);
    if (fs.existsSync(candidateFile)) {
      const candidateState = readState(candidateFile);
      if (candidateState.active) {
        if (isStateActiveAndFresh(candidateState, now)) {
          return { kind: "active", stateFile: candidateFile, prevState: candidateState };
        }
        expireStaleStateFile(candidateFile, now);
      } else if (stopOnExplicitInactive && candidateState.expired !== true) {
        return { kind: "explicit-inactive", stateFile: candidateFile, prevState: candidateState };
      }
    }
    const parent = path.dirname(current);
    if (!parent || parent === current) {
      break;
    }
    current = parent;
  }
  return { kind: "none", stateFile: null, prevState: emptyState() };
}

function resolveActiveStateTarget(stateDir, cwd, now = Date.now(), sessionId = "") {
  const canonicalStart = resolveCanonicalPath(cwd);
  const validSid = extractValidSessionId(sessionId);

  if (validSid) {
    const isolated = walkStateChain(stateDir, canonicalStart, now, validSid, true);
    if (isolated.kind === "active") {
      return { stateFile: isolated.stateFile, prevState: isolated.prevState };
    }
    if (isolated.kind === "explicit-inactive") {
      return {
        stateFile: getSessionStateFilePath(stateDir, canonicalStart, validSid),
        prevState: emptyState(),
      };
    }
  }

  const shared = walkStateChain(stateDir, canonicalStart, now, "", false);
  if (shared.kind === "active") {
    return { stateFile: shared.stateFile, prevState: shared.prevState };
  }

  return {
    stateFile: getSessionStateFilePath(stateDir, canonicalStart, validSid),
    prevState: emptyState(),
  };
}

function deactivateWorkspaceAndAncestors(stateDir, cwd, sessionId = "") {
  const now = Date.now();
  const validSid = extractValidSessionId(sessionId);
  const inactiveState = {
    active: false,
    consecutiveFailures: 0,
    lastErrorSig: "",
    lastCommandSig: "",
    updatedAt: now,
    activatedAt: null,
    expired: false,
  };
  let current = resolveCanonicalPath(cwd);
  const primaryFile = getSessionStateFilePath(stateDir, current, validSid);
  writeStateAtomic(primaryFile, inactiveState);

  let dir = path.dirname(current);
  while (dir && dir !== current) {
    const candidateFile = getSessionStateFilePath(stateDir, dir, validSid);
    if (fs.existsSync(candidateFile)) {
      const candidateState = readState(candidateFile);
      if (candidateState.active) {
        writeStateAtomic(candidateFile, inactiveState);
      }
    }
    current = dir;
    dir = path.dirname(current);
  }
}

function writeStateAtomic(stateFile, state) {
  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  const tmpFile = `${stateFile}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2) + "\n", "utf8");
    fs.renameSync(tmpFile, stateFile);
  } catch (err) {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // 忽略清理异常，保留原始错误抛出
    }
    throw err;
  }
}

// ---------- 账本 I/O（K9、R1 无锁单行 JSONL 追加） ----------

function ledgerDirPath(stateDir) {
  return path.join(stateDir, LEDGER_DIR_NAME);
}

function ledgerFilePath(stateDir, sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID_REGEX.test(sessionId)) {
    const label = typeof sessionId === "string" ? sessionId || "<空>" : "<非字符串>";
    throw new Error(`非法 session_id（仅允许 1~128 位字母、数字、下划线或连字符）：${label}`);
  }
  return path.join(ledgerDirPath(stateDir), `${sessionId}${LEDGER_FILE_EXT}`);
}

function fallbackLedgerFilePath(stateDir) {
  return path.join(ledgerDirPath(stateDir), FALLBACK_LEDGER_FILENAME);
}

function appendLedger(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
}

function readLedger(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  const stripped = raw.replace(/^\uFEFF/, "");
  const lines = stripped.split(/\r?\n/);
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.length === 0) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(`账本 JSONL 第 ${i + 1} 行解析失败（${file}）：${err.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`账本 JSONL 第 ${i + 1} 行不是 JSON 对象（${file}）`);
    }
    records.push(parsed);
  }
  return records;
}

function isTransientLockErr(err) {
  return err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
}

function createBusyLockError(lockPath, detail) {
  const err = new Error(`取证账本锁获取超时（${lockPath}）：${detail}`);
  err.code = "PROBE_LEDGER_BUSY";
  return err;
}

function releaseLockFileSafe(lockPath, expectedToken = "", fsApi = fs) {
  for (let i = 0; i < 2; i += 1) {
    try {
      if (expectedToken) {
        const current = fsApi.readFileSync(lockPath, "utf8");
        if (current !== expectedToken) {
          return;
        }
      }
      fsApi.rmSync(lockPath, { force: true });
      return;
    } catch (err) {
      if (err?.code === "ENOENT") {
        return;
      }
      if (isTransientLockErr(err) && i === 0) {
        sleepSync(LEDGER_LOCK_RETRY_MS);
        continue;
      }
      return;
    }
  }
}

function restoreLockFromDeadFile(deadPath, lockPath, deadContent, fsApi = fs) {
  let restored = false;
  try {
    fsApi.linkSync(deadPath, lockPath);
    restored = true;
  } catch (linkErr) {
    if (linkErr?.code === "EEXIST") {
      // 并发进程已抢先创建新锁，绝不覆盖，仅清理墓碑
      restored = false;
    } else {
      // 非 EEXIST 平台错误（如 FAT32/exFAT/网络盘 EPERM/EXDEV/ENOTSUP/ENOSYS/EACCES）：
      // 兜底以 O_EXCL ("wx") 原子回写，遇 EEXIST 绝不覆盖，禁止回退 renameSync
      let contentToWrite = deadContent;
      if (contentToWrite === null) {
        try {
          contentToWrite = fsApi.readFileSync(deadPath, "utf8");
        } catch {
          contentToWrite = null;
        }
      }
      if (contentToWrite !== null) {
        try {
          const fd = fsApi.openSync(lockPath, "wx");
          try {
            fsApi.writeFileSync(fd, contentToWrite, "utf8");
          } finally {
            fsApi.closeSync(fd);
          }
          restored = true;
        } catch {
          // 遇 EEXIST 或其他 I/O 异常不覆盖现有锁，交由上层按 fail-closed 抛 PROBE_LEDGER_BUSY
        }
      }
    }
  }
  try {
    fsApi.rmSync(deadPath, { force: true });
  } catch {
    // 忽略清理异常，保留上层 PROBE_LEDGER_BUSY
  }
  return restored;
}

function withLedgerLock(ledgerFile, fn, fsApi = fs) {
  const lockPath = `${ledgerFile}.lock`;
  const lockDir = path.dirname(lockPath);
  fsApi.mkdirSync(lockDir, { recursive: true });
  const token = JSON.stringify({
    pid: process.pid,
    ts: Date.now(),
    nonce: crypto.randomBytes(8).toString("hex"),
  });

  let acquired = false;
  for (let attempt = 0; attempt <= LEDGER_LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const fd = fsApi.openSync(lockPath, "wx");
      try {
        fsApi.writeFileSync(fd, token, "utf8");
      } finally {
        fsApi.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (isTransientLockErr(err)) {
        if (attempt < LEDGER_LOCK_MAX_ATTEMPTS) {
          sleepSync(LEDGER_LOCK_RETRY_MS);
          continue;
        }
        throw createBusyLockError(lockPath, err.code);
      }
      if (err?.code !== "EEXIST") {
        throw err;
      }

      let stat;
      try {
        stat = fsApi.statSync(lockPath);
      } catch (statErr) {
        if (statErr?.code === "ENOENT") {
          continue;
        }
        if (isTransientLockErr(statErr) && attempt < LEDGER_LOCK_MAX_ATTEMPTS) {
          sleepSync(LEDGER_LOCK_RETRY_MS);
          continue;
        }
        throw statErr;
      }

      if (Date.now() - stat.mtimeMs > LEDGER_LOCK_STALE_MS) {
        let staleContent = null;
        try {
          staleContent = fsApi.readFileSync(lockPath, "utf8");
        } catch {
          staleContent = null;
        }
        const isZeroByteStale = staleContent === "" && stat.size === 0;
        if (staleContent === null || (staleContent === "" && !isZeroByteStale)) {
          if (attempt < LEDGER_LOCK_MAX_ATTEMPTS) {
            sleepSync(LEDGER_LOCK_RETRY_MS);
            continue;
          }
          throw createBusyLockError(lockPath, "陈旧锁内容不可读，按 fail-closed 拒绝");
        }
        const deadPath = `${lockPath}.dead.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString("hex")}`;
        try {
          fsApi.renameSync(lockPath, deadPath);
        } catch (renErr) {
          if (renErr?.code === "ENOENT") {
            continue;
          }
          if (isTransientLockErr(renErr)) {
            if (attempt < LEDGER_LOCK_MAX_ATTEMPTS) {
              sleepSync(LEDGER_LOCK_RETRY_MS);
              continue;
            }
            throw createBusyLockError(lockPath, renErr.code);
          }
          throw renErr;
        }
        let deadContent = null;
        try {
          deadContent = fsApi.readFileSync(deadPath, "utf8");
        } catch {
          deadContent = null;
        }
        if (deadContent === null || deadContent !== staleContent) {
          restoreLockFromDeadFile(deadPath, lockPath, deadContent, fsApi);
          throw createBusyLockError(lockPath, "陈旧锁回收期间检测到并发新锁，按 fail-closed 拒绝");
        }
        try {
          fsApi.rmSync(deadPath, { force: true });
        } catch {
          // 忽略 Windows 索引器/杀软导致的墓碑清理失败
        }
        continue;
      }

      if (attempt < LEDGER_LOCK_MAX_ATTEMPTS) {
        sleepSync(LEDGER_LOCK_RETRY_MS);
      }
    }
  }

  if (!acquired) {
    throw createBusyLockError(
      lockPath,
      `连续 ${LEDGER_LOCK_MAX_ATTEMPTS} 次退避（${LEDGER_LOCK_MAX_ATTEMPTS * LEDGER_LOCK_RETRY_MS}ms）仍被占用`
    );
  }

  try {
    return fn();
  } finally {
    releaseLockFileSafe(lockPath, token, fsApi);
  }
}

function recordTypeRank(rec) {
  const rank = rec && typeof rec.t === "string" ? RECORD_TYPE_ORDER[rec.t] : undefined;
  return typeof rank === "number" ? rank : 99;
}

function mergeRecordsByTs(primary, extra) {
  const tagged = [];
  if (Array.isArray(primary)) {
    for (let i = 0; i < primary.length; i += 1) {
      tagged.push({ rec: primary[i], origin: 0, idx: i });
    }
  }
  if (Array.isArray(extra)) {
    for (let i = 0; i < extra.length; i += 1) {
      tagged.push({ rec: extra[i], origin: 1, idx: i });
    }
  }
  tagged.sort((a, b) => {
    const tsA = typeof a.rec?.ts === "number" && Number.isFinite(a.rec.ts) ? a.rec.ts : 0;
    const tsB = typeof b.rec?.ts === "number" && Number.isFinite(b.rec.ts) ? b.rec.ts : 0;
    if (tsA !== tsB) {
      return tsA - tsB;
    }
    const rankA = recordTypeRank(a.rec);
    const rankB = recordTypeRank(b.rec);
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    if (a.origin !== b.origin) {
      return a.origin - b.origin;
    }
    return a.idx - b.idx;
  });
  return tagged.map((entry) => entry.rec);
}

function hasOwnActivateRecord(sessionRecords, sid) {
  if (!sid || !Array.isArray(sessionRecords)) {
    return false;
  }
  return sessionRecords.some(
    (rec) => rec && typeof rec === "object" && rec.t === "activate" && rec.sessionId === sid
  );
}

function collectFallbackControlRecords(stateDir, ancestorHashes, sinceTs = 0) {
  const fallbackPath = fallbackLedgerFilePath(stateDir);
  if (!fs.existsSync(fallbackPath)) {
    return [];
  }
  const records = readLedger(fallbackPath);
  const minTs = typeof sinceTs === "number" && Number.isFinite(sinceTs) ? sinceTs : 0;
  return records.filter((rec) => {
    if (!rec || typeof rec !== "object" || !FALLBACK_CONTROL_TYPES.has(rec.t)) {
      return false;
    }
    const hasCwdHash = typeof rec.cwdHash === "string" && rec.cwdHash.length > 0;
    if (FALLBACK_REQUIRE_CWD_HASH_TYPES.has(rec.t)) {
      if (!hasCwdHash || !ancestorHashes.has(rec.cwdHash)) {
        return false;
      }
    } else if (hasCwdHash && !ancestorHashes.has(rec.cwdHash)) {
      return false;
    }
    return typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts >= minTs;
  });
}

function findLastActivateTs(records, ancestorHashes = null) {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (
      rec &&
      typeof rec === "object" &&
      rec.t === "activate" &&
      typeof rec.ts === "number" &&
      Number.isFinite(rec.ts)
    ) {
      if (
        ancestorHashes &&
        typeof rec.cwdHash === "string" &&
        rec.cwdHash.length > 0 &&
        !ancestorHashes.has(rec.cwdHash)
      ) {
        continue;
      }
      return rec.ts;
    }
  }
  return null;
}

function findFirstRecordTs(records) {
  for (const rec of Array.isArray(records) ? records : []) {
    if (rec && typeof rec === "object" && typeof rec.ts === "number" && Number.isFinite(rec.ts)) {
      return rec.ts;
    }
  }
  return null;
}

function computeSessionStartTs(sessionRecords, stateDir, cwd, sessionId, ancestorHashes, nowMs) {
  const ownActivateTs = findLastActivateTs(sessionRecords);
  if (ownActivateTs !== null) {
    return ownActivateTs;
  }
  const { prevState } = resolveActiveStateTarget(stateDir, cwd, nowMs, sessionId);
  if (prevState.active && typeof prevState.activatedAt === "number" && Number.isFinite(prevState.activatedAt)) {
    return prevState.activatedAt;
  }
  const firstRecordTs = findFirstRecordTs(sessionRecords);
  if (firstRecordTs !== null) {
    return firstRecordTs;
  }
  const fallbackPath = fallbackLedgerFilePath(stateDir);
  if (fs.existsSync(fallbackPath)) {
    const fallbackRecords = readLedger(fallbackPath);
    const fallbackActivateTs = findLastActivateTs(fallbackRecords, ancestorHashes);
    if (fallbackActivateTs !== null && nowMs - fallbackActivateTs <= FALLBACK_MATCH_TTL_MS) {
      return fallbackActivateTs;
    }
  }
  return nowMs;
}

function candidateMatchesWorkspace(candidateRecords, ancestorHashes) {
  let hasAnyCwdHash = false;
  for (const rec of candidateRecords) {
    if (!rec || typeof rec !== "object") {
      continue;
    }
    if (typeof rec.cwdHash === "string" && rec.cwdHash.length > 0) {
      hasAnyCwdHash = true;
      if (ancestorHashes.has(rec.cwdHash)) {
        return true;
      }
    }
  }
  // 保留无 cwdHash 的历史夹具；一旦存在带 cwdHash 记录且无一命中当前/祖先目录，即判定为他仓账本排除
  return !hasAnyCwdHash;
}

function resolveFallbackLedger(stateDir, cwd, nowMs = Date.now()) {
  const fallbackPath = fallbackLedgerFilePath(stateDir);
  if (!fs.existsSync(fallbackPath)) {
    return { kind: "no_ledger", file: null, records: [], borrowedActivateTs: null, candidates: [] };
  }
  const ancestorHashes = computeEffectiveAncestorHashes(cwd);
  const fallbackRecords = readLedger(fallbackPath);
  const fallbackActivateTs = findLastActivateTs(fallbackRecords, ancestorHashes);
  if (fallbackActivateTs === null || nowMs - fallbackActivateTs > FALLBACK_MATCH_TTL_MS) {
    return { kind: "no_ledger", file: null, records: [], borrowedActivateTs: null, candidates: [] };
  }

  const dir = ledgerDirPath(stateDir);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const candidates = [];
  for (const entry of entries) {
    const lowerName = entry.name.toLowerCase();
    if (lowerName === FALLBACK_LEDGER_FILENAME || !lowerName.endsWith(LEDGER_FILE_EXT)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        continue;
      }
      throw err;
    }
    if (!stat.isFile() || stat.mtimeMs < fallbackActivateTs) {
      continue;
    }
    const candidateRecords = readLedger(fullPath);
    if (candidateMatchesWorkspace(candidateRecords, ancestorHashes)) {
      candidates.push(fullPath);
    }
  }

  if (candidates.length === 1) {
    return {
      kind: "borrowed",
      file: candidates[0],
      records: [],
      borrowedActivateTs: fallbackActivateTs,
      candidates,
    };
  }
  if (candidates.length > 1) {
    return {
      kind: "ambiguous",
      file: null,
      records: [],
      borrowedActivateTs: fallbackActivateTs,
      candidates,
    };
  }
  const scopedFallbackRecords = fallbackRecords.filter((rec) => {
    if (!rec || typeof rec !== "object") {
      return false;
    }
    const hasCwdHash = typeof rec.cwdHash === "string" && rec.cwdHash.length > 0;
    if (FALLBACK_REQUIRE_CWD_HASH_TYPES.has(rec.t)) {
      return hasCwdHash && ancestorHashes.has(rec.cwdHash);
    }
    return !hasCwdHash || ancestorHashes.has(rec.cwdHash);
  });
  return {
    kind: "fallback",
    file: fallbackPath,
    records: scopedFallbackRecords,
    borrowedActivateTs: null,
    candidates: [],
  };
}

function pruneStateFiles(stateDir, nowMs = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(stateDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return;
    }
    process.stderr.write(`[ask-advisor] 扫描状态目录以清理过期文件失败：${err.message}\n`);
    return;
  }
  const cutoff = nowMs - LEDGER_RETENTION_MS;
  for (const entry of entries) {
    if (!PRUNE_STATE_FILE_REGEX.test(entry.name)) {
      continue;
    }
    const fullPath = path.join(stateDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.rmSync(fullPath, { force: true });
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        process.stderr.write(`[ask-advisor] 清理过期状态文件失败（${fullPath}）：${err.message}\n`);
      }
    }
  }
}

function pruneLedger(stateDir, nowMs = Date.now()) {
  pruneStateFiles(stateDir, nowMs);
  const dir = ledgerDirPath(stateDir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return;
    }
    process.stderr.write(`[ask-advisor] 扫描账本目录以清理过期文件失败：${err.message}\n`);
    return;
  }
  const cutoff = nowMs - LEDGER_RETENTION_MS;
  for (const entry of entries) {
    if (!PRUNE_LEDGER_FILE_REGEX.test(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.rmSync(fullPath, { force: true });
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        process.stderr.write(`[ask-advisor] 清理过期账本文件失败（${fullPath}）：${err.message}\n`);
      }
    }
  }
}

// ---------- 三层 Claude settings 读取与文件读前检查 ----------

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getClaudeSettingsPaths(projectDir, homeDir) {
  const candidates = [];
  if (typeof homeDir === "string" && homeDir.trim().length > 0) {
    candidates.push(path.join(homeDir.trim(), ".claude", "settings.json"));
  }
  if (typeof projectDir === "string" && projectDir.trim().length > 0) {
    const trimmed = projectDir.trim();
    candidates.push(
      path.join(trimmed, ".claude", "settings.json"),
      path.join(trimmed, ".claude", "settings.local.json")
    );
  }
  const seen = new Set();
  const unique = [];
  for (const filePath of candidates) {
    const key = normalizeComparablePath(path.resolve(filePath));
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(filePath);
    }
  }
  return unique;
}

function readJsonNoBom(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const stripped = raw.replace(/^\uFEFF/, "");
  const parsed = JSON.parse(stripped);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("顶层 JSON 必须是对象");
  }
  return parsed;
}

function loadAdditionalDirectories(projectDir, homeDir) {
  const dirs = [];
  for (const filePath of getClaudeSettingsPaths(projectDir, homeDir)) {
    try {
      const settings = readJsonNoBom(filePath);
      const list = settings?.permissions?.additionalDirectories;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string" && item.trim().length > 0) {
            dirs.push(item.trim());
          }
        }
      }
    } catch (err) {
      if (err?.code === "ENOENT") {
        continue;
      }
      process.stderr.write(
        `[ask-advisor] 读取 Claude settings 失败，已忽略该文件（${filePath}）：${err.message}\n`
      );
    }
  }
  return dirs;
}

function inspectFileForRead(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { fileSize: null, fileLineCount: null };
    }
    throw err;
  }
  if (!stat.isFile()) {
    return { fileSize: null, fileLineCount: null };
  }
  if (stat.size > PROBE_MAX_SINGLE_READ_BYTES) {
    return { fileSize: stat.size, fileLineCount: null };
  }
  const text = fs.readFileSync(filePath, "utf8");
  const fileLineCount =
    text.length === 0 ? 0 : text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
  return { fileSize: stat.size, fileLineCount };
}

function consumeOptionValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (next === undefined || next === "" || next.startsWith("-")) {
    throw new Error(`参数 ${flagName} 缺少有效的值（收到：${next ?? "<空>"}）。`);
  }
  return next;
}

function parseLanesArg(raw, flagName) {
  if (!LANES_ARG_REGEX.test(raw)) {
    throw new Error(`参数 ${flagName} 仅支持 1 | 2 | 3（收到：${raw}）。`);
  }
  const normalized = normalizeLanes(Number(raw));
  if (normalized === null) {
    throw new Error(`参数 ${flagName} 仅支持 1 | 2 | 3（收到：${raw}）。`);
  }
  return normalized;
}

function parseArgs(argv) {
  const opts = {
    mode: "hook",
    selfcheck: false,
    lanes: null,
    burst: null,
    host: "",
    event: "",
    cwd: "",
    home: os.homedir(),
    stateDir: "",
    alwaysRemind: false,
  };
  let explicitMode = "";
  let explicitModeFlag = "";
  const setMode = (nextMode, flag) => {
    if (explicitMode && explicitMode !== nextMode) {
      throw new Error(`参数 ${flag} 与 ${explicitModeFlag} 互斥，不能同时指定多个模式。`);
    }
    explicitMode = nextMode;
    explicitModeFlag = flag;
    opts.mode = nextMode;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--activate") {
      setMode("activate", arg);
    } else if (arg === "--deactivate") {
      setMode("deactivate", arg);
    } else if (arg === "--verify-probe") {
      setMode("verify-probe", arg);
    } else if (arg === "--status") {
      setMode("status", arg);
    } else if (arg === "--clear") {
      setMode("clear", arg);
    } else if (arg === "--burst") {
      setMode("burst", arg);
      const rawBurst = consumeOptionValue(argv, i, "--burst");
      opts.burst = parseLanesArg(rawBurst, "--burst");
      i += 1;
    } else if (arg === "--lanes") {
      const rawLanes = consumeOptionValue(argv, i, "--lanes");
      opts.lanes = parseLanesArg(rawLanes, "--lanes");
      i += 1;
    } else if (arg === "--selfcheck") {
      opts.selfcheck = true;
    } else if (arg === "--always-remind") {
      opts.alwaysRemind = true;
    } else if (arg === "--host") {
      opts.host = consumeOptionValue(argv, i, "--host");
      i += 1;
    } else if (arg === "--event") {
      opts.event = consumeOptionValue(argv, i, "--event");
      i += 1;
    } else if (arg === "--cwd") {
      opts.cwd = consumeOptionValue(argv, i, "--cwd");
      i += 1;
    } else if (arg === "--home") {
      opts.home = consumeOptionValue(argv, i, "--home");
      i += 1;
    } else if (arg === "--state-dir") {
      opts.stateDir = consumeOptionValue(argv, i, "--state-dir");
      i += 1;
    } else {
      throw new Error(`未知命令行参数：${arg}`);
    }
  }

  if (opts.selfcheck && opts.mode !== "activate") {
    throw new Error("参数 --selfcheck 仅允许与 --activate 组合使用。");
  }
  if (opts.lanes !== null && opts.mode !== "activate" && opts.mode !== "burst") {
    throw new Error("参数 --lanes 仅允许与 --activate 或 --burst 组合使用。");
  }
  if (opts.mode === "burst" && opts.lanes !== null && opts.lanes !== opts.burst) {
    throw new Error(`参数 --burst (${opts.burst}) 与 --lanes (${opts.lanes}) 数值不一致。`);
  }

  if (!opts.home) {
    throw new Error("缺少有效的 --home 目录路径。");
  }
  if (!opts.stateDir) {
    opts.stateDir = defaultStateDir(opts.home);
  }
  if (!opts.stateDir) {
    throw new Error("缺少有效的 --state-dir 目录路径。");
  }

  if (opts.mode === "hook") {
    if (!SUPPORTED_HOSTS.has(opts.host)) {
      throw new Error(`无效或缺失的 --host 参数（仅支持 claude）：${opts.host || "<空>"}`);
    }
    if (!SUPPORTED_EVENTS.has(opts.event)) {
      throw new Error(
        `无效或缺失的 --event 参数（支持 pre|post|post-failure|post-read|subagent-stop）：${opts.event || "<空>"}`
      );
    }
  }

  return opts;
}

function readStdinText() {
  try {
    return fs.readFileSync(STDIN_FD, "utf8");
  } catch {
    return "";
  }
}

function extractCwd(payload, fallbackCwd) {
  if (typeof payload.cwd === "string" && payload.cwd.trim().length > 0) {
    return payload.cwd.trim();
  }
  return fallbackCwd || process.cwd();
}

function parseToolInput(rawToolInput) {
  if (rawToolInput && typeof rawToolInput === "object" && !Array.isArray(rawToolInput)) {
    return rawToolInput;
  }
  if (typeof rawToolInput === "string" && rawToolInput.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawToolInput);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function isClaudeSubagentTool(toolName) {
  return (
    typeof toolName === "string" && CLAUDE_SUBAGENT_TOOL_NAMES.has(toolName.trim().toLowerCase())
  );
}

function extractClaudeSubagentTarget(toolInput) {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return "";
  }
  const subagentType =
    typeof toolInput.subagent_type === "string" ? toolInput.subagent_type.trim() : "";
  if (subagentType) {
    return subagentType;
  }
  return typeof toolInput.name === "string" ? toolInput.name.trim() : "";
}

/**
 * 无副作用、空安全判定：载荷是否为主 Agent 派发只读取证顾问（兼容命名空间前缀与 Agent/Task）。
 * @param {unknown} payload
 * @returns {boolean}
 */
function isProbeDispatchTarget(payload) {
  try {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }
    if (!isClaudeSubagentTool(payload.tool_name)) {
      return false;
    }
    const toolInput = parseToolInput(payload.tool_input);
    return isProbeAgent(extractClaudeSubagentTarget(toolInput));
  } catch {
    return false;
  }
}

function normalizePreEvent(payload) {
  const toolInput = parseToolInput(payload.tool_input);
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
  const agentMarker = `${payload.agent_type || ""} ${payload.agent_id || ""}`;
  const isAdvisorSubagent = ADVISOR_TARGET_REGEX.test(agentMarker);
  const isSubagentTool = isClaudeSubagentTool(toolName);
  const targetName = isSubagentTool ? extractClaudeSubagentTarget(toolInput) : "";
  const promptText = isSubagentTool ? String(toolInput.prompt || "") : "";
  return { toolName, targetName, promptText, isAdvisorSubagent, isSubagentTool };
}

function writeClaudePreDeny(code, reason) {
  const formatted = code ? `[${code}] ${reason}` : reason;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: formatted,
      },
    }) + "\n"
  );
}

function classifyToolCategory(toolName) {
  const lower = String(toolName || "").trim().toLowerCase();
  if (!lower || EXEC_TOOL_NAMES.has(lower)) {
    return "exec";
  }
  if (EDIT_TOOL_NAMES.has(lower)) {
    return "edit";
  }
  return "other";
}

function extractNormalizedCommand(payload) {
  const toolInput = parseToolInput(payload.tool_input);
  const rawCmd =
    typeof toolInput.command === "string"
      ? toolInput.command
      : typeof toolInput.cmd === "string"
        ? toolInput.cmd
        : typeof payload.command === "string"
          ? payload.command
          : "";
  return rawCmd.replace(/\s+/g, " ").trim().slice(0, 120);
}

function handleClaudeProbeInternalPre(payload, opts) {
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
  if (isProbePassthroughTool(toolName)) {
    return EXIT_ALLOW;
  }

  const agentId = typeof payload.agent_id === "string" ? payload.agent_id.trim() : "";
  if (!agentId) {
    throw new Error("取证顾问工具调用缺少有效的 agent_id。");
  }

  const ledgerFile = ledgerFilePath(opts.stateDir, payload.session_id);
  const records = readLedger(ledgerFile);
  const agentSummary = summarizeProbeAgent(records, agentId);

  const cwd = extractCwd(payload, opts.cwd);
  const envProjectDir = (process.env.CLAUDE_PROJECT_DIR || "").trim();
  const projectDir = envProjectDir || cwd;
  const additionalDirectories = loadAdditionalDirectories(projectDir, opts.home);
  const rawRoots = resolveReadableRoots({
    projectDir: envProjectDir,
    cwd,
    additionalDirectories,
  });
  const canonicalRoots = rawRoots.map((root) => resolveCanonicalPath(root));

  const toolInput = parseToolInput(payload.tool_input);
  const target = resolveProbeTarget({ toolName, toolInput, cwd });
  let rawPath = "";
  let canonicalPath = "";
  if (!target.invalidPath && target.path.length > 0) {
    rawPath = target.path;
    canonicalPath = resolveCanonicalPath(rawPath);
  }

  const toolLower = toolName.trim().toLowerCase();
  const hasLimit =
    toolLower === "read" && toolInput.limit !== undefined && toolInput.limit !== null;
  const evalInput = {
    toolName,
    rawPath,
    canonicalPath,
    canonicalRoots,
    globPattern: target.globPattern,
    outOfRoot: target.outOfRoot,
    invalidPath: target.invalidPath,
    hasLimit,
    limit: toolInput.limit,
    fileSize: null,
    fileLineCount: null,
    agentSummary,
  };

  // 先做纯策略前置校验，避免对越界/敏感/超预算目标触盘 stat 或 readFileSync
  let verdict = evaluateProbeToolCall(evalInput);
  if (verdict.allow && toolLower === "read" && !hasLimit && canonicalPath.length > 0) {
    const fileInfo = inspectFileForRead(canonicalPath);
    verdict = evaluateProbeToolCall({ ...evalInput, ...fileInfo });
  }

  if (verdict.allow) {
    if (verdict.countUsage) {
      appendLedger(ledgerFile, {
        t: "tool",
        ts: Date.now(),
        agentId,
        toolName,
      });
    }
    return EXIT_ALLOW;
  }

  writeClaudePreDeny(verdict.code, verdict.reason);
  return EXIT_ALLOW;
}

function handlePre(payload, opts) {
  // 分支 1：取证顾问内部工具调用（优先于 evaluatePreToolUse，严格 fail-closed，不加账本锁）
  if (isProbeAgent(payload.agent_type)) {
    return handleClaudeProbeInternalPre(payload, opts);
  }

  const normalized = normalizePreEvent(payload);

  // 分支 2：主 Agent 派发取证顾问（禁用工具 → 胶囊长度 → O_EXCL 锁内合并 fallback 控制记录与配额判定 → 写 dispatch）
  if (normalized.isSubagentTool && isProbeAgent(normalized.targetName)) {
    const preVerdict = evaluatePreToolUse(normalized);
    if (!preVerdict.allow) {
      writeClaudePreDeny(preVerdict.code, preVerdict.reason);
      return EXIT_ALLOW;
    }
    const ledgerFile = ledgerFilePath(opts.stateDir, payload.session_id);
    const rawCwd = extractCwd(payload, opts.cwd);
    const effectiveRoot = resolveEffectiveProjectRoot(rawCwd);
    const cwdHash = computeCwdHash(effectiveRoot);
    const ancestorHashes = computeEffectiveAncestorHashes(rawCwd);

    return withLedgerLock(ledgerFile, () => {
      const now = Date.now();
      const sessionRecords = readLedger(ledgerFile);
      let mergedRecords = sessionRecords;
      if (!hasOwnActivateRecord(sessionRecords, payload.session_id)) {
        const sessionStartTs = computeSessionStartTs(
          sessionRecords,
          opts.stateDir,
          effectiveRoot,
          payload.session_id,
          ancestorHashes,
          now
        );
        const fallbackControls = collectFallbackControlRecords(
          opts.stateDir,
          ancestorHashes,
          sessionStartTs
        );
        if (fallbackControls.length > 0) {
          mergedRecords = mergeRecordsByTs(sessionRecords, fallbackControls);
        }
      }
      const quota = resolveProbeQuotaState(mergedRecords, {
        sessionId: payload.session_id,
        nowMs: now,
      });
      const dispatchVerdict = evaluateProbeDispatch({
        usedUnits: quota.usedUnits,
        unitCost: quota.unitCost,
        effectiveLanes: quota.effectiveLanes,
        inActiveMultiBatch: quota.inActiveMultiBatch,
      });
      if (!dispatchVerdict.allow) {
        writeClaudePreDeny(dispatchVerdict.code, dispatchVerdict.reason);
        return EXIT_ALLOW;
      }
      appendLedger(ledgerFile, {
        t: "dispatch",
        ts: now,
        sessionId: payload.session_id,
        toolUseId: typeof payload.tool_use_id === "string" ? payload.tool_use_id : "",
        cwdHash,
        lanes: quota.effectiveLanes,
        units: quota.unitCost,
      });
      return EXIT_ALLOW;
    });
  }

  // 分支 3：其余工具与零工具顾问（保持既有行为与 fail-open）
  const verdict = evaluatePreToolUse(normalized);
  if (!verdict.allow) {
    writeClaudePreDeny("", verdict.reason);
  }
  return EXIT_ALLOW;
}

function handlePostRead(payload, opts) {
  if (!isProbeAgent(payload.agent_type)) {
    return EXIT_ALLOW;
  }
  const agentId = typeof payload.agent_id === "string" ? payload.agent_id.trim() : "";
  if (!agentId) {
    throw new Error("post-read 缺少有效的 agent_id。");
  }
  const ledgerFile = ledgerFilePath(opts.stateDir, payload.session_id);
  // 写入前先校验账本可读，避免损坏后继续追加刷新 mtime
  const priorRecords = readLedger(ledgerFile);
  const bytes = utf8BytesOfStrings(payload.tool_response);
  const readRecord = {
    t: "read",
    ts: Date.now(),
    agentId,
    bytes,
  };
  appendLedger(ledgerFile, readRecord);
  const agentSummary = summarizeProbeAgent([...priorRecords, readRecord], agentId);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: formatProbeBudgetNotice(agentSummary),
      },
    }) + "\n"
  );
  return EXIT_ALLOW;
}

function toNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function hasUsageTokenFields(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return false;
  }
  return USAGE_TOKEN_FIELDS.some(
    (key) => typeof usage[key] === "number" && Number.isFinite(usage[key]) && usage[key] >= 0
  );
}

function parseTranscriptUsageOnce(transcriptPath) {
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const stripped = raw.replace(/^\uFEFF/, "");
  const lines = stripped.split(/\r?\n/);

  const byId = new Map();
  const anonymousEntries = [];
  let hadParseError = false;
  let assistantCount = 0;
  let lastAssistantHasUsage = false;
  let fallbackModel = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      hadParseError = true;
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      hadParseError = true;
      continue;
    }
    const msg =
      entry.message && typeof entry.message === "object" && !Array.isArray(entry.message)
        ? entry.message
        : null;
    if (!msg) {
      continue;
    }
    const isAssistant =
      entry.type === "assistant" ||
      msg.role === "assistant" ||
      (!entry.type && !msg.role && msg.usage && typeof msg.usage === "object");
    if (!isAssistant) {
      continue;
    }
    assistantCount += 1;
    const msgModel = typeof msg.model === "string" ? msg.model.trim() : "";
    if (msgModel) {
      fallbackModel = msgModel;
    }
    if (!hasUsageTokenFields(msg.usage)) {
      lastAssistantHasUsage = false;
      continue;
    }
    lastAssistantHasUsage = true;
    const msgId = typeof msg.id === "string" ? msg.id.trim() : "";
    const record = { model: msgModel, usage: msg.usage };
    if (msgId) {
      byId.set(msgId, record);
    } else {
      anonymousEntries.push(record);
    }
  }

  let model = fallbackModel;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;

  for (const item of [...byId.values(), ...anonymousEntries]) {
    if (item.model) {
      model = item.model;
    }
    inputTokens += toNonNegativeNumber(item.usage.input_tokens);
    outputTokens += toNonNegativeNumber(item.usage.output_tokens);
    cacheReadTokens += toNonNegativeNumber(item.usage.cache_read_input_tokens);
    cacheCreationTokens += toNonNegativeNumber(item.usage.cache_creation_input_tokens);
  }

  const complete = !hadParseError && assistantCount > 0 && lastAssistantHasUsage;
  return {
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    partial: !complete,
  };
}

function readTranscriptUsageWithRetry(transcriptPath) {
  const emptyUsage = {
    model: "",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    partial: true,
  };
  if (!transcriptPath) {
    return emptyUsage;
  }

  let latest = emptyUsage;
  let lastReadErr = null;
  for (let attempt = 0; attempt < USAGE_READ_RETRY_COUNT; attempt += 1) {
    try {
      latest = parseTranscriptUsageOnce(transcriptPath);
      lastReadErr = null;
      if (!latest.partial) {
        return latest;
      }
    } catch (err) {
      lastReadErr = err;
    }
    if (attempt + 1 < USAGE_READ_RETRY_COUNT) {
      sleepSync(USAGE_READ_RETRY_DELAY_MS);
    }
  }

  if (lastReadErr && lastReadErr.code !== "ENOENT") {
    process.stderr.write(
      `[ask-advisor] 读取取证 transcript 失败，已标记 partial:true（${transcriptPath}）：${lastReadErr.message}\n`
    );
  }
  return { ...latest, partial: true };
}

function handleSubagentStop(payload, opts) {
  if (!isProbeAgent(payload.agent_type)) {
    return EXIT_ALLOW;
  }
  const ledgerFile = ledgerFilePath(opts.stateDir, payload.session_id);
  const agentId = typeof payload.agent_id === "string" ? payload.agent_id.trim() : "";
  const rawTranscriptPath =
    typeof payload.agent_transcript_path === "string" ? payload.agent_transcript_path.trim() : "";
  const cwd = extractCwd(payload, opts.cwd);
  const transcriptPath = rawTranscriptPath
    ? path.isAbsolute(rawTranscriptPath)
      ? rawTranscriptPath
      : path.resolve(cwd, rawTranscriptPath)
    : "";

  const usage = readTranscriptUsageWithRetry(transcriptPath);
  appendLedger(ledgerFile, {
    t: "usage",
    ts: Date.now(),
    agentId,
    model: usage.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    partial: usage.partial,
  });
  return EXIT_ALLOW;
}

function handlePost(event, payload, opts) {
  const cwd = extractCwd(payload, opts.cwd);
  const now = Date.now();
  const sessionId = extractValidSessionId(payload.session_id || process.env.CLAUDE_CODE_SESSION_ID);
  const { stateFile, prevState } = resolveActiveStateTarget(opts.stateDir, cwd, now, sessionId);

  const toolName = String(payload.tool_name || "tool");
  const normalizedToolName = toolName.trim().toLowerCase() || "tool";
  const toolCategory = classifyToolCategory(toolName);
  const normalizedCmd = extractNormalizedCommand(payload);
  const commandSignature = normalizedCmd ? `${normalizedToolName}:${normalizedCmd}` : "";

  let failed = false;
  let errorSignature = "";

  if (event === "post-failure") {
    failed = true;
    if (commandSignature) {
      errorSignature = commandSignature;
    } else {
      const rawErr =
        payload.error ?? payload.error_message ?? payload.tool_response ?? "tool-failure";
      const errText = typeof rawErr === "string" ? rawErr : JSON.stringify(rawErr);
      errorSignature = `${normalizedToolName}:${errText.slice(0, 120)}`;
    }
  }

  const outcome = evaluatePostToolUse(
    {
      failed,
      errorSignature,
      toolCategory,
      commandSignature,
      alwaysRemind: opts.alwaysRemind,
      now,
    },
    prevState
  );

  if (prevState.active || opts.alwaysRemind) {
    try {
      let skipWrite = false;
      if (prevState.active && fs.existsSync(stateFile)) {
        const latest = readState(stateFile);
        if (!latest.active || latest.activatedAt !== prevState.activatedAt) {
          skipWrite = true;
        }
      }
      if (!skipWrite) {
        writeStateAtomic(stateFile, {
          ...outcome.nextState,
          activatedAt: outcome.nextState.active
            ? (prevState.activatedAt ?? outcome.nextState.updatedAt)
            : null,
          expired: false,
        });
      }
    } catch (err) {
      process.stderr.write(`[ask-advisor] 写入 Hook 状态文件失败：${err.message}\n`);
    }
  }

  if (outcome.remind) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: event === "post-failure" ? "PostToolUseFailure" : "PostToolUse",
          additionalContext: outcome.message,
        },
      }) + "\n"
    );
  }

  return EXIT_ALLOW;
}

// ---------- CLI 子命令（--activate [--selfcheck] [--lanes N] / --burst N / --clear / --verify-probe / --status） ----------

function getEnvSessionState() {
  const rawEnvSessionId = (process.env.CLAUDE_CODE_SESSION_ID || "").trim();
  return {
    rawEnvSessionId,
    sessionFallback: !rawEnvSessionId,
  };
}

function collectPreToolUseCommands(settings) {
  const preList = settings?.hooks?.PreToolUse;
  if (!Array.isArray(preList)) {
    return [];
  }
  const entries = [];
  for (const item of preList) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const matcher = typeof item.matcher === "string" ? item.matcher.trim() : "";
    if (typeof item.command === "string" && item.command.trim().length > 0) {
      entries.push({ matcher, command: item.command });
    }
    if (Array.isArray(item.hooks)) {
      for (const hook of item.hooks) {
        if (
          hook &&
          typeof hook === "object" &&
          typeof hook.command === "string" &&
          hook.command.trim().length > 0
        ) {
          entries.push({ matcher, command: hook.command });
        }
      }
    }
  }
  return entries;
}

function preToolUseMatcherCoversSubagent(matcher) {
  if (!matcher || matcher === "*") {
    return true;
  }
  try {
    const regex = new RegExp(matcher);
    return regex.test("Agent") || regex.test("Task");
  } catch {
    return false;
  }
}

function unwrapYamlCommandValue(line) {
  const match = /^\s*-?\s*command\s*:\s*(.+?)\s*$/i.exec(line);
  if (!match) {
    return line;
  }
  const val = match[1];
  if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    return val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return val;
}

function extractHookScriptPathsFromCommand(cmd) {
  if (typeof cmd !== "string" || !cmd.toLowerCase().includes(HOOK_SCRIPT_BASENAME)) {
    return [];
  }
  const found = [];
  const doubleQuoted = /"([^"\r\n]*?advisor-hook\.mjs)"/gi;
  let match;
  while ((match = doubleQuoted.exec(cmd)) !== null) {
    const p = match[1].trim();
    if (p && !p.includes(HOOK_SCRIPT_PLACEHOLDER)) {
      found.push(p);
    }
  }
  if (found.length > 0) {
    return found;
  }
  const singleQuoted = /'([^'"\r\n]*?advisor-hook\.mjs)'/gi;
  while ((match = singleQuoted.exec(cmd)) !== null) {
    const p = match[1].trim();
    if (p && !/^node\s+/i.test(p) && !p.includes(HOOK_SCRIPT_PLACEHOLDER)) {
      found.push(p);
    }
  }
  if (found.length > 0) {
    return found;
  }
  const unquoted = /([^\s"'`\r\n]*advisor-hook\.mjs)(?=[\s"'`\r\n]|$)/gi;
  while ((match = unquoted.exec(cmd)) !== null) {
    const p = match[1].trim();
    if (p && !p.includes(HOOK_SCRIPT_PLACEHOLDER)) {
      found.push(p);
    }
  }
  return found;
}

function runProbeSelfcheck(projectDir, homeDir) {
  const reasons = [];
  const referencedScripts = new Set();

  // 检查项 ①：生效取证代理存在（项目级优先于用户级）
  const agentFileName = `${PROBE_AGENT_NAME}.md`;
  const projectAgentPath = path.join(projectDir, ".claude", "agents", agentFileName);
  const globalAgentPath = path.join(homeDir, ".claude", "agents", agentFileName);
  const effectiveAgentPath = isExistingFile(projectAgentPath)
    ? projectAgentPath
    : isExistingFile(globalAgentPath)
      ? globalAgentPath
      : "";
  if (!effectiveAgentPath) {
    reasons.push(`未找到取证代理文件 ${agentFileName}（项目级与用户级均不存在）`);
  }

  // 检查项 ② & ③：三层 settings（剥离 UTF-8 BOM）无 disableAllHooks: true，且任一层 PreToolUse 含 advisor-hook.mjs
  let hasAdvisorPreHook = false;
  let settingsHasPlaceholder = false;
  for (const settingsPath of getClaudeSettingsPaths(projectDir, homeDir)) {
    let settings;
    try {
      settings = readJsonNoBom(settingsPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        continue;
      }
      process.stderr.write(
        `[ask-advisor] 自检读取 Claude settings 失败（${settingsPath}）：${err.message}\n`
      );
      reasons.push(`settings 文件读取或解析失败（${settingsPath}）：${err.message}`);
      continue;
    }

    if (settings.disableAllHooks === true) {
      reasons.push(`settings 已设置 disableAllHooks: true（${settingsPath}）`);
    }

    for (const { matcher, command: cmd } of collectPreToolUseCommands(settings)) {
      if (cmd.includes(HOOK_SCRIPT_PLACEHOLDER)) {
        settingsHasPlaceholder = true;
      }
      if (cmd.toLowerCase().includes(HOOK_SCRIPT_BASENAME)) {
        if (preToolUseMatcherCoversSubagent(matcher)) {
          hasAdvisorPreHook = true;
        } else {
          reasons.push(
            `settings PreToolUse 中 ${HOOK_SCRIPT_BASENAME} 的 matcher "${matcher}" 未覆盖 Agent/Task（${settingsPath}）`
          );
        }
        const scriptPaths = extractHookScriptPathsFromCommand(cmd);
        if (scriptPaths.length === 0) {
          reasons.push(`无法从 settings PreToolUse 命令解析脚本路径：${cmd}`);
        } else {
          for (const p of scriptPaths) {
            referencedScripts.add(p);
          }
        }
      }
    }
  }

  if (settingsHasPlaceholder) {
    reasons.push(`Claude settings 的 PreToolUse Hook 命令包含未替换占位符 ${HOOK_SCRIPT_PLACEHOLDER}`);
  }
  if (!hasAdvisorPreHook) {
    reasons.push(`三层 Claude settings 的 PreToolUse 中未找到包含 ${HOOK_SCRIPT_BASENAME} 的条目`);
  }

  // 检查项 ④ & ⑤（代理侧）：含三个 --event、无占位符、提取命令引用的 advisor-hook.mjs
  if (effectiveAgentPath) {
    let agentText = null;
    try {
      agentText = fs.readFileSync(effectiveAgentPath, "utf8").replace(/^\uFEFF/, "");
    } catch (err) {
      process.stderr.write(
        `[ask-advisor] 自检读取取证代理文件失败（${effectiveAgentPath}）：${err.message}\n`
      );
      reasons.push(`读取取证代理文件失败（${effectiveAgentPath}）：${err.message}`);
    }

    if (agentText !== null) {
      for (const ev of REQUIRED_PROBE_EVENTS) {
        const eventRegex = new RegExp(`--event\\s+${ev}(?:[\\s"'\\r\\n]|$)`);
        if (!eventRegex.test(agentText)) {
          reasons.push(`生效取证代理缺少 --event ${ev} Hook 配置（${effectiveAgentPath}）`);
        }
      }

      const agentHasPlaceholder = agentText.includes(HOOK_SCRIPT_PLACEHOLDER);
      if (agentHasPlaceholder) {
        reasons.push(`生效取证代理包含未替换占位符 ${HOOK_SCRIPT_PLACEHOLDER}（${effectiveAgentPath}）`);
      }

      let agentScriptCount = 0;
      for (const rawLine of agentText.split(/\r?\n/)) {
        const isHookCommandLine =
          /^\s*-?\s*command\s*:/i.test(rawLine) ||
          /--event\s+(?:pre|post-read|subagent-stop)(?:[\s"']|$)/.test(rawLine);
        if (!isHookCommandLine) {
          continue;
        }
        const unwrapped = unwrapYamlCommandValue(rawLine);
        if (unwrapped.toLowerCase().includes(HOOK_SCRIPT_BASENAME)) {
          const scriptPaths = extractHookScriptPathsFromCommand(unwrapped);
          for (const p of scriptPaths) {
            referencedScripts.add(p);
            agentScriptCount += 1;
          }
        }
      }
      if (agentScriptCount === 0 && !agentHasPlaceholder) {
        reasons.push(`生效取证代理的 Hook 命令未引用有效的 ${HOOK_SCRIPT_BASENAME} 路径（${effectiveAgentPath}）`);
      }
    }
  }

  // 检查项 ⑤（文件存在性）：所有引用的 advisor-hook.mjs 必须真实存在
  for (const rawRef of referencedScripts) {
    const resolvedRef = path.isAbsolute(rawRef) ? rawRef : path.resolve(projectDir, rawRef);
    if (!isExistingFile(resolvedRef)) {
      reasons.push(`Hook 引用的脚本不存在：${rawRef}`);
    }
  }

  const ok = reasons.length === 0;
  return { ok, mode: ok ? "A" : null, reasons };
}

function formatRemainingRoundsText(remainingUnits) {
  const rounds = remainingUnits / LANE_QUOTA_UNIT_COST[1];
  const rounded = Math.round(rounds * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function readMergedRecordsForCli(stateDir, rawEnvSessionId, cwd, nowMs) {
  const located = locateTargetLedger(stateDir, rawEnvSessionId, cwd, nowMs);
  const ancestorHashes = computeEffectiveAncestorHashes(cwd);

  if (located.kind === "no_ledger" || located.kind === "ambiguous") {
    return { located, records: [] };
  }
  if (located.kind === "fallback") {
    return { located, records: located.records };
  }
  if (located.kind === "borrowed") {
    const borrowedRecords = readLedger(located.file);
    const fallbackControls = collectFallbackControlRecords(
      stateDir,
      ancestorHashes,
      located.borrowedActivateTs
    );
    return {
      located,
      records:
        fallbackControls.length > 0
          ? mergeRecordsByTs(borrowedRecords, fallbackControls)
          : borrowedRecords,
    };
  }
  const sessionRecords = readLedger(located.file);
  if (hasOwnActivateRecord(sessionRecords, located.sessionId)) {
    return { located, records: sessionRecords };
  }
  const sessionStartTs = computeSessionStartTs(
    sessionRecords,
    stateDir,
    cwd,
    located.sessionId,
    ancestorHashes,
    nowMs
  );
  const fallbackControls = collectFallbackControlRecords(stateDir, ancestorHashes, sessionStartTs);
  return {
    located,
    records:
      fallbackControls.length > 0
        ? mergeRecordsByTs(sessionRecords, fallbackControls)
        : sessionRecords,
  };
}

function hasActivateRecordInRecords(records, sinceTs, ancestorHashes, isFallback) {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (
      !rec ||
      typeof rec !== "object" ||
      rec.t !== "activate" ||
      typeof rec.ts !== "number" ||
      !Number.isFinite(rec.ts)
    ) {
      continue;
    }
    if (
      isFallback &&
      typeof rec.cwdHash === "string" &&
      rec.cwdHash.length > 0 &&
      !ancestorHashes.has(rec.cwdHash)
    ) {
      continue;
    }
    if (rec.ts >= sinceTs) {
      return true;
    }
  }
  return false;
}

function formatQuotaPoolNotice(prefix, lanes, quota) {
  const remainingRounds = formatRemainingRoundsText(quota.remainingUnits);
  const suffix = quota.hasFullRoundRemaining
    ? ""
    : "；余量不足 1 完整轮次，建议降级零工具 ask-advisor 或发送 /ask-advisor --clear 清零";
  return `${prefix}：${lanes} 路（当前剩余等效 ${remainingRounds}/${quota.maxRounds} 轮，已用 ${quota.usedEquivalent}/${quota.capEquivalent}${suffix}）\n`;
}

function handleActivateWithLedger(opts) {
  const effectiveRoot = resolveEffectiveProjectRoot(opts.cwd);
  const resolvedRoot = path.resolve(effectiveRoot);
  const cwdHash = computeCwdHash(effectiveRoot);
  const ancestorHashes = computeEffectiveAncestorHashes(opts.cwd || effectiveRoot);
  const { rawEnvSessionId, sessionFallback } = getEnvSessionState();
  const validEnvSid = extractValidSessionId(rawEnvSessionId);
  const extraReasons = [];

  process.stdout.write(`[ask-advisor] 已激活 Hook 工作区状态：${resolvedRoot}\n`);

  let lanesQuotaLine = "";
  try {
    const now = Date.now();
    // 1. 先清理超 7 天账本与状态（超 7 天坏账本直接自清）
    pruneLedger(opts.stateDir, now);

    // 校验 session_id 合法性并解析目标账本（纯路径校验，不触盘读账本）
    const targetLedger = rawEnvSessionId
      ? ledgerFilePath(opts.stateDir, rawEnvSessionId)
      : fallbackLedgerFilePath(opts.stateDir);
    const isFallback = !rawEnvSessionId;

    // 2. 先写入/复用激活态（仅查自身隔离链，严禁回退覆写共享态），避免坏账本导致 --clear exit 1 死锁
    const chain = walkStateChain(
      opts.stateDir,
      resolveCanonicalPath(effectiveRoot),
      now,
      validEnvSid,
      Boolean(validEnvSid)
    );
    const hadActiveState = chain.kind === "active" && chain.prevState.activatedAt !== null;
    const stateFile =
      chain.kind === "active"
        ? chain.stateFile
        : getSessionStateFilePath(opts.stateDir, effectiveRoot, validEnvSid);
    const prevActivatedAt = hadActiveState ? chain.prevState.activatedAt : now;

    if (chain.kind === "active") {
      writeStateAtomic(stateFile, {
        ...chain.prevState,
        active: true,
        updatedAt: now,
        activatedAt: prevActivatedAt,
        expired: false,
      });
    } else {
      writeStateAtomic(stateFile, {
        active: true,
        consecutiveFailures: 0,
        lastErrorSig: "",
        lastCommandSig: "",
        updatedAt: now,
        activatedAt: now,
        expired: false,
      });
    }

    // 3. 写入前严格校验目标账本（损坏时绝不追加，避免刷新 mtime）
    let existingRecords;
    try {
      existingRecords = readLedger(targetLedger);
    } catch (ledgerErr) {
      const detail = ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr);
      throw new Error(`取证账本已损坏（${detail}），请运行 /ask-advisor --clear 隔离自愈`);
    }

    const alreadyHasActivate =
      hadActiveState &&
      hasActivateRecordInRecords(existingRecords, prevActivatedAt, ancestorHashes, isFallback);

    if (!alreadyHasActivate) {
      if (hadActiveState) {
        writeStateAtomic(stateFile, {
          active: true,
          consecutiveFailures: 0,
          lastErrorSig: "",
          lastCommandSig: "",
          updatedAt: now,
          activatedAt: now,
          expired: false,
        });
      }
      appendLedger(targetLedger, {
        t: "activate",
        ts: now,
        sessionId: rawEnvSessionId,
        cwdHash,
      });
    }

    if (opts.lanes !== null) {
      const lanesTs = Date.now();
      appendLedger(targetLedger, {
        t: "lanes",
        lanes: opts.lanes,
        ts: lanesTs,
        sessionId: rawEnvSessionId,
        cwdHash,
      });
      const { located, records } = readMergedRecordsForCli(
        opts.stateDir,
        rawEnvSessionId,
        effectiveRoot,
        lanesTs
      );
      const quota = resolveProbeQuotaState(records, {
        sessionId: located.kind === "session" ? located.sessionId : "",
        nowMs: lanesTs,
      });
      lanesQuotaLine = formatQuotaPoolNotice("[ask-advisor] 已设置默认路数", opts.lanes, quota);
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ask-advisor] 自检激活写入状态或账本失败：${errMsg}\n`);
    extraReasons.push(`写入激活状态或账本失败：${errMsg}`);
    if (!opts.selfcheck) {
      return EXIT_CLI_ERROR;
    }
  }

  if (opts.selfcheck) {
    try {
      const check = runProbeSelfcheck(resolvedRoot, opts.home);
      const reasons = [...extraReasons, ...check.reasons];
      const ok = reasons.length === 0;
      process.stdout.write(
        `${JSON.stringify({
          ok,
          mode: ok ? "A" : null,
          reasons,
          sessionFallback,
        })}\n`
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[ask-advisor] 执行取证自检失败：${errMsg}\n`);
      process.stdout.write(
        `${JSON.stringify({
          ok: false,
          mode: null,
          reasons: [...extraReasons, `执行取证自检失败：${errMsg}`],
          sessionFallback,
        })}\n`
      );
    }
  }

  if (lanesQuotaLine) {
    process.stdout.write(lanesQuotaLine);
  }
  return EXIT_ALLOW;
}

function handleBurst(opts) {
  const effectiveRoot = resolveEffectiveProjectRoot(opts.cwd);
  const cwdHash = computeCwdHash(effectiveRoot);
  const { rawEnvSessionId } = getEnvSessionState();
  const validEnvSid = extractValidSessionId(rawEnvSessionId);
  const now = Date.now();

  try {
    const { prevState } = resolveActiveStateTarget(opts.stateDir, effectiveRoot, now, validEnvSid);
    if (!prevState.active) {
      process.stderr.write(
        "[ask-advisor] 当前工作区未处于顾问激活态（或已过期），无法设置 --burst；请先发送 /ask-advisor 激活。\n"
      );
      return EXIT_CLI_ERROR;
    }
    const targetLedger = rawEnvSessionId
      ? ledgerFilePath(opts.stateDir, rawEnvSessionId)
      : fallbackLedgerFilePath(opts.stateDir);
    try {
      readLedger(targetLedger);
    } catch (ledgerErr) {
      const detail = ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr);
      process.stderr.write(
        `[ask-advisor] 取证账本已损坏（${detail}），未写入 --burst；请先运行 /ask-advisor --clear 隔离自愈。\n`
      );
      return EXIT_CLI_ERROR;
    }
    appendLedger(targetLedger, {
      t: "burst",
      lanes: opts.burst,
      remaining: opts.burst,
      ts: now,
      sessionId: rawEnvSessionId,
      cwdHash,
    });
    const { located, records } = readMergedRecordsForCli(
      opts.stateDir,
      rawEnvSessionId,
      effectiveRoot,
      now
    );
    const quota = resolveProbeQuotaState(records, {
      sessionId: located.kind === "session" ? located.sessionId : "",
      nowMs: now,
    });
    process.stdout.write(formatQuotaPoolNotice("[ask-advisor] 已登记单次并发路数", opts.burst, quota));
    return EXIT_ALLOW;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ask-advisor] 写入 --burst 失败：${errMsg}\n`);
    return EXIT_CLI_ERROR;
  }
}

function handleClear(opts) {
  const effectiveRoot = resolveEffectiveProjectRoot(opts.cwd);
  const resolvedRoot = path.resolve(effectiveRoot);
  const cwdHash = computeCwdHash(effectiveRoot);
  const { rawEnvSessionId } = getEnvSessionState();
  const validEnvSid = extractValidSessionId(rawEnvSessionId);
  const now = Date.now();

  try {
    const { stateFile, prevState } = resolveActiveStateTarget(
      opts.stateDir,
      effectiveRoot,
      now,
      validEnvSid
    );
    if (!prevState.active) {
      process.stderr.write(
        "[ask-advisor] 当前工作区未处于顾问激活态（或已过期），无法执行 --clear；请先发送 /ask-advisor 激活。\n"
      );
      return EXIT_CLI_ERROR;
    }
    const targetLedger = rawEnvSessionId
      ? ledgerFilePath(opts.stateDir, rawEnvSessionId)
      : fallbackLedgerFilePath(opts.stateDir);
    const isFallback = !rawEnvSessionId;

    let quarantinedPath = "";
    let corruptDetail = "";
    withLedgerLock(targetLedger, () => {
      let ledgerCorrupt = false;
      try {
        readLedger(targetLedger);
      } catch (ledgerErr) {
        ledgerCorrupt = true;
        corruptDetail = ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr);
      }

      if (ledgerCorrupt) {
        quarantinedPath = `${targetLedger}.corrupt.${now}.${process.pid}`;
        fs.renameSync(targetLedger, quarantinedPath);
        appendLedger(targetLedger, {
          t: "activate",
          ts: now,
          sessionId: rawEnvSessionId,
          cwdHash,
        });
      }

      appendLedger(targetLedger, {
        t: "clear",
        ts: now,
        sessionId: rawEnvSessionId,
        cwdHash,
      });
    });

    writeStateAtomic(stateFile, {
      active: true,
      consecutiveFailures: 0,
      lastErrorSig: "",
      lastCommandSig: "",
      updatedAt: now,
      activatedAt: quarantinedPath ? now : (prevState.activatedAt ?? now),
      expired: false,
    });

    if (quarantinedPath) {
      const fallbackNotice = isFallback
        ? "；已隔离共享 fallback.jsonl，同机其他无 CLAUDE_CODE_SESSION_ID 窗口需按需重设 --lanes"
        : "";
      process.stderr.write(
        `[ask-advisor] 检测到损坏取证账本（${corruptDetail}），已隔离至 ${quarantinedPath} 并重建账本自愈${fallbackNotice}\n`
      );
      process.stdout.write(
        `[ask-advisor] 已隔离损坏账本（${quarantinedPath}）并重建自愈，同时清零本会话取证派发上限与连败计数${fallbackNotice}：${resolvedRoot}\n`
      );
    } else {
      process.stdout.write(
        `[ask-advisor] 已清零本会话取证派发上限（保留整会话累计 Token/花费记录）与连败计数：${resolvedRoot}\n`
      );
    }
    return EXIT_ALLOW;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ask-advisor] 执行 --clear 失败：${errMsg}\n`);
    return EXIT_CLI_ERROR;
  }
}

function locateTargetLedger(stateDir, rawEnvSessionId, cwd, nowMs = Date.now()) {
  if (rawEnvSessionId) {
    const file = ledgerFilePath(stateDir, rawEnvSessionId);
    if (!fs.existsSync(file)) {
      return { kind: "no_ledger", file: null, records: [], borrowedActivateTs: null, sessionId: rawEnvSessionId };
    }
    return { kind: "session", file, records: [], borrowedActivateTs: null, sessionId: rawEnvSessionId };
  }
  const resolved = resolveFallbackLedger(stateDir, cwd, nowMs);
  return { ...resolved, sessionId: "" };
}

function handleVerifyProbe(opts) {
  const effectiveRoot = resolveEffectiveProjectRoot(opts.cwd);
  const cwdHash = computeCwdHash(effectiveRoot);
  const { rawEnvSessionId, sessionFallback } = getEnvSessionState();
  try {
    const now = Date.now();
    const { located, records } = readMergedRecordsForCli(
      opts.stateDir,
      rawEnvSessionId,
      effectiveRoot,
      now
    );
    if (located.kind === "no_ledger") {
      process.stdout.write(
        `${JSON.stringify({
          result: "fail",
          reason: "no_ledger",
          reasons: ["未找到账本文件"],
          sessionFallback,
        })}\n`
      );
      return EXIT_ALLOW;
    }
    if (located.kind === "ambiguous") {
      process.stdout.write(
        `${JSON.stringify({
          result: "fail",
          reason: "ambiguous_fallback_ledger",
          reasons: ["检测到多个并行会话账本且未提供 CLAUDE_CODE_SESSION_ID，无法安全核验"],
          sessionFallback: true,
        })}\n`
      );
      return EXIT_ALLOW;
    }

    const judgeOpts =
      located.kind === "borrowed"
        ? { sessionId: "", borrowedActivateTs: located.borrowedActivateTs }
        : { sessionId: located.sessionId };
    const verdict = judgeProbeVerification(records, judgeOpts);
    // borrowed 态绝不跨写他人 <sid>.jsonl，verify 仅追加到 fallback.jsonl
    const verifyWriteFile =
      located.kind === "session" ? located.file : fallbackLedgerFilePath(opts.stateDir);
    appendLedger(verifyWriteFile, {
      t: "verify",
      ts: Date.now(),
      result: verdict.result,
      cwdHash,
    });
    process.stdout.write(
      `${JSON.stringify({
        result: verdict.result,
        reasons: verdict.reasons,
        sessionFallback,
      })}\n`
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ask-advisor] 核验取证账本失败：${errMsg}\n`);
    process.stdout.write(
      `${JSON.stringify({
        result: "fail",
        reason: "ledger_error",
        reasons: [`核验取证账本失败：${errMsg}`],
        sessionFallback,
      })}\n`
    );
  }
  return EXIT_ALLOW;
}

function formatStatusOutput({
  quota,
  summary,
  cost,
  sessionFallback,
  ambiguous = false,
  errorMessage = "",
}) {
  const effectiveQuota = quota ?? resolveProbeQuotaState([]);
  const lines = [
    `取证派发：${effectiveQuota.usedEquivalent}/${effectiveQuota.capEquivalent}（当前 ${effectiveQuota.effectiveLanes} 路，等效 ${effectiveQuota.usedRounds}/${effectiveQuota.maxRounds} 轮）`,
    `取证工具调用：${summary.toolCalls} 次，累计读取：${Math.round(summary.readBytes / BYTES_PER_KB)}KB（${summary.readBytes} 字节）`,
    `本会话 Token：input=${summary.inputTokens}，output=${summary.outputTokens}，cache_read=${summary.cacheReadTokens}，cache_creation=${summary.cacheCreationTokens}${summary.partialUsage ? "（用量记录不完整，可能偏少）" : ""}`,
  ];

  if (cost.estimatedUsd === null) {
    const suffixParts = ["花费为下限"];
    if (summary.partialUsage) {
      suffixParts.push("可能偏少");
    }
    lines.push(
      `估算花费：未知模型（${cost.unknownModels.join(", ")}），无法估算（${suffixParts.join("；")}）`
    );
  } else {
    const notes = [];
    if (cost.unknownModels.length > 0) {
      notes.push(`含未知模型 ${cost.unknownModels.join(", ")}，花费为下限`);
    } else if (cost.isLowerBound || summary.agentsWithoutUsage > 0) {
      notes.push("花费为下限");
    }
    if (summary.partialUsage) {
      notes.push("可能偏少");
    }
    const noteText = notes.length > 0 ? `（${notes.join("；")}）` : "";
    lines.push(`估算花费：$${cost.estimatedUsd.toFixed(USD_FRACTION_DIGITS)}${noteText}`);
  }

  if (summary.agentsWithoutUsage > 0) {
    lines.push(`提示：${summary.agentsWithoutUsage} 次取证未记录用量，花费为下限`);
  }
  if (summary.models.length > 0) {
    lines.push(`已记录模型：${summary.models.join(", ")}`);
  }
  if (ambiguous) {
    lines.push("提示：检测到多个并行会话账本且未取得会话 ID，统计结果存在多会话歧义");
  }
  if (sessionFallback) {
    lines.push("提示：未取得会话 ID，结果按回退账本估计");
  }
  if (errorMessage) {
    lines.push(`提示：读取取证账本失败（${errorMessage}），已按全零汇总输出`);
  }
  return `${lines.join("\n")}\n`;
}

function handleStatus(opts) {
  const effectiveRoot = resolveEffectiveProjectRoot(opts.cwd);
  const { rawEnvSessionId, sessionFallback } = getEnvSessionState();
  try {
    const now = Date.now();
    const { located, records } = readMergedRecordsForCli(
      opts.stateDir,
      rawEnvSessionId,
      effectiveRoot,
      now
    );
    if (located.kind === "no_ledger") {
      const quota = resolveProbeQuotaState([], { nowMs: now });
      const summary = summarizeLedger([], { sinceTs: 0 });
      const cost = estimateLedgerCostUsd(summary);
      process.stdout.write(formatStatusOutput({ quota, summary, cost, sessionFallback }));
      return EXIT_ALLOW;
    }
    if (located.kind === "ambiguous") {
      const quota = resolveProbeQuotaState([], { nowMs: now });
      const summary = summarizeLedger([], { sinceTs: 0 });
      const cost = estimateLedgerCostUsd(summary);
      process.stdout.write(
        formatStatusOutput({ quota, summary, cost, sessionFallback: true, ambiguous: true })
      );
      return EXIT_ALLOW;
    }

    const sessionIdForCalc = located.kind === "session" ? located.sessionId : "";
    const quota = resolveProbeQuotaState(records, {
      sessionId: sessionIdForCalc,
      nowMs: now,
    });
    const summary = summarizeLedger(records, {
      sessionId: sessionIdForCalc,
      sinceTs: 0,
    });
    const cost = estimateLedgerCostUsd(summary);
    process.stdout.write(formatStatusOutput({ quota, summary, cost, sessionFallback }));
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ask-advisor] 读取取证状态失败：${errMsg}\n`);
    const quota = resolveProbeQuotaState([]);
    const summary = summarizeLedger([], { sinceTs: 0 });
    const cost = estimateLedgerCostUsd(summary);
    process.stdout.write(
      formatStatusOutput({ quota, summary, cost, sessionFallback, errorMessage: errMsg })
    );
  }
  return EXIT_ALLOW;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[ask-advisor] 参数错误：${err.message}\n`);
    process.exit(EXIT_CLI_ERROR);
  }

  if (opts.mode === "activate" && (opts.selfcheck || opts.lanes !== null)) {
    process.exit(handleActivateWithLedger(opts));
  }

  if (opts.mode === "burst") {
    process.exit(handleBurst(opts));
  }

  if (opts.mode === "clear") {
    process.exit(handleClear(opts));
  }

  if (opts.mode === "verify-probe") {
    process.exit(handleVerifyProbe(opts));
  }

  if (opts.mode === "status") {
    process.exit(handleStatus(opts));
  }

  if (opts.mode === "activate" || opts.mode === "deactivate") {
    const cwd = resolveEffectiveProjectRoot(opts.cwd);
    const { rawEnvSessionId } = getEnvSessionState();
    const validEnvSid = extractValidSessionId(rawEnvSessionId);
    try {
      if (opts.mode === "activate") {
        // 普通 --activate（无 --selfcheck 且无 --lanes）不建 ledger/，保持幂等刷新并清理过期 state
        const now = Date.now();
        const stateFile = getSessionStateFilePath(opts.stateDir, cwd, validEnvSid);
        const existing = readState(stateFile);
        if (isStateActiveAndFresh(existing, now)) {
          writeStateAtomic(stateFile, {
            ...existing,
            active: true,
            updatedAt: now,
            activatedAt: existing.activatedAt ?? existing.updatedAt ?? now,
            expired: false,
          });
        } else {
          writeStateAtomic(stateFile, {
            active: true,
            consecutiveFailures: 0,
            lastErrorSig: "",
            lastCommandSig: "",
            updatedAt: now,
            activatedAt: now,
            expired: false,
          });
        }
        pruneStateFiles(opts.stateDir, now);
      } else {
        deactivateWorkspaceAndAncestors(opts.stateDir, cwd, validEnvSid);
      }
      process.stdout.write(
        `[ask-advisor] 已${opts.mode === "activate" ? "激活" : "关闭"} Hook 工作区状态：${path.resolve(cwd)}\n`
      );
      process.exit(EXIT_ALLOW);
    } catch (err) {
      process.stderr.write(`[ask-advisor] 更新状态失败：${err.message}\n`);
      process.exit(EXIT_CLI_ERROR);
    }
  }

  const rawStdin = readStdinText().trim();
  let payload;
  try {
    payload = rawStdin.length > 0 ? JSON.parse(rawStdin) : {};
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("顶层 JSON 必须是对象");
    }
  } catch (err) {
    process.stderr.write(
      `[ask-advisor] Hook stdin JSON 解析失败，为避免阻塞正常工具已安全放行：${err.message}\n`
    );
    process.exit(EXIT_ALLOW);
  }

  // 进入主处理前先用无副作用、空安全辅助函数锁存取证作用域，避免 catch 内二次抛错或误退化为 fail-open
  const isClaudePre = opts.host === "claude" && opts.event === "pre";
  const probeInternalScope = isClaudePre && isProbeAgent(payload?.agent_type);
  const probeDispatchScope = isClaudePre && !probeInternalScope && isProbeDispatchTarget(payload);

  try {
    let code;
    if (opts.event === "pre") {
      code = handlePre(payload, opts);
    } else if (opts.event === "post-read") {
      code = handlePostRead(payload, opts);
    } else if (opts.event === "subagent-stop") {
      code = handleSubagentStop(payload, opts);
    } else {
      code = handlePost(opts.event, payload, opts);
    }
    process.exit(code);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (probeInternalScope) {
      process.stderr.write(`[ask-advisor] 取证 Hook 执行异常，已按 fail-closed 拒绝：${errMsg}\n`);
      writeClaudePreDeny(
        "PROBE_HOOK_ERROR",
        `Probe hook execution failed; denied fail-closed (${errMsg}). ${PROBE_HANDBACK_HINT}`
      );
      process.exit(EXIT_ALLOW);
    }
    if (probeDispatchScope) {
      if (err?.code === "PROBE_LEDGER_BUSY") {
        process.stderr.write(`[ask-advisor] 取证派发账本锁繁忙，已按 fail-closed 拒绝：${errMsg}\n`);
        writeClaudePreDeny(
          "PROBE_LEDGER_BUSY",
          `Probe ledger lock is busy; retry later or fall back to the zero-tool ask-advisor (${errMsg}).`
        );
        process.exit(EXIT_ALLOW);
      }
      process.stderr.write(`[ask-advisor] 取证派发账本异常，已按 fail-closed 拒绝：${errMsg}\n`);
      writeClaudePreDeny(
        "PROBE_LEDGER_ERROR",
        `Probe ledger is unavailable; fall back to the zero-tool ask-advisor (${errMsg}).`
      );
      process.exit(EXIT_ALLOW);
    }
    process.stderr.write(
      `[ask-advisor] Hook 执行异常，为避免阻塞正常工具已安全放行：${errMsg}\n`
    );
    process.exit(EXIT_ALLOW);
  }
}

function isSameFile(a, b) {
  if (!a || !b) {
    return false;
  }
  try {
    return fs.realpathSync(path.resolve(a)) === fs.realpathSync(path.resolve(b));
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export { restoreLockFromDeadFile, withLedgerLock };

if (isSameFile(process.argv[1], __filename)) {
  main();
}
