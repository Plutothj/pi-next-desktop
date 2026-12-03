// 内置浏览器控制：AI 操作右侧 BrowserPanel 里的 <webview>（guest webContents）。
// 用 Electron 官方 `webContents.debugger`（CDP）发可信输入事件、截图和脚本，
// 不自研浏览器/渲染协议；外部 Chrome/Edge 只是可选的另一后端（扩展里的 Playwright）。
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { session, webContents } from "electron";
import { logLine } from "./logs.js";

const PARTITION = "persist:browser";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_TEXT = 12_000;
const PAGE_TIMEOUT_MS = 15_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function browserSocketPath(userDataDir) {
  const suffix = crypto.createHash("sha1").update(String(userDataDir)).digest("hex").slice(0, 10);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\pi-desktop-browser-${os.userInfo().username.replace(/[^A-Za-z0-9_-]/g, "")}-${suffix}`
    : path.join(userDataDir, "browser.sock");
}

const SNAPSHOT_SCRIPT = String.raw`(() => {
  const cssPath = (el) => {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 5) {
      if (node.id) {
        parts.unshift("#" + CSS.escape(node.id));
        break;
      }
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((child) => child.tagName === node.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  };
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  };
  const selector = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[contenteditable="true"],[tabindex]';
  const elements = [...document.querySelectorAll(selector)].filter(visible).slice(0, 150).map((el, index) => {
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute("type") || "";
    const name = (el.getAttribute("aria-label") || el.innerText || el.textContent || el.getAttribute("placeholder") || el.getAttribute("name") || "")
      .trim().replace(/\s+/g, " ").slice(0, 140);
    let value = "";
    if ("value" in el && type !== "password") value = String(el.value || "").slice(0, 140);
    return {
      index,
      tag,
      type,
      name,
      value,
      selector: cssPath(el),
      disabled: Boolean(el.disabled),
      href: el.getAttribute("href") || "",
    };
  });
  return {
    url: location.href,
    title: document.title,
    text: (document.body ? document.body.innerText : "").slice(0, 12000),
    elements,
  };
})()`;

function formatSnapshot(snap) {
  const lines = [`URL: ${snap.url}`, `标题: ${snap.title || "(无)"}`, "", "可交互元素:"];
  if (!snap.elements?.length) lines.push("(无)");
  for (const item of snap.elements ?? []) {
    const type = item.type ? ` type=${item.type}` : "";
    const value = item.value ? ` value=${JSON.stringify(item.value)}` : "";
    const disabled = item.disabled ? " [disabled]" : "";
    const href = item.href ? ` href=${item.href}` : "";
    lines.push(
      `[${item.index}] <${item.tag}${type}> ${item.name || "(无文本)"}${value}${disabled}${href}\n    selector: ${item.selector}`,
    );
  }
  lines.push("", "页面文本:", snap.text || "(空)");
  return lines.join("\n").slice(0, MAX_TEXT);
}

function normalizeUrl(raw) {
  const input = String(raw ?? "").trim();
  if (!input) throw new Error("url 不能为空");
  if (input === "about:blank") return input;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(input) ? input : `http://${input}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`无效的 URL: ${input}`);
  }
  if (!["http:", "https:", "file:"].includes(url.protocol)) {
    throw new Error(`不支持的 URL 协议: ${url.protocol}`);
  }
  return url.href;
}

async function cdp(wc, method, params = {}) {
  if (!wc.debugger.isAttached()) {
    try {
      wc.debugger.attach("1.3");
    } catch (err) {
      // DevTools 已附加时复用现有会话
      if (!/already attached/i.test(err?.message ?? "")) throw err;
    }
  }
  return wc.debugger.sendCommand(method, params);
}

async function evaluate(wc, expression) {
  const res = await cdp(wc, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (res?.exceptionDetails) {
    throw new Error(
      res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "页面脚本执行失败",
    );
  }
  return res?.result?.value;
}

async function waitForPage(wc, timeout = PAGE_TIMEOUT_MS) {
  const started = Date.now();
  await sleep(150);
  while (Date.now() - started < timeout) {
    try {
      if ((await evaluate(wc, "document.readyState")) === "complete") {
        await sleep(120);
        return;
      }
    } catch {
      // 导航中执行上下文会销毁，重试
    }
    await sleep(120);
  }
}

async function snapshot(wc) {
  const snap = await evaluate(wc, SNAPSHOT_SCRIPT);
  return { ...snap, text: formatSnapshot(snap) };
}

async function click(wc, selector) {
  const rect = await evaluate(
    wc,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  if (!rect) throw new Error(`找不到元素: ${selector}`);
  await cdp(wc, "Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await cdp(wc, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: rect.x,
    y: rect.y,
    button: "left",
    clickCount: 1,
  });
  await cdp(wc, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: rect.x,
    y: rect.y,
    button: "left",
    clickCount: 1,
  });
  await sleep(300);
}

