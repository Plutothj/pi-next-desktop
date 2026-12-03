// 浏览器控制设置：存在 agent 目录下的 browser-control.json，扩展每次调用前读取，
// 这样改设置不需要重启 pi 进程（Chrome/无头/忽略证书都是扩展启动时用的）。
import fs from "node:fs";
import path from "node:path";
import { APP_HOME } from "./app-home.js";

export function browserProfileDir() {
  return path.join(APP_HOME, "browser-profile");
}

export function browserSettingsFile(agentDir) {
  return path.join(agentDir, "browser-control.json");
}

export function readBrowserSettings(agentDir) {
  const fallback = {
    enabled: true,
    channel: "builtin",
    headless: false,
    ignoreHttps: false,
    profileDir: browserProfileDir(),
  };
  try {
    const raw = JSON.parse(fs.readFileSync(browserSettingsFile(agentDir), "utf8"));
    return {
      ...fallback,
      ...raw,
      enabled: raw.enabled !== false,
      channel: ["builtin", "chrome", "msedge", "auto"].includes(raw.channel) ? raw.channel : "builtin",
      headless: Boolean(raw.headless),
      ignoreHttps: Boolean(raw.ignoreHttps),
      profileDir: path.resolve(raw.profileDir || fallback.profileDir),
    };
  } catch {
    return fallback;
  }
}

export function saveBrowserSettings(agentDir, patch) {
  const current = readBrowserSettings(agentDir);
  const next = { ...current, ...(patch ?? {}) };
  if (!["builtin", "chrome", "msedge", "auto"].includes(next.channel)) next.channel = "builtin";
  next.enabled = next.enabled !== false;
  next.headless = Boolean(next.headless);
  next.ignoreHttps = Boolean(next.ignoreHttps);
  const file = browserSettingsFile(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** 清除 Playwright 持久化 profile（缓存/Cookie/站点数据）。浏览器运行中可能失败。 */
export function clearBrowserData(agentDir) {
  const { profileDir } = readBrowserSettings(agentDir);
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `请先关闭 AI 打开的浏览器再清除：${err.message}` };
  }
}
