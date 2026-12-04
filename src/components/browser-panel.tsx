import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CrosshairIcon,
  Maximize2Icon,
  Minimize2Icon,
  RotateCwIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

// Electron's <webview> is not in React's intrinsic element list.
const Webview = "webview" as unknown as React.FC<Record<string, unknown>>;

// 页面内元素选择器（参考 ZCode 的 useWebElementPicker / webElementPickerScript）：
// - 悬停高亮 + 顶部提示；
// - 点击返回 {status:"selected", element}，Esc 返回 {status:"cancelled"}；
// - 在 window 上登记 cancel()，宿主可随时取消（Esc、切换页面、关闭面板）；
// - 结束时清理监听与 DOM，避免"选定模式卡住"。
// 用 .toString() 注入页面：函数体只能依赖参数与页面全局对象。
type PickerResult = { status: "selected" | "cancelled"; element?: Record<string, unknown> };

function elementPickerMain() {
  const stateKey = "__piElementPicker";
  const record = window as unknown as Record<string, { cancel?: () => void } | undefined>;
  record[stateKey]?.cancel?.();

  const box = document.createElement("div");
  Object.assign(box.style, {
    position: "fixed",
    zIndex: "2147483647",
    pointerEvents: "none",
    border: "2px solid #6366f1",
    background: "rgba(99, 102, 241, 0.15)",
    borderRadius: "4px",
    boxShadow: "0 0 0 9999px rgba(15, 23, 42, 0.08)",
    transition: "all 0.06s",
    display: "none",
    left: "0",
    top: "0",
  });
  const tip = document.createElement("div");
  tip.textContent = "点击页面元素插入引用 · Esc 取消";
  Object.assign(tip.style, {
    position: "fixed",
    zIndex: "2147483647",
    pointerEvents: "none",
    top: "12px",
    left: "50%",
    transform: "translateX(-50%)",
    padding: "6px 14px",
    borderRadius: "9999px",
    background: "rgba(17, 24, 39, 0.92)",
    border: "1px solid rgba(255,255,255,0.14)",
    color: "#f9fafb",
    font: "12px/1.4 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    boxShadow: "0 10px 26px rgba(15, 23, 42, 0.3)",
    whiteSpace: "nowrap",
  });
  document.documentElement.append(box, tip);

  let hovered: Element | null = null;
  let finish: (result: PickerResult) => void = () => {};
  let settled = false;

  const cssPath = (el: Element) => {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    for (let node: Element | null = el; node && node.nodeType === 1 && parts.length < 5; node = node.parentElement) {
      const tag = node.tagName.toLowerCase();
      const parent = node.parentElement;
      let part = tag;
      if (parent) {
        const same = [...parent.children].filter((child) => child.tagName === node.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      if (tag === "body") break;
    }
    return parts.join(" > ");
  };

  const collect = (el: Element) => {
    const rect = el.getBoundingClientRect();
    const className = typeof el.className === "string" ? el.className.trim().slice(0, 200) : "";
    return {
      selector: cssPath(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      className,
      role: el.getAttribute("role") || "",
      text: ((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 400),
      url: location.href,
      title: document.title,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      },
    };
  };

  const onMove = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element) || target === box || target === tip) return;
    hovered = target;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      box.style.display = "none";
      return;
    }
    box.style.display = "block";
    box.style.left = rect.left + "px";
    box.style.top = rect.top + "px";
    box.style.width = rect.width + "px";
    box.style.height = rect.height + "px";
  };

  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (!hovered) {
      finish({ status: "cancelled" });
      return;
    }
    finish({ status: "selected", element: collect(hovered) });
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    finish({ status: "cancelled" });
  };

  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);
  document.documentElement.style.cursor = "crosshair";

  return new Promise<PickerResult>((resolve) => {
    finish = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("mousemove", onMove, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
      document.documentElement.style.cursor = "";
      box.remove();
      tip.remove();
      delete record[stateKey];
      resolve(result);
    };
    record[stateKey] = { cancel: () => finish({ status: "cancelled" }) };
  });
}

const PICKER_SCRIPT = `(${elementPickerMain.toString()})()`;
const CANCEL_PICKER_SCRIPT = `(() => {
  const picker = window.__piElementPicker;
  if (picker && typeof picker.cancel === "function") picker.cancel();
  return "cancelled";
})()`;

