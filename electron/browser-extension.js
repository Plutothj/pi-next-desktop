// 浏览器控制扩展（Pi Desktop 维护，勿手改）：
// - 默认驱动**右侧内置浏览器**（BrowserPanel 的 webview）：主进程通过 Electron
//   `webContents.debugger`（CDP）执行可信输入/截图，扩展走本地命名管道桥；
// - 设置里切到 Chrome/Edge 时，才用 Playwright 启动外部浏览器。
// 两条路共用同一套 browser_* 工具，行为对齐 ZCode 的「内置浏览器」默认。
import fs from "node:fs";
import path from "node:path";

export const BROWSER_EXTENSION_SOURCE = `// 由 Pi Desktop 维护（勿手改，会被重新生成）——内置浏览器 / Playwright 控制。
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Settings = {
  enabled: boolean;
  channel: "builtin" | "chrome" | "msedge" | "auto";
  headless: boolean;
  ignoreHttps: boolean;
  profileDir: string;
};

type Result = {
  ok: boolean;
  text?: string;
  data?: string;
  url?: string;
  title?: string;
  error?: string;
};

const INTERACTIVE =
  'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[contenteditable="true"],[tabindex]';
const TIMEOUT_MS = 35_000;

function settingsFile() {
  const dir = process.env.PI_CODING_AGENT_DIR || process.env.HOME || ".";
  return path.join(dir, "browser-control.json");
}

function readSettings(): Settings {
  const fallback: Settings = {
    enabled: true,
    channel: "builtin",
    headless: false,
    ignoreHttps: false,
    profileDir: path.join(process.env.PI_CODING_AGENT_DIR || process.env.HOME || ".", "..", "browser-profile"),
  };
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    return {
      ...fallback,
      ...raw,
      enabled: raw.enabled !== false,
      // 旧版本可能存了 auto（外部 Chrome→Edge）；内置浏览器才是现在的默认
      channel: raw.channel === "chrome" || raw.channel === "msedge" ? raw.channel : "builtin",
      headless: Boolean(raw.headless),
      ignoreHttps: Boolean(raw.ignoreHttps),
      profileDir: String(raw.profileDir || fallback.profileDir),
    };
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------- 内置浏览器桥

function callBridge(op: string, args: Record<string, unknown> = {}): Promise<Result> {
  const sock = process.env.PI_DESKTOP_BROWSER_SOCK;
  if (!sock) return Promise.reject(new Error("内置浏览器桥未配置：请在 Pi Desktop 中运行"));
  return new Promise((resolve, reject) => {
    const socket = net.connect(sock);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("浏览器操作超时"));
    }, TIMEOUT_MS);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ op, args }) + "\\n"));
    socket.on("data", (chunk) => {
      buffer += chunk;
    });
    socket.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer));
      } catch {
        reject(new Error("内置浏览器桥返回了无效 JSON"));
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ---------------------------------------------------------------- 外部 Playwright

let context: BrowserContext | null = null;
let page: Page | null = null;
let currentKey = "";

async function closeBrowser() {
  try {
    await context?.close();
  } catch {}
  context = null;
  page = null;
  currentKey = "";
}

async function ensurePage(): Promise<Page> {
  const settings = readSettings();
  if (settings.channel === "builtin") throw new Error("内置浏览器不需要 Playwright");
  const key = JSON.stringify([
    settings.channel,
    settings.headless,
    settings.ignoreHttps,
    settings.profileDir,
  ]);
  if (page && !page.isClosed() && currentKey === key) return page;
  await closeBrowser();
  currentKey = key;
  const options = {
    headless: settings.headless,
    viewport: { width: 1280, height: 900 },
    ignoreHTTPSErrors: settings.ignoreHttps,
    locale: "zh-CN",
  };
  const channels = settings.channel === "auto" ? ["chrome", "msedge"] : [settings.channel];
  let lastError: unknown = null;
  for (const channel of channels) {
    try {
      context = await chromium.launchPersistentContext(settings.profileDir, {
        ...options,
        channel,
      });
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!context) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(
      "无法启动外部浏览器。请安装 Google Chrome 或 Microsoft Edge，或在 设置 → 浏览器 切回内置浏览器。" +
        (detail ? "\\n" + detail : ""),
    );
  }
  page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(15_000);
  return page;
}

function normalizeUrl(raw: string) {
  const input = String(raw ?? "").trim();
  if (!input) throw new Error("url 不能为空");
  if (input === "about:blank") return input;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(input) ? input : "http://" + input;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("无效的 URL: " + input);
  }
  if (!["http:", "https:", "file:"].includes(url.protocol)) {
    throw new Error("不支持的 URL 协议: " + url.protocol);
  }
  return url.href;
}

async function snapshot(active: Page) {
  await active.waitForLoadState("domcontentloaded").catch(() => {});
  await active.waitForTimeout(120);
  const data = await active.evaluate((selector) => {
    const visible = (el: Element) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
    };
    const nodes = [...document.querySelectorAll(selector)].filter(visible).slice(0, 150);
    nodes.forEach((el, index) => el.setAttribute("data-pi-ref", String(index)));
    const elements = nodes.map((el, index) => {
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute("type") || "";
      const name = (
        el.getAttribute("aria-label") ||
        (el as HTMLElement).innerText ||
        el.textContent ||
        el.getAttribute("placeholder") ||
        el.getAttribute("name") ||
        ""
      )
        .trim()
        .replace(/\\s+/g, " ")
        .slice(0, 140);
      let value = "";
      if ("value" in el && type !== "password") value = String((el as HTMLInputElement).value || "").slice(0, 140);
      return {
        index,
        tag,
        type,
        name,
        value,
        selector: '[data-pi-ref="' + index + '"]',
        disabled: Boolean((el as HTMLButtonElement).disabled),
        href: el.getAttribute("href") || "",
      };
    });
    return {
      url: location.href,
      title: document.title,
      text: (document.body ? document.body.innerText : "").slice(0, 12_000),
      elements,
    };
  }, INTERACTIVE);

  const lines = ["URL: " + data.url, "标题: " + (data.title || "(无)"), "", "可交互元素:"];
  if (!data.elements.length) lines.push("(无)");
  for (const item of data.elements) {
    const type = item.type ? " type=" + item.type : "";
    const value = item.value ? " value=" + JSON.stringify(item.value) : "";
    const disabled = item.disabled ? " [disabled]" : "";
    const href = item.href ? " href=" + item.href : "";
    lines.push(
      "[" + item.index + "] <" + item.tag + type + "> " + (item.name || "(无文本)") + value + disabled + href +
        "\\n    selector: " + item.selector,
    );
  }
  lines.push("", "页面文本:", data.text || "(空)");
  return { url: data.url, title: data.title, text: lines.join("\\n").slice(0, 12_000) };
}

async function externalRun(action: string, args: Record<string, unknown> = {}): Promise<Result> {
  if (action === "close") {
    await closeBrowser();
    return { ok: true, text: "外部浏览器已关闭（登录态/本地存储保留）" };
  }
  const active = await ensurePage();
  switch (action) {
    case "navigate":
      await active.goto(normalizeUrl(String(args.url ?? "")), {
        waitUntil: "domcontentloaded",
        timeout: 20_000,
      });
      return { ok: true, ...(await snapshot(active)) };
    case "snapshot":
      return { ok: true, ...(await snapshot(active)) };
    case "click":
      await active.locator(String(args.selector ?? "")).first().click({ timeout: 10_000 });
      await active.waitForTimeout(250);
      return { ok: true, ...(await snapshot(active)) };
    case "type": {
      await active.locator(String(args.selector ?? "")).first().fill(String(args.text ?? ""));
      if (args.submit) await active.keyboard.press("Enter");
      await active.waitForTimeout(200);
      return { ok: true, ...(await snapshot(active)) };
    }
    case "select": {
      const target = active.locator(String(args.selector ?? "")).first();
      const value = String(args.value ?? "");
      try {
        await target.selectOption({ value });
      } catch {
        await target.selectOption({ label: value });
      }
      await active.waitForTimeout(150);
      return { ok: true, ...(await snapshot(active)) };
    }
    case "press":
      await active.keyboard.press(String(args.key ?? "Enter"));
      await active.waitForTimeout(150);
      return { ok: true, ...(await snapshot(active)) };
    case "scroll":
      await active.mouse.move(640, 450);
      await active.mouse.wheel(Number(args.deltaX ?? 0), Number(args.deltaY ?? 600));
      await active.waitForTimeout(200);
      return { ok: true, text: "已滚动页面" };
    case "history": {
      const act = String(args.action ?? "back");
      if (act === "back") await active.goBack({ waitUntil: "domcontentloaded" });
      else if (act === "forward") await active.goForward({ waitUntil: "domcontentloaded" });
      else await active.reload({ waitUntil: "domcontentloaded" });
      return { ok: true, ...(await snapshot(active)) };
    }
    case "screenshot": {
      const data = await active.screenshot({ type: "png" });
      return { ok: true, data: data.toString("base64"), url: active.url(), title: await active.title() };
    }
    default:
      throw new Error("未知的浏览器操作: " + action);
  }
}

async function invoke(action: string, args: Record<string, unknown> = {}) {
  const settings = readSettings();
  if (!settings.enabled) {
    throw new Error("浏览器控制已关闭：打开 设置 → 浏览器 开启「允许 AI 控制」");
  }
  if (settings.channel === "builtin") return callBridge(action, args);
  return externalRun(action, args);
}

function textResult(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} };
}

function failure(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: "浏览器操作失败: " + message }],
    details: { error: message },
    isError: true,
  };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_shutdown" as any, async () => {
    await closeBrowser();
  });
  process.on("exit", () => {
    try {
      void context?.close();
    } catch {}
  });

  pi.registerTool({
    name: "browser_navigate",
    label: "Browser Navigate",
    description:
      "Open a URL in Pi Desktop's built-in browser (right panel) by default; if settings choose Chrome/Edge, an external Playwright browser is used instead. For frontend work: start the dev server first (pi-bg \\"npm run dev\\"), then navigate to the printed http://localhost:<port> URL. Returns a snapshot with stable selectors.",
    promptSnippet: "Open a URL in Pi Desktop's built-in browser and return the page snapshot",
    promptGuidelines: [
      "Use browser_navigate for frontend verification; navigate to the localhost URL printed by the dev server.",
      "After browser_navigate, read the snapshot and use the exact selector values it returns; never guess CSS selectors.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "http(s)://... or localhost:port/path (http:// is added)" }),
    }),
    async execute(_id, params) {
      try {
        const res = await invoke("navigate", { url: String((params as any).url ?? "") });
        return textResult(res.text ?? "已打开页面");
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_snapshot",
    label: "Browser Snapshot",
    description:
      "Read the current page: URL, title, visible interactive elements (buttons/links/inputs) with stable selectors, and page text. Use before clicking/typing and after actions that change the page.",
    promptSnippet: "Inspect the built-in browser page (interactive elements + text)",
    promptGuidelines: [
      "Call browser_snapshot after navigation and after any action that may change the DOM; use its selectors for the next click/type.",
    ],
    parameters: Type.Object({}),
    async execute() {
      try {
        return textResult((await invoke("snapshot")).text ?? "(空页面)");
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_click",
    label: "Browser Click",
    description:
      "Click an element by CSS selector (trusted mouse events). Returns the updated snapshot.",
    promptSnippet: "Click an element in the built-in browser",
    promptGuidelines: [
      "Use browser_click with a selector from the latest browser_snapshot; after clicking, read the returned snapshot instead of assuming navigation succeeded.",
    ],
    parameters: Type.Object({
      selector: Type.String({ description: "Selector from browser_snapshot" }),
    }),
    async execute(_id, params) {
      try {
        return textResult(
          (await invoke("click", { selector: String((params as any).selector ?? "") })).text ?? "已点击",
        );
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_type",
    label: "Browser Type",
    description:
      "Focus an input/textarea/contenteditable by selector, replace its contents with text, and optionally press Enter. Returns the updated snapshot.",
    promptSnippet: "Type into a form control in the built-in browser",
    promptGuidelines: [
      "Use browser_type for form inputs; pass submit:true to press Enter after typing. Read the returned snapshot to verify the value/result.",
    ],
    parameters: Type.Object({
      selector: Type.String({ description: "Input selector from browser_snapshot" }),
      text: Type.String({ description: "Text to type (replaces existing contents)" }),
      submit: Type.Optional(Type.Boolean({ description: "Press Enter after typing" })),
    }),
    async execute(_id, params) {
      try {
        return textResult(
          (await invoke("type", {
            selector: String((params as any).selector ?? ""),
            text: String((params as any).text ?? ""),
            submit: Boolean((params as any).submit),
          })).text ?? "已输入",
        );
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_select",
    label: "Browser Select",
    description: "Choose an option in a <select> by value or visible label. Returns the updated snapshot.",
    promptSnippet: "Select an option in the built-in browser",
    promptGuidelines: ["Use browser_select for native <select> controls; read the returned snapshot to verify."],
    parameters: Type.Object({
      selector: Type.String({ description: "Select selector from browser_snapshot" }),
      value: Type.String({ description: "Option value or visible label" }),
    }),
    async execute(_id, params) {
      try {
        return textResult(
          (await invoke("select", {
            selector: String((params as any).selector ?? ""),
            value: String((params as any).value ?? ""),
          })).text ?? "已选择",
        );
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_press",
    label: "Browser Press",
    description:
      "Press a key in the browser (Enter, Tab, Escape, ArrowDown, Control+A, ...). Useful for keyboard interactions and closing menus.",
    promptSnippet: "Press a keyboard key in the built-in browser",
    promptGuidelines: ["Use browser_press for keyboard shortcuts or to submit/close a menu; read the returned snapshot."],
    parameters: Type.Object({
      key: Type.String({ description: "Key or combination, e.g. Enter, Tab, Control+A" }),
    }),
    async execute(_id, params) {
      try {
        return textResult(
          (await invoke("press", { key: String((params as any).key ?? "Enter") })).text ?? "已按键",
        );
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_scroll",
    label: "Browser Scroll",
    description: "Scroll the browser viewport by deltaX/deltaY pixels (positive = down/right).",
    promptSnippet: "Scroll the built-in browser page",
    promptGuidelines: ["Use browser_scroll when the target is below the fold, then take a new browser_snapshot."],
    parameters: Type.Object({
      deltaY: Type.Optional(Type.Number({ description: "Vertical scroll amount in pixels" })),
      deltaX: Type.Optional(Type.Number({ description: "Horizontal scroll amount in pixels" })),
    }),
    async execute(_id, params) {
      try {
        const res = await invoke("scroll", {
          deltaY: Number((params as any).deltaY ?? 600),
          deltaX: Number((params as any).deltaX ?? 0),
        });
        return textResult(res.text ?? "已滚动页面");
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_history",
    label: "Browser History",
    description: "Navigate browser history: back, forward, or reload. Returns the updated snapshot.",
    promptSnippet: "Go back/forward or reload the built-in browser",
    promptGuidelines: ["Use browser_history after testing a navigation flow to return to the previous page."],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("back"), Type.Literal("forward"), Type.Literal("reload")]),
    }),
    async execute(_id, params) {
      try {
        return textResult(
          (await invoke("history", { action: String((params as any).action ?? "back") })).text ?? "已完成",
        );
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_screenshot",
    label: "Browser Screenshot",
    description:
      "Capture the browser viewport as a PNG image. Use for visual checks (layout, colors, responsive states); combine with browser_snapshot for exact selectors.",
    promptSnippet: "Capture a screenshot of the built-in browser",
    promptGuidelines: [
      "Use browser_screenshot when visual appearance matters; use browser_snapshot when you need selectors or text.",
    ],
    parameters: Type.Object({}),
    async execute() {
      try {
        const res = await invoke("screenshot");
        if (!res.ok || !res.data) throw new Error(res.error ?? "截图失败");
        return {
          content: [
            { type: "text" as const, text: "截图: " + (res.url ?? "") },
            { type: "image" as const, data: res.data, mimeType: "image/png" },
          ],
          details: { url: res.url, title: res.title },
        };
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_close",
    label: "Browser Close",
    description: "Close the AI browser (built-in panel or external Playwright window).",
    promptSnippet: "Close the browser used for testing",
    promptGuidelines: ["Use browser_close when finished testing to release resources."],
    parameters: Type.Object({}),
    async execute() {
      try {
        const res = await invoke("close");
        return textResult(res.text ?? "浏览器已关闭");
      } catch (err) {
        return failure(err);
      }
    },
  });
}
`;

function copyDir(source, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(source, target, { recursive: true });
}

export function installBrowserExtension(agentDir, playwrightSource) {
  try {
    const dir = path.join(agentDir, "extensions");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "browser-control.ts");
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (existing !== BROWSER_EXTENSION_SOURCE) fs.writeFileSync(file, BROWSER_EXTENSION_SOURCE);

    if (playwrightSource && fs.existsSync(path.join(playwrightSource, "package.json"))) {
      const version = JSON.parse(
        fs.readFileSync(path.join(playwrightSource, "package.json"), "utf8"),
      ).version;
      const marker = path.join(dir, "node_modules", ".playwright-version");
      const installed = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "";
      if (installed !== version) {
        copyDir(playwrightSource, path.join(dir, "node_modules", "playwright-core"));
        fs.writeFileSync(marker, version);
      }
    }
    return file;
  } catch (err) {
    process.stderr.write(`[browser-ext] 安装失败: ${err}\\n`);
    return null;
  }
}
