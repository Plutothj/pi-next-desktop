// 每回合文件改动快照：对话开始前用临时 Git index 记下整个工作区的树，
// 回合结束后对比出"这轮改了哪些文件"（含未跟踪的新文件），并把基线树
// 留在 git object DB 里，撤销时按文件恢复。
//
// 为什么不用 `git stash`：stash 会动工作区，且不含未跟踪文件；临时 index
// 只读工作区、不改任何用户状态。基线树 SHA 存在 turn-changes.json，
// 重启后仍可撤销（只要对象还没被 gc）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_HOME } from "./app-home.js";
import { logLine } from "./logs.js";

const STORE_FILE = path.join(APP_HOME, "turn-changes.json");
const MAX_PER_SESSION = 40;
const MAX_SESSIONS = 200;
const MAX_FILES = 200;
const MAX_REVIEW_BYTES = 1.5 * 1024 * 1024;

function runGit(cwd, args, { env, raw = false } = {}) {
  return new Promise((resolve) => {
    const proc = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    const errChunks = [];
    proc.stdout.on("data", (d) => chunks.push(d));
    proc.stderr.on("data", (d) => errChunks.push(d));
    proc.on("error", (error) => resolve({ ok: false, error: error.message, stdout: "", stderr: "" }));
    proc.on("exit", (code) => {
      const out = Buffer.concat(chunks);
      resolve({
        ok: code === 0,
        code,
        stdout: raw ? out : out.toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

async function repoInfo(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return null;
  const root = top.stdout.trim();
  if (!root) return null;
  const indexPath = await runGit(cwd, ["rev-parse", "--git-path", "index"]);
  return {
    root,
    index: indexPath.ok ? path.resolve(cwd, indexPath.stdout.trim()) : path.join(root, ".git", "index"),
  };
}

/**
 * 工作区基线：把当前工作区（含未跟踪、不含 .gitignore）写进临时 index 并生成树。
 * copied index 保留 stat cache，未变化的大文件不会重新 hash。
 */
async function createBaseline(cwd) {
  const info = await repoInfo(cwd);
  if (!info) return null;
  const tmpIndex = path.join(
    os.tmpdir(),
    `pi-turn-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  try {
    try {
      if (fs.existsSync(info.index)) fs.copyFileSync(info.index, tmpIndex);
    } catch {
      // 没有可复制的 index 也没关系：git add 会新建
    }
    const env = { GIT_INDEX_FILE: tmpIndex };
    const add = await runGit(info.root, ["add", "-A"], { env });
    if (!add.ok) {
      logLine("turn-changes", `baseline add failed: ${(add.stderr || add.error || "").trim()}`);
      return null;
    }
    const tree = await runGit(info.root, ["write-tree"], { env });
    if (!tree.ok || !tree.stdout.trim()) {
      logLine("turn-changes", `baseline write-tree failed: ${(tree.stderr || "").trim()}`);
      return null;
    }
    return { root: info.root, tree: tree.stdout.trim() };
  } finally {
    try {
      fs.rmSync(tmpIndex, { force: true });
    } catch {}
  }
}

function parseNumstat(stdout) {
  const out = [];
  for (const token of String(stdout).split("\0")) {
    if (!token) continue;
    const first = token.indexOf("\t");
    const second = token.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const add = token.slice(0, first);
    const del = token.slice(first + 1, second);
    const file = token.slice(second + 1);
    if (!file) continue;
    out.push({
      path: file,
      additions: add === "-" ? 0 : Number(add) || 0,
      deletions: del === "-" ? 0 : Number(del) || 0,
      binary: add === "-" && del === "-",
    });
  }
  return out;
}

/** 基线树 vs 回合结束树：本轮改动的文件与行数（含未跟踪新文件）。 */
async function changedFiles(base) {
  // 必须再打一个"回合结束"的树：直接 `git diff <tree>` 对未跟踪文件只会
  // 按 index 判成删除，看不到工作区里的新内容（实测坑）。
  const after = await createBaseline(base.root);
  if (!after) return { files: [], truncated: false, afterTree: null };
  const diff = await runGit(base.root, [
    "diff",
    "--numstat",
    "--no-renames",
    "-z",
    base.tree,
    after.tree,
    "--",
  ]);
  const entries = diff.ok ? parseNumstat(diff.stdout) : [];
  return {
    files: entries.slice(0, MAX_FILES),
    truncated: entries.length > MAX_FILES,
    afterTree: after.tree,
  };
}

function normalizeTs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

// ---------------------------------------------------------------- 持久化

let store = null;
let recordSeq = 0;

function loadStore() {
  if (store) return store;
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    store = {
      version: 1,
      sessions: raw && typeof raw.sessions === "object" && raw.sessions ? raw.sessions : {},
    };
  } catch {
    store = { version: 1, sessions: {} };
  }
  return store;
}

function saveStore() {
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    const tmp = `${STORE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(loadStore()));
    fs.renameSync(tmp, STORE_FILE);
  } catch (err) {
    logLine("turn-changes", err);
  }
}

function trimStore() {
  const data = loadStore();
  const entries = Object.entries(data.sessions);
  if (entries.length <= MAX_SESSIONS) return;
  entries
    .sort((a, b) => {
      const last = (list) => (Array.isArray(list) ? Number(list.at(-1)?.createdAt) || 0 : 0);
      return last(b[1]) - last(a[1]);
    })
    .slice(MAX_SESSIONS)
    .forEach(([file]) => {
      delete data.sessions[file];
    });
}

export function listTurnChanges(sessionFile) {
  const list = loadStore().sessions[sessionFile];
  if (!Array.isArray(list)) return [];
  return list.map((record) => ({ ...record, sessionFile }));
}

export function forgetTurnChanges(sessionFile) {
  const data = loadStore();
  if (!data.sessions[sessionFile]) return;
  delete data.sessions[sessionFile];
  saveStore();
}

function saveRecord(record) {
  const data = loadStore();
  const list = Array.isArray(data.sessions[record.sessionFile]) ? data.sessions[record.sessionFile] : [];
  list.push({ ...record, sessionFile: undefined });
  if (list.length > MAX_PER_SESSION) list.splice(0, list.length - MAX_PER_SESSION);
  data.sessions[record.sessionFile] = list;
  trimStore();
  saveStore();
  return record;
}

function updateRecord(record) {
  const data = loadStore();
  const list = data.sessions[record.sessionFile];
  if (!Array.isArray(list)) return;
  const index = list.findIndex((entry) => entry.id === record.id);
  if (index >= 0) list[index] = { ...record, sessionFile: undefined };
  saveStore();
}

function recordFor(sessionFile, id) {
  const list = loadStore().sessions[sessionFile];
  if (!Array.isArray(list)) return null;
  const record = list.find((entry) => entry.id === id);
  return record ? { ...record, sessionFile } : null;
}

// ---------------------------------------------------------------- 撤销 / 审查

function safeRelPath(file) {
  if (typeof file !== "string" || !file || path.isAbsolute(file) || file.includes("..")) return null;
  return file;
}

async function restoreFile(root, tree, file) {
  const rel = safeRelPath(file);
  if (!rel) throw new Error(`非法的文件路径: ${file}`);
  const abs = path.join(root, rel);
  const exists = await runGit(root, ["cat-file", "-e", `${tree}:${rel}`]);
  if (!exists.ok) {
    fs.rmSync(abs, { force: true });
    return;
  }
  const blob = await runGit(root, ["show", `${tree}:${rel}`], { raw: true });
  if (!blob.ok) throw new Error((blob.stderr || blob.error || "读取基线文件失败").trim());
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, blob.stdout);
}

export async function undoTurnChange(sessionFile, id) {
  const record = recordFor(sessionFile, id);
  if (!record) return { ok: false, error: "找不到该回合的改动记录" };
  if (record.undone) return { ok: true, record };
  try {
    for (const file of record.files ?? []) {
      await restoreFile(record.root, record.baseline, file.path);
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const next = { ...record, undone: true, undoneAt: Date.now() };
  updateRecord(next);
  return { ok: true, record: next };
}

export async function turnChangeDiff(sessionFile, id, file) {
  const record = recordFor(sessionFile, id);
  if (!record) return { ok: false, error: "找不到该回合的改动记录" };
  if (!(record.files ?? []).some((entry) => entry.path === file)) {
    return { ok: false, error: "该文件不属于这个回合" };
  }
  const rel = safeRelPath(file);
  if (!rel) return { ok: false, error: "非法的文件路径" };
  const abs = path.join(record.root, rel);
  try {
    let oldText = "";
    const exists = await runGit(record.root, ["cat-file", "-e", `${record.baseline}:${rel}`]);
    if (exists.ok) {
      const blob = await runGit(record.root, ["show", `${record.baseline}:${rel}`], { raw: true });
      if (!blob.ok) return { ok: false, error: (blob.stderr || "读取基线文件失败").trim() };
      if (blob.stdout.length > MAX_REVIEW_BYTES) return { ok: false, error: "文件过大，无法审查" };
      if (blob.stdout.includes(0)) return { ok: false, error: "二进制文件无法审查" };
      oldText = blob.stdout.toString("utf8");
    }
    let newText = "";
    // 用回合结束时的树做新侧：之后用户再改文件，审查的仍是"本轮"的 diff
    const afterTree = record.afterTree;
    const afterExists = afterTree
      ? await runGit(record.root, ["cat-file", "-e", `${afterTree}:${rel}`])
      : null;
    if (afterExists?.ok) {
      const blob = await runGit(record.root, ["show", `${afterTree}:${rel}`], { raw: true });
      if (!blob.ok) return { ok: false, error: (blob.stderr || "读取回合结束文件失败").trim() };
      if (blob.stdout.length > MAX_REVIEW_BYTES) return { ok: false, error: "文件过大，无法审查" };
      if (blob.stdout.includes(0)) return { ok: false, error: "二进制文件无法审查" };
      newText = blob.stdout.toString("utf8");
    } else if (!afterTree && fs.existsSync(abs)) {
      // 兼容旧记录：没有 afterTree 时退回当前工作区
      const stat = fs.statSync(abs);
      if (stat.size > MAX_REVIEW_BYTES) return { ok: false, error: "文件过大，无法审查" };
      if (isBinaryFile(abs, stat.size)) return { ok: false, error: "二进制文件无法审查" };
      newText = fs.readFileSync(abs, "utf8");
    }
    return { ok: true, oldText, newText };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------------------------------------------------------------- 回合追踪

/**
 * 会话回合追踪：prompt 前建基线树（await，保证基线早于工具执行），
 * agent_settled / child_exit 时出改动清单。所有 Git 操作串行化到每会话队列，
 * 避免上一回合的 finalize 与下一回合 begin 抢工作区。
 */
export function createTurnTracker({ send }) {
  const active = new Map();
  const chains = new Map();
  let seq = 0;

  function enqueue(sessionFile, task) {
    const prev = chains.get(sessionFile) ?? Promise.resolve();
    const next = prev.then(task, task).catch((err) => {
      logLine("turn-changes", err);
    });
    chains.set(sessionFile, next);
    void next.finally(() => {
      if (chains.get(sessionFile) === next) chains.delete(sessionFile);
    });
    return next;
  }

  function begin(sessionFile, cwd) {
    if (!sessionFile || !cwd) return Promise.resolve();
    return enqueue(sessionFile, async () => {
      if (active.has(sessionFile)) return;
      const token = ++seq;
      const baselinePromise = createBaseline(cwd).catch((err) => {
        logLine("turn-changes", err);
        return null;
      });
      active.set(sessionFile, {
        token,
        baselinePromise,
        lastAssistantTimestamp: undefined,
        lastUserTimestamp: undefined,
      });
      const base = await baselinePromise;
      if (!base && active.get(sessionFile)?.token === token) active.delete(sessionFile);
    });
  }

  function hasActive(sessionFile) {
    return active.has(sessionFile);
  }

  function cancel(sessionFile) {
    active.delete(sessionFile);
  }

  async function finalize(sessionFile, turn) {
    return enqueue(sessionFile, async () => {
      if (active.get(sessionFile) !== turn) return;
      active.delete(sessionFile);
      const base = await turn.baselinePromise;
      if (!base) return;
      const { files, truncated, afterTree } = await changedFiles(base);
      if (!files.length) return;
      const record = {
        id: `t-${Date.now().toString(36)}-${++recordSeq}`,
        sessionFile,
        root: base.root,
        baseline: base.tree,
        afterTree,
        files,
        additions: files.reduce((sum, file) => sum + (file.additions || 0), 0),
        deletions: files.reduce((sum, file) => sum + (file.deletions || 0), 0),
        afterTimestamp: turn.lastAssistantTimestamp,
        userTimestamp: turn.lastUserTimestamp,
        createdAt: Date.now(),
        undone: false,
        ...(truncated ? { truncated: true } : {}),
      };
      saveRecord(record);
      send({ type: "turn_changes", sessionFile, record });
    });
  }

  function handleEvent(sessionFile, cwd, rec) {
    if (!sessionFile || !rec) return;
    if (rec.type === "turn_start" && !active.has(sessionFile)) {
      // 兜底：非 pi:send 触发的回合（定时任务等）也建基线；不阻塞事件流，
      // 模型首 token 的延迟通常足够完成快照。
      void begin(sessionFile, cwd);
    }
    const turn = active.get(sessionFile);
    if (!turn) return;
    if (rec.type === "message_end" && rec.message?.role === "user") {
      const ts = normalizeTs(rec.message.timestamp);
      if (ts !== undefined) turn.lastUserTimestamp = ts;
    }
    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      const ts = normalizeTs(rec.message.timestamp);
      if (ts !== undefined) turn.lastAssistantTimestamp = ts;
    }
    if (rec.type === "agent_settled" || rec.type === "child_exit") {
      void finalize(sessionFile, turn);
    }
  }

  return { begin, cancel, hasActive, handleEvent };
}

