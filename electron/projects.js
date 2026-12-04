// Projects: manually opened folders persist even before they have any
// sessions; session cwds are merged in as implicit projects.

import fs from "node:fs";
import path from "node:path";
import { safeHandle } from "./ipc.js";
import { logLine } from "./logs.js";

export function registerProjectHandlers({ userDataDir, scanSessions }) {
  const projectsFile = path.join(userDataDir, "projects.json");
  // 文件夹信任（对齐 ZCode 的「信任此文件夹吗？」）：用户亲手确认过的目录
  // 才允许作为新项目打开。已有项目/会话目录视为已信任（升级不打扰）。
  const trustedFile = path.join(userDataDir, "trusted-folders.json");

  const canonical = (dir) => {
    const resolved = path.resolve(dir);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };

  const readTrusted = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(trustedFile, "utf8"));
      return Array.isArray(raw?.folders) ? raw.folders.filter((p) => typeof p === "string") : [];
    } catch {
      return [];
    }
  };

  const writeTrusted = (folders) => {
    try {
      fs.mkdirSync(path.dirname(trustedFile), { recursive: true });
      fs.writeFileSync(
        trustedFile,
        JSON.stringify({ folders: [...new Set(folders)].slice(-200) }, null, 2),
      );
    } catch (err) {
      logLine("projects", err);
    }
  };

  const readStore = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(projectsFile, "utf8"));
      return {
        projects: Array.isArray(raw?.projects) ? raw.projects.filter((p) => typeof p === "string") : [],
        removed: Array.isArray(raw?.removed) ? raw.removed.filter((p) => typeof p === "string") : [],
      };
    } catch {
      return { projects: [], removed: [] };
    }
  };

  const writeStore = (store) => {
    try {
      fs.mkdirSync(path.dirname(projectsFile), { recursive: true });
      fs.writeFileSync(projectsFile, JSON.stringify(store, null, 2));
    } catch (err) {
      logLine("projects", err);
    }
  };

  const readProjects = () => readStore().projects;

  const listProjects = () => {
    const store = readStore();
    const removed = new Set(store.removed);
    const byPath = new Map();
    for (const session of scanSessions()) {
      if (removed.has(session.cwd)) continue; // 用户已移除：不再作为隐式项目出现
      const entry = byPath.get(session.cwd) ?? { path: session.cwd, sessions: 0, mtime: 0, stored: false };
      entry.sessions += 1;
      entry.mtime = Math.max(entry.mtime, session.mtime);
      byPath.set(session.cwd, entry);
    }
    for (const projectPath of store.projects) {
      const entry = byPath.get(projectPath) ?? { path: projectPath, sessions: 0, mtime: 0, stored: false };
      entry.stored = true;
      byPath.set(projectPath, entry);
    }
    return [...byPath.values()]
      .map((p) => ({
        ...p,
        name: path.basename(p.path) || p.path,
        exists: fs.existsSync(p.path),
      }))
      .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  };

  safeHandle("projects:list", () => listProjects());

  // 侧栏分组由「会话的 cwd」推出来，所以光把项目从 projects 列表删掉，有会话
  // 的项目仍会因为会话继续出现。渲染层要 removed 才能把整组隐藏。
  safeHandle("projects:state", () => ({
    projects: listProjects(),
    removed: readStore().removed,
  }));

  safeHandle("projects:add", (_e, dir) => {
    try {
      if (typeof dir !== "string" || !fs.statSync(dir).isDirectory()) {
        return { ok: false, error: "目录不存在" };
      }
      const store = readStore();
      if (!store.projects.includes(dir)) store.projects.unshift(dir);
      // 重新添加：从 removed 里清除
      store.removed = store.removed.filter((p) => p !== dir);
      store.projects = store.projects.slice(0, 50);
      writeStore(store);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  safeHandle("projects:remove", (_e, dir) => {
    const store = readStore();
    store.projects = store.projects.filter((p) => p !== dir);
    // 记入 removed：有会话的目录不再作为隐式项目冒出来
    if (!store.removed.includes(dir)) store.removed.push(dir);
    writeStore(store);
    return { ok: true };
  });

  // 信任检查：known = 已在项目列表或已有会话（老用户升级后不重复询问）；
  // trusted = 用户明确点过「信任此文件夹」。两者都没有时渲染层弹确认框。
  safeHandle("trust:check", (_e, { dir } = {}) => {
    if (typeof dir !== "string" || !dir) return { trusted: false, known: false };
    const resolved = path.resolve(dir);
    let isDir = false;
    try {
      isDir = fs.statSync(resolved).isDirectory();
    } catch {
      return { trusted: false, known: false };
    }
    const key = canonical(resolved);
    const listed = readProjects().some((p) => canonical(p) === key);
    const hasSession = scanSessions().some((session) => canonical(session.cwd) === key);
    const trusted = readTrusted().some((p) => canonical(p) === key);
    return { trusted, known: isDir && (listed || hasSession) };
  });

  safeHandle("trust:add", (_e, { dir } = {}) => {
    if (typeof dir !== "string" || !dir) return { ok: false, error: "缺少文件夹路径" };
    try {
      const resolved = path.resolve(dir);
      if (!fs.statSync(resolved).isDirectory()) return { ok: false, error: "目录不存在" };
      const folders = readTrusted();
      const key = canonical(resolved);
      if (!folders.some((p) => canonical(p) === key)) folders.push(resolved);
      writeTrusted(folders);
      return { ok: true, path: resolved };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}
