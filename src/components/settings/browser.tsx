// 浏览器控制设置：默认驱动右侧内置浏览器；也可以切到系统 Chrome/Edge
// （Playwright，不下载额外 Chromium）。设置在 agent 目录的 browser-control.json
// 里，扩展每次调用前读取，改完立即生效。
import { useEffect, useState } from "react";
import { CheckIcon, ExternalLinkIcon, Loader2Icon, Trash2Icon } from "lucide-react";
import { Section } from "@/components/settings/shared";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { BrowserSettings } from "@/lib/pi";

export function BrowserControlPanel() {
  const confirm = useConfirm();
  const [settings, setSettings] = useState<BrowserSettings | null>(null);
  const [saved, setSaved] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    window.pi.browser
      .settings()
      .then(setSettings)
      .catch((err: Error) => setError(err.message));
  }, []);

  const update = async (patch: Partial<BrowserSettings>) => {
    if (!settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    setError(null);
    try {
      await window.pi.browser.saveSettings(patch);
      setSaved(true);
      setTimeout(() => setSaved(false), 1200);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const clear = async () => {
    const ok = await confirm({
      title: "清除浏览器数据？",
      description:
        "会删除 AI 浏览器的 Cookie、登录态、localStorage 和缓存。请先关闭 AI 打开的 Chrome/Edge 窗口，否则可能删除失败。",
      confirmText: "清除全部",
      destructive: true,
    });
    if (!ok) return;
    setClearing(true);
    setError(null);
    const res = await window.pi.browser.clearData().catch((err: Error) => ({ ok: false, error: err.message }));
    setClearing(false);
    if (!res?.ok) setError(res?.error ?? "清除失败");
  };

  if (!settings) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2Icon className="size-3.5 animate-spin" />
        读取浏览器设置…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Section
        title="浏览器控制"
        hint="让模型打开并操作浏览器。默认使用右侧内置浏览器（可随时拖宽/放大查看）；也可以切到系统 Chrome/Edge，浏览器窗口会真实打开。"
      >
        <div className="flex items-center gap-3 border-b py-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">允许 AI 控制浏览器</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              关闭后 browser_* 工具会直接报错；不影响你手动打开内置浏览器。
            </div>
          </div>
          <Switch checked={settings.enabled} onCheckedChange={(value) => void update({ enabled: value })} />
        </div>

        <div className="flex items-center gap-3 border-b py-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">默认浏览器</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              内置浏览器跟随右侧面板；外部模式用系统 Chrome/Edge（不额外下载 Chromium）。
            </div>
          </div>
          <Select value={settings.channel} onValueChange={(value) => void update({ channel: value as BrowserSettings["channel"] })}>
            <SelectTrigger className="h-7 w-36 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="builtin">内置浏览器</SelectItem>
              <SelectItem value="chrome">Google Chrome</SelectItem>
              <SelectItem value="msedge">Microsoft Edge</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-3 border-b py-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">无头模式</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              开启后不显示浏览器窗口，适合 CI；日常开发建议关闭，能看到实际操作。
            </div>
          </div>
          <Switch checked={settings.headless} onCheckedChange={(value) => void update({ headless: value })} />
        </div>

        <div className="flex items-center gap-3 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">忽略 HTTPS 证书错误</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              仅影响 AI 浏览器，用于自签名证书的本地/内网页面。
            </div>
          </div>
          <Switch checked={settings.ignoreHttps} onCheckedChange={(value) => void update({ ignoreHttps: value })} />
        </div>
      </Section>

      <Section
        title="浏览器数据"
        hint={`Playwright profile：${settings.profileDir}`}
      >
        <div className="flex items-center gap-3 py-2">
          <div className="min-w-0 flex-1 text-[11px] text-muted-foreground">
            清除内置浏览器的 Cookie、登录态、localStorage 和缓存（外部模式同时清 Playwright profile）。
          </div>
          <Button
            className="shrink-0 text-destructive"
            disabled={clearing}
            onClick={() => void clear()}
            size="sm"
            variant="outline"
          >
            {clearing ? <Loader2Icon className="mr-1 size-3 animate-spin" /> : <Trash2Icon className="mr-1 size-3" />}
            清除全部数据
          </Button>
        </div>
      </Section>

      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <ExternalLinkIcon className="size-3" />
        前端调试流程：先用 <code className="rounded bg-muted px-1">pi-bg "npm run dev"</code> 起服务，
        再让模型 browser_navigate 到 localhost 地址。
        {saved ? (
          <span className="ml-auto flex items-center gap-1 text-emerald-500">
            <CheckIcon className="size-3" /> 已保存
          </span>
        ) : null}
      </div>
      {error ? <div className="text-[11px] text-destructive">{error}</div> : null}
    </div>
  );
}
