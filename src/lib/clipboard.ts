// 剪贴板兜底：Chromium 的 navigator.clipboard.writeText 在窗口失焦时会抛
// NotAllowedError（后台/刚切回来的窗口很常见），Streamdown 等第三方组件的
// 复制按钮捕获后静默失败，表现就是"点了复制没反应"。
// 这里统一给 navigator.clipboard 打补丁：原生路径失败时改走主进程
// （Electron clipboard 模块，不受焦点限制）。主聊天、文件预览、表格、代码块
// 与 Streamdown 自带的复制按钮都会经过这里，无需逐个改。

let patched = false;

/** 复制文本：原生 API 优先，失败时兜底到主进程。 */
export async function copyText(text: string): Promise<boolean> {
  const value = String(text ?? "");
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // 失焦 / 权限问题：走主进程
  }
  try {
    const res = await window.pi.copyText(value);
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

/** 把补丁装在 navigator.clipboard 上；应用启动时调用一次。 */
export function installClipboardFallback() {
  if (patched || typeof navigator === "undefined") return;
  const clipboard = navigator.clipboard;
  if (!clipboard) return;
  patched = true;

  const nativeWriteText = clipboard.writeText?.bind(clipboard);
  try {
    Object.defineProperty(clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => {
        const value = String(text ?? "");
        try {
          if (!nativeWriteText) throw new Error("clipboard unavailable");
          await nativeWriteText(value);
        } catch {
          await window.pi.copyText(value);
        }
      },
    });
  } catch {
    // 某些平台 Clipboard 是只读代理：自家按钮仍会走 copyText()
  }

  // Streamdown 的表格复制走 navigator.clipboard.write([ClipboardItem])；
  // 原生失败时把 text/plain 内容交给主进程。
  const nativeWrite = clipboard.write?.bind(clipboard);
  try {
    Object.defineProperty(clipboard, "write", {
      configurable: true,
      value: async (items: ClipboardItem[]) => {
        try {
          if (!nativeWrite) throw new Error("clipboard unavailable");
          await nativeWrite(items);
        } catch {
          const texts: string[] = [];
          for (const item of items ?? []) {
            try {
              texts.push(await (await item.getType("text/plain")).text());
            } catch {
              // 非文本 item 忽略
            }
          }
          if (!texts.length) throw new Error("no text to copy");
          await window.pi.copyText(texts.join("\n"));
        }
      },
    });
  } catch {
    // 同上
  }
}