async function typeText(wc, selector, text) {
  // 直接写 value + 触发 input/change：Electron webview 里 Input.insertText 在
  // 面板未获得系统焦点时可能被丢弃；原生 setter 能可靠触发 React 受控组件。
  const ok = await evaluate(
    wc,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: "center", inline: "center" });
      el.focus();
      const value = ${JSON.stringify(String(text ?? ""))};
      if (el.isContentEditable) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      } else {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return true;
    })()`,
  );
  if (!ok) throw new Error(`找不到元素: ${selector}`);
  await sleep(80);
}

const KEY_MAP = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

async function pressKey(wc, raw) {
  const parts = String(raw ?? "").split("+").map((part) => part.trim());
  const main = parts.pop() ?? "";
  let modifiers = 0;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "alt") modifiers |= 1;
    else if (lower === "control" || lower === "ctrl") modifiers |= 2;
    else if (lower === "meta" || lower === "cmd") modifiers |= 4;
    else if (lower === "shift") modifiers |= 8;
  }
  const mapped = KEY_MAP[main] ?? {
    key: main,
    code: main.length === 1 ? `Key${main.toUpperCase()}` : main,
    keyCode: main.length === 1 ? main.toUpperCase().charCodeAt(0) : 0,
  };
  const params = {
    key: mapped.key,
    code: mapped.code,
    windowsVirtualKeyCode: mapped.keyCode,
    nativeVirtualKeyCode: mapped.keyCode,
    modifiers,
    ...(mapped.text ? { text: mapped.text } : {}),
  };
  await cdp(wc, "Input.dispatchKeyEvent", { type: "keyDown", ...params });
  await cdp(wc, "Input.dispatchKeyEvent", { type: "keyUp", ...params });
  await sleep(120);
}

async function scroll(wc, deltaY, deltaX = 0) {
  const size = await evaluate(wc, "({ w: innerWidth, h: innerHeight })");
  await cdp(wc, "Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: Math.max(1, Math.floor((size?.w ?? 800) / 2)),
    y: Math.max(1, Math.floor((size?.h ?? 600) / 2)),
    deltaX: Number(deltaX) || 0,
    deltaY: Number(deltaY) || 0,
  });
  await sleep(200);
}

export function createBrowserControl({ userDataDir, send, isEnabled = () => true }) {
  const socketPath = browserSocketPath(userDataDir);
  let server = null;
  let targetId = null;

  function target() {
    if (!targetId) return null;
    try {
      const wc = webContents.fromId(targetId);
      if (!wc || wc.isDestroyed()) return null;
      return wc;
    } catch {
      return null;
    }
  }

  function register(id) {
    targetId = Number.isInteger(id) && id > 0 ? id : null;
    const wc = target();
    if (wc) {
      try {
        // 单标签：target=_blank/window.open 直接在面板里导航
        wc.setWindowOpenHandler(({ url }) => {
          if (/^(https?:|file:)/i.test(url)) void wc.loadURL(url);
          return { action: "deny" };
        });
      } catch {}
    }
    return { ok: Boolean(wc) };
  }

  function unregister(id) {
    if (targetId === Number(id)) targetId = null;
  }

  async function ensureTarget() {
    if (!isEnabled()) throw new Error("浏览器控制已关闭：打开 设置 → 浏览器 开启「允许 AI 控制」");
    let wc = target();
    if (wc) return wc;
    send({ type: "browser_open" });
    const started = Date.now();
    while (Date.now() - started < 8000) {
      await sleep(100);
      wc = target();
      if (wc) return wc;
    }
    throw new Error("内置浏览器没有打开：请确认右侧浏览器面板可用");
  }

  async function run(op, args = {}) {
    if (!isEnabled()) throw new Error("浏览器控制已关闭：打开 设置 → 浏览器 开启「允许 AI 控制」");
    if (op === "close") {
      send({ type: "browser_close" });
      return { ok: true, text: "内置浏览器已关闭" };
    }
    const wc = await ensureTarget();
    switch (op) {
      case "navigate": {
        await cdp(wc, "Page.navigate", { url: normalizeUrl(args.url) });
        await waitForPage(wc);
        return { ok: true, ...(await snapshot(wc)) };
      }
      case "snapshot":
        return { ok: true, ...(await snapshot(wc)) };
      case "click":
        await click(wc, String(args.selector ?? ""));
        return { ok: true, ...(await snapshot(wc)) };
      case "type": {
        await typeText(wc, String(args.selector ?? ""), String(args.text ?? ""));
        if (args.submit) await pressKey(wc, "Enter");
        return { ok: true, ...(await snapshot(wc)) };
      }
      case "select": {
        const ok = await evaluate(
          wc,
          `(() => {
            const el = document.querySelector(${JSON.stringify(String(args.selector ?? ""))});
            if (!el || el.tagName !== "SELECT") return false;
            const value = ${JSON.stringify(String(args.value ?? ""))};
            const option = [...el.options].find((o) => o.value === value || o.textContent.trim() === value);
            if (!option) return false;
            el.value = option.value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          })()`,
        );
        if (!ok) throw new Error("找不到 select 选项");
        await sleep(120);
        return { ok: true, ...(await snapshot(wc)) };
      }
      case "press":
        await pressKey(wc, String(args.key ?? ""));
        return { ok: true, ...(await snapshot(wc)) };
      case "scroll":
        await scroll(wc, args.deltaY, args.deltaX);
        return { ok: true, text: "已滚动页面" };
      case "history": {
        const action = String(args.action ?? "");
        if (action === "back") await evaluate(wc, "history.back()");
        else if (action === "forward") await evaluate(wc, "history.forward()");
        else if (action === "reload") await evaluate(wc, "location.reload()");
        else throw new Error(`未知的 history 操作: ${action}`);
        await waitForPage(wc);
        return { ok: true, ...(await snapshot(wc)) };
      }
      case "screenshot": {
        const shot = await cdp(wc, "Page.captureScreenshot", {
          format: "png",
          fromSurface: true,
          captureBeyondViewport: false,
        });
        const info = await evaluate(wc, "({ url: location.href, title: document.title })");
        return { ok: true, data: shot.data, ...info };
      }
      default:
        throw new Error(`未知的浏览器操作: ${op}`);
    }
  }

  function start() {
    if (server) return;
    if (process.platform !== "win32") {
      try {
        fs.rmSync(socketPath, { force: true });
      } catch {}
    }
    server = net.createServer((socket) => {
      let buffer = "";
      let handled = false;
      const timer = setTimeout(() => socket.destroy(), 45_000);
      const finish = (payload) => {
        if (handled) return;
        handled = true;
        clearTimeout(timer);
        try {
          socket.write(`${JSON.stringify(payload)}\n`);
          socket.end();
        } catch {}
      };
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.length > MAX_REQUEST_BYTES) {
          finish({ ok: false, error: "请求过大" });
          return;
        }
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        try {
          const request = JSON.parse(buffer.slice(0, newline));
          void run(request?.op, request?.args)
            .then(finish)
            .catch((err) => finish({ ok: false, error: err?.message ?? String(err) }));
        } catch (err) {
          finish({ ok: false, error: `无效请求: ${err.message}` });
        }
      });
      socket.on("error", () => {});
    });
    server.on("error", (err) => logLine("browser-control", err));
    server.listen(socketPath);
  }

  function stop() {
    try {
      server?.close();
    } catch {}
    server = null;
  }

  /** 设置里的"忽略证书"：只影响 persist:browser 分区 */
  function applyCertificatePref(ignore) {
    try {
      session
        .fromPartition(PARTITION)
        .setCertificateVerifyProc(ignore ? (_request, callback) => callback(0) : null);
    } catch (err) {
      logLine("browser-control", err);
    }
  }

  async function clearInternalData() {
    const ses = session.fromPartition(PARTITION);
    await ses.clearStorageData();
    await ses.clearCache();
  }

  return {
    socketPath,
    start,
    stop,
    register,
    unregister,
    run,
    applyCertificatePref,
    clearInternalData,
  };
}
