// 浏览器控制扩展（Pi Desktop 维护，勿手改）：用 Playwright 驱动外部 Chrome/Edge。
// 不自研 CDP 协议层——Playwright 负责启动浏览器、定位元素、可信输入、截图和
// 自动等待；这里只做薄工具适配，并把浏览器窗口留给用户看着跑（前端调试友好）。
import fs from "node:fs";
import path from "node:path";

export const BROWSER_EXTENSION_SOURCE = `// 由 Pi Desktop 维护（勿手改，会被重新生成）——Playwright 浏览器控制。
import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Settings = {
  enabled: boolean;
  channel: "chrome" | "msedge" | "auto";
  headless: boolean;
  ignoreHttps: boolean;
  profileDir: string;
};

const INTERACTIVE =
  'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[contenteditable="true"],[tabindex]';

function settingsFile() {
  const dir = process.env.PI_CODING_AGENT_DIR || process.env.HOME || ".";
  return path.join(dir, "browser-control.json");
}

function readSettings(): Settings {
  const fallback: Settings = {
    enabled: true,
    channel: "chrome",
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
      channel: ["chrome", "msedge", "auto"].includes(raw.channel) ? raw.channel : "chrome",
      headless: Boolean(raw.headless),
      ignoreHttps: Boolean(raw.ignoreHttps),
      profileDir: String(raw.profileDir || fallback.profileDir),
    };
  } catch {
    return fallback;
  }
}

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
  if (!settings.enabled) {
    throw new Error("浏览器控制已关闭：打开 设置 → 浏览器，开启「允许 AI 控制」");
  }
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
    // 持久化 profile：登录态/本地存储跨会话保留，便于反复调试同一站点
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
      "无法启动浏览器。请安装 Google Chrome 或 Microsoft Edge，或在 设置 → 浏览器 中切换浏览器。" +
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

async function actAndSnapshot(active: Page) {
  await active.waitForTimeout(250);
  return snapshot(active);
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
      "Open a URL in Chrome/Edge via Playwright. For frontend work: start the dev server first (pi-bg \\"npm run dev\\"), then navigate to the printed http://localhost:<port> URL. The browser window stays open for the user. Returns a snapshot with stable selectors for click/type.",
    promptSnippet: "Open a URL in Playwright-controlled Chrome and return the page snapshot",
    promptGuidelines: [
      "Use browser_navigate for frontend verification; navigate to the localhost URL printed by the dev server.",
      "After navigation, read the snapshot and use the exact selector values it returns; never guess CSS selectors.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "http(s)://... or localhost:port/path (http:// is added)" }),
    }),
    async execute(_id, params) {
      try {
        const active = await ensurePage();
        await active.goto(normalizeUrl(String((params as any).url ?? "")), {
          waitUntil: "domcontentloaded",
          timeout: 20_000,
        });
        const snap = await snapshot(active);
        return textResult(snap.text);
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
    promptSnippet: "Inspect the Playwright browser page (interactive elements + text)",
    promptGuidelines: [
      "Call browser_snapshot after navigation and after any action that may change the DOM; use its selectors for the next click/type.",
    ],
    parameters: Type.Object({}),
    async execute() {
      try {
        return textResult((await snapshot(await ensurePage())).text);
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_click",
    label: "Browser Click",
    description:
      "Click an element by CSS selector (Playwright trusted click; waits for actionability). Returns the updated snapshot.",
    promptSnippet: "Click an element in the Playwright browser",
    promptGuidelines: [
      "Use browser_click with a selector from the latest browser_snapshot; after clicking, read the returned snapshot instead of assuming navigation succeeded.",
    ],
    parameters: Type.Object({
      selector: Type.String({ description: "Selector from browser_snapshot" }),
    }),
    async execute(_id, params) {
      try {
        const active = await ensurePage();
        await active.locator(String((params as any).selector ?? "")).first().click({ timeout: 10_000 });
        return textResult((await actAndSnapshot(active)).text);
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
    promptSnippet: "Type into a form control in the Playwright browser",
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
        const active = await ensurePage();
        await active.locator(String((params as any).selector ?? "")).first().fill(String((params as any).text ?? ""));
        if ((params as any).submit) await active.keyboard.press("Enter");
        return textResult((await actAndSnapshot(active)).text);
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_select",
    label: "Browser Select",
    description: "Choose an option in a <select> by value or visible label. Returns the updated snapshot.",
    promptSnippet: "Select an option in the Playwright browser",
    promptGuidelines: ["Use browser_select for native <select> controls; read the returned snapshot to verify."],
    parameters: Type.Object({
      selector: Type.String({ description: "Select selector from browser_snapshot" }),
      value: Type.String({ description: "Option value or visible label" }),
    }),
    async execute(_id, params) {
      try {
        const active = await ensurePage();
        const target = active.locator(String((params as any).selector ?? "")).first();
        const value = String((params as any).value ?? "");
        try {
          await target.selectOption({ value });
        } catch {
          await target.selectOption({ label: value });
        }
        return textResult((await actAndSnapshot(active)).text);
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
    promptSnippet: "Press a keyboard key in the Playwright browser",
    promptGuidelines: ["Use browser_press for keyboard shortcuts or to submit/close a menu; read the returned snapshot."],
    parameters: Type.Object({
      key: Type.String({ description: "Playwright key or combination, e.g. Enter, Tab, Control+A" }),
    }),
    async execute(_id, params) {
      try {
        const active = await ensurePage();
        await active.keyboard.press(String((params as any).key ?? "Enter"));
        return textResult((await actAndSnapshot(active)).text);
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_scroll",
    label: "Browser Scroll",
    description: "Scroll the browser viewport by deltaX/deltaY pixels (positive = down/right).",
    promptSnippet: "Scroll the Playwright browser page",
    promptGuidelines: ["Use browser_scroll when the target is below the fold, then take a new browser_snapshot."],
    parameters: Type.Object({
      deltaY: Type.Optional(Type.Number({ description: "Vertical scroll amount in pixels" })),
      deltaX: Type.Optional(Type.Number({ description: "Horizontal scroll amount in pixels" })),
    }),
    async execute(_id, params) {
      try {
        const active = await ensurePage();
        await active.mouse.move(640, 450);
        await active.mouse.wheel(Number((params as any).deltaX ?? 0), Number((params as any).deltaY ?? 600));
        await active.waitForTimeout(200);
        return textResult("已滚动页面");
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_history",
    label: "Browser History",
    description: "Navigate browser history: back, forward, or reload. Returns the updated snapshot.",
    promptSnippet: "Go back/forward or reload the Playwright browser",
    promptGuidelines: ["Use browser_history after testing a navigation flow to return to the previous page."],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("back"), Type.Literal("forward"), Type.Literal("reload")]),
    }),
    async execute(_id, params) {
      try {
        const active = await ensurePage();
        const action = String((params as any).action ?? "back");
        if (action === "back") await active.goBack({ waitUntil: "domcontentloaded" });
        else if (action === "forward") await active.goForward({ waitUntil: "domcontentloaded" });
        else await active.reload({ waitUntil: "domcontentloaded" });
        return textResult((await actAndSnapshot(active)).text);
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
    promptSnippet: "Capture a screenshot of the Playwright browser",
    promptGuidelines: [
      "Use browser_screenshot when visual appearance matters; use browser_snapshot when you need selectors or text.",
    ],
    parameters: Type.Object({}),
    async execute() {
      try {
        const active = await ensurePage();
        const data = await active.screenshot({ type: "png" });
        return {
          content: [
            { type: "text" as const, text: "截图: " + active.url() },
            { type: "image" as const, data: data.toString("base64"), mimeType: "image/png" },
          ],
          details: { url: active.url(), title: await active.title() },
        };
      } catch (err) {
        return failure(err);
      }
    },
  });

  pi.registerTool({
    name: "browser_close",
    label: "Browser Close",
    description: "Close the Playwright-controlled browser window (profile/cookies are kept).",
    promptSnippet: "Close the Playwright browser",
    promptGuidelines: ["Use browser_close when finished testing to release resources."],
    parameters: Type.Object({}),
    async execute() {
      try {
        await closeBrowser();
        return textResult("浏览器已关闭（登录态/本地存储保留）");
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

    // Playwright 是纯 JS 包（浏览器用系统 Chrome/Edge），按版本幂等复制到扩展目录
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