type PickedElement = {
  selector: string;
  tag: string;
  id?: string;
  className?: string;
  role?: string;
  text?: string;
  url?: string;
  title?: string;
  rect?: { x: number; y: number; w: number; h: number };
};

function referenceText(el: PickedElement) {
  return [
    "我在内置浏览器里选中了页面元素：",
    el.url ? `- URL: ${el.url}` : "",
    el.title ? `- 标题: ${el.title}` : "",
    `- 元素: <${el.tag}> \`${el.selector}\``,
    el.id ? `- id: ${el.id}` : "",
    el.text ? `- 文本: ${el.text.slice(0, 200)}` : "",
    "请基于这个元素进行操作。",
  ]
    .filter(Boolean)
    .join("\n");
}

type WebviewNode = HTMLElement & {
  getWebContentsId?: () => number;
  executeJavaScript?: (code: string) => Promise<unknown>;
};

export function BrowserPanel({
  cwd,
  expanded = false,
  onReference,
  onToggleExpand,
}: {
  cwd: string;
  // 面板放大：右侧栏占大半个窗口，方便看页面（AI 操作时也能看清）
  expanded?: boolean;
  onToggleExpand?: () => void;
  // 把选中的元素引用插进输入框（用户在页面上拾取后点「引用」）
  onReference?: (text: string) => void;
}) {
  const [url, setUrl] = useState("about:blank");
  const [input, setInput] = useState("https://");
  const [picked, setPicked] = useState<PickedElement | null>(null);
  const [picking, setPicking] = useState(false);
  const [copied, setCopied] = useState(false);
  // 取消/卸载时要用：state 异步，ref 保证同一 tick 内也能判断
  const pickingRef = useRef(false);
  const view = useRef<WebviewNode | null>(null);

  const cancelPick = useCallback(async () => {
    pickingRef.current = false;
    setPicking(false);
    const node = view.current as unknown as
      | { executeJavaScript?: (code: string) => Promise<unknown> }
      | null;
    try {
      await node?.executeJavaScript?.(CANCEL_PICKER_SCRIPT);
    } catch {
      // 页面已导航/销毁时取消脚本会失败，忽略即可
    }
  }, []);

  // 把 webview 的 guest webContents 注册给主进程：AI 的 browser_* 工具靠它
  // 驱动右侧这个内置浏览器（不是另开外部 Chrome）。
  useEffect(() => {
    const node = view.current;
    let id: number | null = null;
    const register = () => {
      try {
        const next = node?.getWebContentsId?.();
        if (next) {
          id = next;
          void window.pi.browser.register(next);
        }
      } catch {}
    };
    node?.addEventListener("dom-ready", register);
    register();
    return () => {
      node?.removeEventListener("dom-ready", register);
      if (id) void window.pi.browser.unregister(id);
    };
  }, [url]);

  // 地址栏跟随 AI/页面内导航，但不改 key（避免重挂载打断运行中的页面）
  useEffect(() => {
    const node = view.current;
    if (!node) return;
    const onNavigate = (event: Event) => {
      const next = (event as unknown as { url?: string }).url;
      if (typeof next === "string") setInput(next);
      // 页面导航后注入的选择器已随旧文档销毁，同步收起选取态
      if (pickingRef.current) void cancelPick();
    };
    node.addEventListener("did-navigate", onNavigate);
    node.addEventListener("did-navigate-in-page", onNavigate);
    return () => {
      node.removeEventListener("did-navigate", onNavigate);
      node.removeEventListener("did-navigate-in-page", onNavigate);
    };
  }, [url, cancelPick]);

  const go = () => {
    void cancelPick();
    setPicked(null);
    const next = /^[a-z]+:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`;
    setUrl(next);
  };

  const call = (method: string) => {
    const node = view.current as unknown as {
      [key: string]: (() => void) | undefined;
    } | null;
    node?.[method]?.();
  };

  const pick = async () => {
    if (pickingRef.current) {
      await cancelPick();
      return;
    }
    const node = view.current as unknown as
      | { executeJavaScript?: (code: string) => Promise<unknown> }
      | null;
    if (!node?.executeJavaScript) return;
    pickingRef.current = true;
    setPicking(true);
    setPicked(null);
    try {
      const result = (await node.executeJavaScript(PICKER_SCRIPT)) as {
        status?: string;
        element?: PickedElement;
      } | null;
      if (!pickingRef.current) return;
      if (result?.status === "selected" && result.element) setPicked(result.element);
    } catch {
      // 注入失败（页面未加载完/已导航）时保持静默，按钮可再次点击
    } finally {
      if (pickingRef.current) {
        pickingRef.current = false;
        setPicking(false);
      }
    }
  };

  // 焦点在外层工具栏时 Esc 也能取消（页面内由注入脚本处理）
  useEffect(() => {
    if (!picking) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      void cancelPick();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picking, cancelPick]);

  // 卸载/切页时清掉全局选择态，避免残留的监听把页面点击吞掉
  useEffect(() => () => void cancelPick(), [cancelPick]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5">
        <Button onClick={() => call("goBack")} size="icon-sm" variant="ghost">
          <ArrowLeftIcon className="size-3.5" />
        </Button>
        <Button onClick={() => call("goForward")} size="icon-sm" variant="ghost">
          <ArrowRightIcon className="size-3.5" />
        </Button>
        <Button onClick={() => call("reload")} size="icon-sm" variant="ghost">
          <RotateCwIcon className="size-3.5" />
        </Button>
        <Input
          className="h-7 flex-1 font-mono text-[11px]"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") go();
          }}
          placeholder="https://"
          value={input}
        />
        <Button
          className={cn(picking && "bg-primary/15 text-primary")}
          onClick={() => void pick()}
          size="icon-sm"
          title={picking ? "取消选取（Esc）" : "选取页面元素并引用到输入框"}
          variant="ghost"
        >
          <CrosshairIcon className="size-3.5" />
        </Button>
        {onToggleExpand ? (
          <Button
            onClick={onToggleExpand}
            size="icon-sm"
            title={expanded ? "还原面板宽度" : "放大浏览器面板"}
            variant="ghost"
          >
            {expanded ? (
              <Minimize2Icon className="size-3.5" />
            ) : (
              <Maximize2Icon className="size-3.5" />
            )}
          </Button>
        ) : null}
      </div>

      {picking ? (
        <div className="flex shrink-0 items-center gap-2 border-b bg-primary/10 px-2 py-1 text-[11px] text-primary">
          <CrosshairIcon className="size-3 shrink-0" />
          <span className="min-w-0 flex-1 truncate">选取中：点击页面元素，Esc 或再次点准星取消</span>
          <Button className="h-5 px-1.5 text-[11px]" onClick={() => void cancelPick()} size="sm" variant="ghost">
            取消
          </Button>
        </div>
      ) : null}

      {picked ? (
        <div className="shrink-0 border-b bg-muted/40 px-2 py-1.5 text-[11px]" data-picked-element>
          <div className="flex items-center gap-1">
            <span className="shrink-0 rounded bg-primary/15 px-1 py-0.5 font-mono text-[10px] text-primary">
              {picked.tag}
            </span>
            <code className="min-w-0 flex-1 truncate text-muted-foreground" title={picked.selector}>
              {picked.selector}
            </code>
            <Button
              className="h-5 shrink-0 px-1"
              onClick={() => setPicked(null)}
              size="sm"
              title="关闭引用"
              variant="ghost"
            >
              <XIcon className="size-3" />
            </Button>
          </div>
          {picked.text ? (
            <p className="mt-0.5 line-clamp-2 text-muted-foreground">{picked.text}</p>
          ) : null}
          <div className="mt-1 flex items-center gap-1.5">
            {onReference ? (
              <Button
                className="h-6 px-2 text-[11px]"
                onClick={() => onReference(referenceText(picked))}
                size="sm"
              >
                引用到输入框
              </Button>
            ) : null}
            <Button
              className="h-6 px-2 text-[11px]"
              onClick={async () => {
                if (await copyText(picked.selector)) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }
              }}
              size="sm"
              variant="ghost"
            >
              {copied ? <CheckIcon className="mr-1 size-3" /> : null}
              {copied ? "已复制" : "复制 selector"}
            </Button>
          </div>
        </div>
      ) : null}

      <Webview
        className="min-h-0 flex-1 bg-background"
        key={url}
        partition="persist:browser"
        ref={view}
        src={url}
        // The docs pages and localhost previews both need this to behave like a tab.
        allowpopups="true"
        style={{ display: "flex" }}
      />
      <p className="shrink-0 border-t px-2 py-1 font-mono text-[10px] text-muted-foreground">
        {cwd}
      </p>
    </div>
  );
}
