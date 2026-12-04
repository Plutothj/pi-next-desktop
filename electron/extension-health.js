// 「扩展到底有没有加载」自检：pi 没有直接列出已加载扩展的 RPC，但扩展 API
// 能看到已注册的工具/命令及其 sourceInfo。这个内置扩展在会话启动/回合结束时
// 把快照写到 extension-health.json，桌面端的「设置 → 扩展」读取后展示
// 工具/命令来自哪个扩展文件，用户不用猜。

import fs from "node:fs";
import path from "node:path";

export const HEALTH_EXTENSION_SOURCE = `// 由 Pi Desktop 维护（勿手改，会被重新生成）——扩展健康快照。
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const FILE =
  process.env.PI_DESKTOP_HEALTH_FILE ||
  path.join(process.env.PI_CODING_AGENT_DIR || ".", "extension-health.json");

let lastWrite = 0;

function writeHealth(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const now = Date.now();
  // turn_end 很频繁，3 秒内只写一次足够
  if (now - lastWrite < 3000) return;
  lastWrite = now;
  try {
    const tools = pi.getAllTools().map((tool) => ({
      name: tool.name,
      exposure: tool.exposure ?? null,
      source: tool.sourceInfo?.path ?? tool.sourceInfo?.scope ?? null,
    }));
    const commands = pi.getCommands().map((command) => ({
      name: command.name,
      source: command.sourceInfo?.path ?? command.sourceInfo?.scope ?? null,
      kind: command.source ?? null,
    }));
    const payload = {
      updatedAt: now,
      sessionFile: ctx.sessionManager?.getSessionFile?.() ?? null,
      cwd: ctx.cwd ?? null,
      tools,
      activeTools: pi.getActiveTools(),
      commands,
    };
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(payload, null, 2));
  } catch (err) {
    try {
      fs.writeFileSync(
        FILE,
        JSON.stringify({ updatedAt: now, error: err instanceof Error ? err.message : String(err) }),
      );
    } catch {}
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => writeHealth(pi, ctx));
  pi.on("resources_discover", async (_event, ctx) => writeHealth(pi, ctx));
  pi.on("turn_end", async (_event, ctx) => writeHealth(pi, ctx));
}
`;

export function installHealthExtension(agentDir) {
  try {
    const dir = path.join(agentDir, "extensions");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "desktop-health.ts");
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (existing !== HEALTH_EXTENSION_SOURCE) fs.writeFileSync(file, HEALTH_EXTENSION_SOURCE);
    return file;
  } catch (err) {
    process.stderr.write(`[health-ext] 安装失败: ${err}\n`);
    return null;
  }
}
