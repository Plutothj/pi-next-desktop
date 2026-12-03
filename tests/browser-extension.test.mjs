// 浏览器控制扩展集成测试：用 jiti 加载安装到临时 agent 的扩展，
// 由 Playwright 驱动系统 Chrome（无头）跑一遍真实的导航/输入/点击/截图。
// 机器上没有 Chrome/Edge 时自动跳过（CI 可以用 headless chromium）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-browser-ext-"));
const agentDir = path.join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;

test("Playwright 浏览器扩展：导航/输入/点击/截图", { timeout: 90_000 }, async (t) => {
  const { installBrowserExtension } = await import("../electron/browser-extension.js");
  const extensionFile = installBrowserExtension(
    agentDir,
    path.join(import.meta.dirname, "..", "node_modules", "playwright-core"),
  );
  assert.ok(extensionFile, "扩展安装失败");
  // 真实运行时 typebox 由 pi 的别名提供；测试里从仓库 node_modules 复制一份
  fs.cpSync(
    path.join(import.meta.dirname, "..", "node_modules", "typebox"),
    path.join(agentDir, "extensions", "node_modules", "typebox"),
    { recursive: true },
  );
  fs.writeFileSync(
    path.join(agentDir, "browser-control.json"),
    JSON.stringify(
      {
        enabled: true,
        channel: "chrome",
        headless: true,
        ignoreHttps: false,
        profileDir: path.join(root, "profile"),
      },
      null,
      2,
    ),
  );

  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(
      '<!doctype html><html><head><title>浏览器测试页</title></head><body>' +
        '<h1>Hello Browser</h1>' +
        '<input id="name" placeholder="your name" />' +
        '<button id="go" onclick="document.getElementById(\'out\').textContent = document.getElementById(\'name\').value">Go</button>' +
        '<div id="out"></div></body></html>',
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const tools = new Map();
  const fakePi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    on() {},
  };
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, { interopDefault: true });
  const extension = await jiti.import(extensionFile, { default: true });
  extension(fakePi);
  assert.ok(tools.has("browser_navigate"), "没有注册 browser_navigate");

  const run = async (name, params = {}) => {
    const result = await tools.get(name).execute("t", params, undefined, undefined, {});
    const text = result.content?.find((block) => block.type === "text")?.text ?? "";
    return { result, text };
  };

  try {
    const nav = await run("browser_navigate", { url: `http://127.0.0.1:${port}/` });
    if (nav.result.isError) {
      const message = String(nav.text);
      if (/无法启动浏览器|Executable doesn't exist|Chrome|Edge/i.test(message)) {
        t.skip(`系统浏览器不可用: ${message.slice(0, 160)}`);
        return;
      }
      throw new Error(nav.text);
    }
    assert.match(nav.text, /浏览器测试页/);
    assert.match(nav.text, /Hello Browser/);

    const typed = await run("browser_type", { selector: "#name", text: "pi-desktop" });
    assert.equal(typed.result.isError, undefined);
    assert.match(typed.text, /pi-desktop/);

    const clicked = await run("browser_click", { selector: "#go" });
    assert.equal(clicked.result.isError, undefined);
    assert.match(clicked.text, /pi-desktop/);

    const shot = await run("browser_screenshot");
    const image = shot.result.content.find((block) => block.type === "image");
    assert.ok(image, "截图没有返回 image content");
    assert.ok(image.data.length > 1000, "截图数据异常");
    assert.equal(image.mimeType, "image/png");
  } finally {
    await run("browser_close").catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
