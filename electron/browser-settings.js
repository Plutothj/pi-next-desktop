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
      // v0.5.x 早期版本把 auto（外部 Chrome→Edge）写成默认；v0.5.1 起内置浏览器
      // 才是默认，旧值统一迁到 builtin，否则升级后还在偷偷拉起外部 Chrome。
      channel: normalizeChannel(raw.channel),
      headless: Boolean(raw.headless),
      ignoreHttps: Boolean(raw.ignoreHttps),
      profileDir: path.resolve(raw.profileDir || fallback.profileDir),
    };
  } catch {
    return fallback;
  }
}

function normalizeChannel(channel) {
  if (channel === "chrome" || channel === "msedge") return channel;
  return "builtin";
}

export function saveBrowserSettings(agentDir, patch) {
  const current = readBrowserSettings(agentDir);
  const next = { ...current, ...(patch ?? {}) };
  next.channel = normalizeChannel(next.channel);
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
