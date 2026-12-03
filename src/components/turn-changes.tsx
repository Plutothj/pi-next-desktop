// 回合文件改动卡片：每个用户回合结束后展示"这轮改了哪些文件"，
// 支持展开 diff 审查、在文件面板打开、整轮回滚到基线。
import { useState } from "react";
import {
  ChevronDownIcon,
  FileCode2Icon,
  FileTextIcon,
  Loader2Icon,
  RotateCcwIcon,
} from "lucide-react";
import { FileDiff } from "@/components/file-diff";
import { useConfirm } from "@/components/ui/confirm-dialog";
import type { TurnChange, TurnFileChange } from "@/lib/pi";
import { cn } from "@/lib/utils";

function baseName(file: string) {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return slash >= 0 ? file.slice(slash + 1) : file;
}

function dirName(file: string) {
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return slash >= 0 ? file.slice(0, slash + 1) : "";
}

function absPath(record: TurnChange, file: string) {
  return `${record.root.replace(/[\\/]+$/, "")}/${file}`;
}

function Stats({ file }: { file: TurnFileChange }) {
  if (file.binary) return <span className="shrink-0 text-[10px] text-muted-foreground">二进制</span>;
  return (
    <span className="shrink-0 font-mono text-[11px]">
      {file.additions > 0 ? <span className="text-emerald-500">+{file.additions}</span> : null}
      {file.additions > 0 && file.deletions > 0 ? " " : null}
      {file.deletions > 0 ? <span className="text-rose-500">-{file.deletions}</span> : null}
    </span>
  );
}

export function TurnChangesCard({
  record,
  onUndo,
}: {
  record: TurnChange;
  onUndo?: (record: TurnChange) => Promise<{ ok: boolean; error?: string } | null>;
}) {
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reviewPath, setReviewPath] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ oldText: string; newText: string } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  const files = record.files ?? [];
  const undone = record.undone;

  const review = async (file: TurnFileChange) => {
    if (reviewPath === file.path) {
      setReviewPath(null);
      return;
    }
    setReviewPath(file.path);
    setDiff(null);
    setDiffLoading(true);
    const res = (await window.pi.turns
      .diff(record.sessionFile, record.id, file.path)
      .catch((err: Error) => ({ ok: false, error: err.message }))) as {
      ok: boolean;
      oldText?: string;
      newText?: string;
      error?: string;
    };
    setDiffLoading(false);
    if (res?.ok && typeof res.oldText === "string" && typeof res.newText === "string") {
      setDiff({ oldText: res.oldText, newText: res.newText });
    } else {
      setError(res?.error ?? "读取 diff 失败");
    }
  };

  const undo = async () => {
    if (busy || undone) return;
    const ok = await confirm({
      title: `撤销这 ${files.length} 个文件的改动？`,
      description:
        "将恢复本轮对话开始前的文件内容；本轮之后手动做的修改也会被覆盖，无法自动重做。",
      confirmText: "撤销",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    const res = onUndo
      ? await onUndo(record)
      : await window.pi.turns
          .undo(record.sessionFile, record.id)
          .catch((err: Error) => ({ ok: false, error: err.message }));
    setBusy(false);
    if (!res?.ok) {
      setError(res?.error ?? "撤销失败");
      return;
    }
    // 文件面板的改动列表依赖 git status，撤销后立刻刷新
    window.dispatchEvent(new Event("pi:git-refresh"));
  };

  return (
    <div
      className={cn("my-2 overflow-hidden rounded-xl border bg-card/40", undone && "opacity-70")}
      data-turn-changes-card
    >
      <div className="flex items-center gap-2 px-3 py-2.5">
        <button
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          <ChevronDownIcon
            className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")}
          />
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {undone ? `${files.length} 个文件已撤销` : `${files.length} 个文件已更改`}
          </span>
          <span className="shrink-0 font-mono text-[11px]">
            <span className="text-emerald-500">+{record.additions}</span>{" "}
            <span className="text-rose-500">-{record.deletions}</span>
          </span>
          {record.truncated ? (
            <span className="shrink-0 text-[10px] text-amber-500">（仅显示前 {files.length} 个）</span>
          ) : null}
        </button>
        <button
          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          disabled={busy || undone}
          onClick={() => void undo()}
          title={undone ? "本回合已撤销" : "把本回合改动的文件恢复到对话开始前"}
          type="button"
        >
          {busy ? (
            <Loader2Icon className="size-3 animate-spin" />
          ) : (
            <RotateCcwIcon className="size-3" />
          )}
          撤销
        </button>
      </div>

      {error ? (
        <div className="border-t px-3 py-1.5 text-[11px] text-destructive">{error}</div>
      ) : null}

      {open ? (
        <div className="border-t px-1.5 py-1">
          {files.map((file) => {
            const Icon = /\.(tsx?|jsx?|mjs|cjs|json|css|scss|html|md|py|go|rs|java|c|cpp|cs|php|rb|swift|kt|sh)$/i.test(
              file.path,
            )
              ? FileCode2Icon
              : FileTextIcon;
            return (
              <div key={file.path} className="rounded-md px-1 hover:bg-accent/30">
                <div className="flex items-center gap-1.5 py-1">
                  <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs" title={file.path}>
                    <span className="font-medium text-foreground">{baseName(file.path)}</span>
                    <span className="text-muted-foreground">{dirName(file.path)}</span>
                  </span>
                  <Stats file={file} />
                  <button
                    className="shrink-0 rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() => void review(file)}
                    type="button"
                  >
                    审查
                  </button>
                  <button
                    className="shrink-0 rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() =>
                      window.dispatchEvent(
                        new CustomEvent("pi:preview-file", {
                          detail: { abs: absPath(record, file.path), name: baseName(file.path) },
                        }),
                      )
                    }
                    type="button"
                  >
                    打开
                  </button>
                </div>
                {reviewPath === file.path ? (
                  <div className="pb-1.5">
                    {diffLoading ? (
                      <div className="flex items-center gap-2 px-2 py-2 text-[11px] text-muted-foreground">
                        <Loader2Icon className="size-3 animate-spin" />
                        加载 diff…
                      </div>
                    ) : diff ? (
                      <FileDiff path={file.path} pairs={[diff]} />
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
