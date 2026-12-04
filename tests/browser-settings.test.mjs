// 浏览器控制设置：默认内置浏览器，旧的 auto（外部 Chrome→Edge）迁移到 builtin。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readBrowserSettings, saveBrowserSettings } from "../electron/browser-settings.js";

test("browser-settings：默认 builtin，auto 迁移为 builtin", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-settings-"));
  // 没有配置文件 → 默认内置
  assert.equal(readBrowserSettings(dir).channel, "builtin");
  // 旧版本写的 auto（外部 Chrome→Edge）统一迁到 builtin
  fs.writeFileSync(
    path.join(dir, "browser-control.json"),
    JSON.stringify({ enabled: true, channel: "auto", headless: false }),
  );
  assert.equal(readBrowserSettings(dir).channel, "builtin");
  // 显式选择 Chrome 保留
  saveBrowserSettings(dir, { channel: "chrome" });
  assert.equal(readBrowserSettings(dir).channel, "chrome");
  // 未知值回落 builtin
  saveBrowserSettings(dir, { channel: "nonsense" });
  assert.equal(readBrowserSettings(dir).channel, "builtin");
  fs.rmSync(dir, { recursive: true, force: true });
});
