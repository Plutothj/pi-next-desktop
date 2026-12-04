import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { CfgSnapshot, ExtensionStatus } from "@/lib/pi";
import { Section } from "./shared";

const baseName = (file: string) => file.split(/[\\/]/).filter(Boolean).pop() ?? file;

const relTime = (at?: number) => {
  if (!at) return "未知";
  const diff = Date.now() - at;
  if (diff < 60_000) return `${Math.max(1, Math.round(diff / 1000))} 秒前`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  return new Date(at).toLocaleString();
};

// extracted from settings-dialog.tsx
export function ExtensionsPanel({
  cfg,
  onApply,
}: {
  cfg: CfgSnapshot;
  onApply: (r: { ok: boolean; error?: string }) => Promise<void>;
}) {
  const entries = Array.isArray(cfg.settings.extensions) ? (cfg.settings.extensions as string[]) : [];
  const builtin = ["builtin:mcp", "builtin:llama.cpp", "builtin:codemode", "builtin:tool-search"];
  const [status, setStatus] = useState<ExtensionStatus | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const next = await window.pi.extensions.status().catch(() => null);
    setStatus(next);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = (name: string, enabled: boolean) => {
    const rest = entries.filter((entry) => entry !== `-${name}` && entry !== `+${name}`);
    const next = enabled ? [...rest, `+${name}`] : [...rest, `-${name}`];
    window.pi.cfg.setSetting({ extensions: next }).then((r) => onApply(r ?? { ok: true }));
  };

  // 健康快照里的工具/命令按来源文件分组，用来判断目录扩展到底有没有注册东西
  const bySource = useMemo(() => {
    const map = new Map<string, { tools: string[]; commands: string[] }>();
    const push = (source: string | null | undefined, kind: "tools" | "commands", name: string) => {
      if (!source) return;
      const entry = map.get(source) ?? { tools: [], commands: [] };
      entry[kind].push(name);
      map.set(source, entry);
    };
    for (const tool of status?.health?.tools ?? []) push(tool.source, "tools", tool.name);
    for (const command of status?.health?.commands ?? []) push(command.source, "commands", command.name);
    return map;
  }, [status]);

  const activeTools = new Set(status?.health?.activeTools ?? []);
  const pkgs = cfg.packages.filter((p) => p.resources.extensions > 0 || p.installed);
  const extLogs = status?.logs.filter((line) =>
    /extension|plan-mode|desktop-health|browser-ext|pi-stderr/i.test(line),
  );
  // 命令来源拆分：技能也会注册成 /skill:name，所以 82 个命令不等于 82 个扩展命令
  const commandKinds = { extension: 0, skill: 0, prompt: 0 };
  for (const command of status?.health?.commands ?? []) {
    if (command.kind === "skill") commandKinds.skill += 1;
    else if (command.kind === "prompt") commandKinds.prompt += 1;
    else commandKinds.extension += 1;
  }
  // 目录扩展的来源可能是目录里的任意文件（如 pi-mobile/index.ts），按前缀归组
  const lookupSource = (file: { path: string; dir: boolean }) => {
    const exact = bySource.get(file.path) ?? bySource.get(file.path.replace(/[\\/]/g, "/"));
    if (exact) return exact;
    if (!file.dir) return undefined;
    const prefix = `${file.path.replace(/[\\/]/g, "/").replace(/\/+$/, "")}/`;
    const merged = { tools: [] as string[], commands: [] as string[] };
    for (const [source, entry] of bySource) {
      if (source.replace(/[\\/]/g, "/").startsWith(prefix)) {
        merged.tools.push(...entry.tools);
        merged.commands.push(...entry.commands);
      }
    }
    return merged.tools.length || merged.commands.length ? merged : undefined;
  };
  // 不注册工具/命令、但确实在工作的应用内扩展：不要用「未注册」误导用户
  const SPECIAL_SOURCES: Record<string, string> = {
    "desktop-health.ts": "健康快照提供者",
    "auto-router.ts": "虚拟模型提供者",
    "pi-mobile": "远程访问模块",
  };

  return (
    <div className="space-y-8">
      <Section
        hint="desktop-health 扩展在会话启动/回合结束时写入的快照：这里能看到 pi 实际注册了哪些工具与命令、分别来自哪个扩展。"
        title="加载自检"
      >
        <div className="rounded-xl border bg-card/40 px-5 py-3.5">
          <div className="flex items-center gap-2">
            {status?.health?.error ? (
              <AlertTriangleIcon className="size-4 shrink-0 text-amber-500" />
            ) : (
              <CheckCircle2Icon className="size-4 shrink-0 text-emerald-500" />
            )}
            <span className="min-w-0 flex-1 text-sm">
              {status?.health
                ? status.health.error
                  ? "健康快照写入失败"
                  : `已注册 ${status.health.tools?.length ?? 0} 个工具（当前激活 ${activeTools.size}） · ${status.health.commands?.length ?? 0} 个命令`
                : "还没有健康快照（新会话启动后生成）"}
            </span>
            <Button
              className="h-7 shrink-0 px-2 text-[11px]"
              disabled={loading}
              onClick={() => void load()}
              size="sm"
              variant="ghost"
            >
              {loading ? (
                <Loader2Icon className="mr-1 size-3 animate-spin" />
              ) : (
                <RefreshCwIcon className="mr-1 size-3" />
              )}
              刷新
            </Button>
          </div>
          {status?.health ? (
            <div className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
              <p>
                更新于 {relTime(status.health.updatedAt)}
                {status.health.sessionFile ? ` · 会话 ${baseName(status.health.sessionFile)}` : ""}
              </p>
              {status.health.commands?.length ? (
                <p>
                  命令构成：扩展 {commandKinds.extension} · 技能 {commandKinds.skill} · 模板{" "}
                  {commandKinds.prompt}（技能注册为 /skill:名称，所以数量看起来多）
                </p>
              ) : null}
              {status.health.error ? <p className="text-destructive">{status.health.error}</p> : null}
            </div>
          ) : null}
        </div>

        {status?.health?.tools?.length ? (
          <div className="space-y-2 rounded-xl border bg-card/40 px-5 py-3.5">
            <p className="text-xs font-medium">模型可用的工具</p>
            <div className="flex flex-wrap gap-1.5">
              {status.health.tools.map((tool) => (
                <span
                  className="flex items-center gap-1 rounded-md border bg-background/60 px-1.5 py-0.5 font-mono text-[10px]"
                  key={tool.name}
                  title={`${tool.name} · 来源：${tool.source ?? "未知"} · ${
                    activeTools.has(tool.name) ? "当前激活" : "已注册但未激活"
                  }${tool.exposure ? ` · ${tool.exposure}` : ""}`}
                >
                  {activeTools.has(tool.name) ? (
                    <span className="size-1.5 rounded-full bg-emerald-500" />
                  ) : (
                    <span className="size-1.5 rounded-full bg-muted-foreground/40" />
                  )}
                  {tool.name}
                </span>
              ))}
            </div>
            <p className="text-[10px] text-muted-foreground">
              绿点 = 当前会话激活；灰点 = 已注册但未激活。常见灰点：powershell（Windows
              备选 shell，默认用 bash）、codemode / tool_search（按设置与模型能力启用）、
              以及 deferred / 实验性工具。未激活不是加载失败。
            </p>
          </div>
        ) : null}
      </Section>

      <Section
        hint="<AGENT_DIR>/extensions 下由应用安装或你手动放入的扩展文件/目录。"
        title="目录扩展"
      >
        {!status ? (
          <p className="text-xs text-muted-foreground">读取中…</p>
        ) : status.files.length === 0 ? (
          <p className="text-xs text-muted-foreground">扩展目录为空。</p>
        ) : (
          status.files.map((file) => {
            const entry = lookupSource(file);
            const count = (entry?.tools.length ?? 0) + (entry?.commands.length ?? 0);
            const name = baseName(file.name);
            const special =
              name === "desktop-health.ts"
                ? status?.health
                  ? "健康快照运行中"
                  : "等待健康快照"
                : SPECIAL_SOURCES[name];
            const label =
              count > 0 ? `已注册 ${count} 项` : special ?? "无工具/命令";
            return (
              <div className="flex items-center gap-4 rounded-xl border bg-card/40 px-5 py-3.5" key={file.path}>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">{baseName(file.name)}</p>
                  <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={file.path}>
                    {file.path}
                  </p>
                  {count > 0 ? (
                    <p className="mt-0.5 text-[10px] text-muted-foreground">
                      {entry?.tools.length ? `${entry.tools.length} 个工具` : ""}
                      {entry?.tools.length && entry?.commands.length ? " · " : ""}
                      {entry?.commands.length ? `${entry.commands.length} 个命令` : ""}
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0 text-right">
                  <Badge variant={count > 0 || special ? "secondary" : "outline"}>{label}</Badge>
                  <p className="mt-1 text-[10px] text-muted-foreground">
                    {file.dir ? "目录" : `${Math.max(1, Math.round((file.bytes ?? 0) / 1024))} KB`} ·{" "}
                    {relTime(file.mtime)}
                  </p>
                </div>
              </div>
            );
          })
        )}
        <p className="text-[10px] text-muted-foreground">
          「无工具/命令」不一定是坏事：desktop-health 只写快照、auto-router 只注册虚拟模型、
          pi-mobile 通过命令提供服务；这类扩展仍会在标题/状态里标出用途。目录扩展按目录
          前缀归组（例如 pi-mobile/index.ts 也算 pi-mobile 的）。只要上面的健康快照在更新，
          说明扩展加载流程正常。
        </p>
      </Section>

      <Section hint="settings.json 的 packages（npm 包/本地路径）。包里的扩展会注册到上方工具列表。" title="已安装包">
        {pkgs.length === 0 ? (
          <p className="text-xs text-muted-foreground">没有安装任何扩展包。</p>
        ) : (
          pkgs.map((pkg) => (
            <div className="flex items-center gap-4 rounded-xl border bg-card/40 px-5 py-3.5" key={pkg.source}>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">{pkg.name || pkg.source}</p>
                <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{pkg.source}</p>
              </div>
              <div className="shrink-0 text-right">
                <Badge variant={pkg.installed ? "secondary" : "destructive"}>
                  {pkg.installed ? (pkg.disabled.extensions ? "扩展已禁用" : "已安装") : "未安装"}
                </Badge>
                <p className="mt-1 text-[10px] text-muted-foreground">
                  {pkg.resources.extensions} 个扩展 · {pkg.resources.skills} 个技能
                  {pkg.version ? ` · v${pkg.version}` : ""}
                </p>
              </div>
            </div>
          ))
        )}
      </Section>

      <Section hint="pi 内置扩展，全部默认加载。" title="内置扩展">
        {builtin.map((name) => (
          <div className="flex items-center gap-4 rounded-xl border bg-card/40 px-5 py-3.5" key={name}>
            <div className="min-w-0 flex-1">
              <p className="text-sm">{name.replace("builtin:", "")}</p>
              <p className="mt-0.5 font-mono text-xs text-muted-foreground">{name}</p>
            </div>
            <Switch checked={!entries.includes(`-${name}`)} onCheckedChange={(v) => toggle(name, v)} />
          </div>
        ))}
      </Section>

      <Section hint="settings.json 的 extensions 里手写的路径或 +name 条目。" title="其它扩展">
        {entries.filter((entry) => !builtin.some((name) => entry.endsWith(name))).length === 0 ? (
          <p className="text-xs text-muted-foreground">没有自定义扩展。</p>
        ) : (
          entries
            .filter((entry) => !builtin.some((name) => entry.endsWith(name)))
            .map((entry) => (
              <div
                className="flex items-center gap-4 rounded-xl border bg-card/40 px-5 py-3.5"
                key={entry}
              >
                <p className="min-w-0 flex-1 truncate font-mono text-xs">{entry}</p>
                <Badge variant="secondary">{entry.startsWith("-") ? "禁用" : "启用"}</Badge>
              </div>
            ))
        )}
      </Section>

      <Section
        hint="扩展 handler 抛出的错误（含后台会话）。出现错误不代表扩展没加载，但对应功能可能不完整。"
        title="运行期错误"
      >
        {status?.errors.length ? (
          <>
            <div className="flex justify-end">
              <Button
                className="h-7 px-2 text-[11px]"
                onClick={() => {
                  void window.pi.extensions.clearErrors().then(load);
                }}
                size="sm"
                variant="ghost"
              >
                清空记录
              </Button>
            </div>
            {status.errors.slice(0, 30).map((err, i) => (
              <div
                className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-xs"
                key={`${err.at}-${i}`}
              >
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span>{new Date(err.at).toLocaleTimeString()}</span>
                  <span className="truncate font-mono">{baseName(err.extensionPath ?? "")}</span>
                  <span>{err.event}</span>
                </div>
                <p className="mt-1 break-words text-destructive">{err.error}</p>
              </div>
            ))}
          </>
        ) : (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CheckCircle2Icon className="size-3.5 text-emerald-500" />
            没有记录到扩展运行期错误。
          </p>
        )}
      </Section>

      {extLogs?.length ? (
        <Section hint="最近与扩展相关的 stderr / 启动日志，排查加载失败时看这里。" title="相关日志">
          <details className="rounded-xl border bg-card/40 px-4 py-3 text-[11px]">
            <summary className="cursor-pointer text-xs text-muted-foreground">
              展开最近 {Math.min(extLogs.length, 20)} 条
            </summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] text-muted-foreground">
              {extLogs.slice(-20).join("\n")}
            </pre>
          </details>
        </Section>
      ) : null}
    </div>
  );
}
