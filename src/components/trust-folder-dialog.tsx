// 文件夹信任确认（对齐 ZCode 的「信任此文件夹吗？」）：新目录第一次作为项目
// 打开前，让用户明确同意我们读取/编辑该目录并执行命令。已有项目/会话目录
// 主进程视为已信任，不会打扰升级用户。
import { useState } from "react";
import { ShieldCheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function TrustFolderDialog({
  dir,
  onOpenChange,
  onTrust,
}: {
  dir: string | null;
  onOpenChange: (open: boolean) => void;
  onTrust: (dir: string) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog onOpenChange={onOpenChange} open={Boolean(dir)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <ShieldCheckIcon className="size-4 text-primary" />
            信任此文件夹吗？
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <p className="text-[11px] text-muted-foreground">此电脑</p>
          <code className="block max-h-24 overflow-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs break-all">
            {dir}
          </code>
          <p className="text-xs leading-5 text-muted-foreground">
            Pi 可在当前权限模式允许的范围内读取、编辑这个文件夹中的文件，并运行命令。
            请仅在你信任该文件夹时继续。
          </p>
        </div>
        <DialogFooter className="gap-2">
          <Button onClick={() => onOpenChange(false)} size="sm" variant="ghost">
            取消
          </Button>
          <Button
            disabled={busy || !dir}
            onClick={async () => {
              if (!dir) return;
              setBusy(true);
              await onTrust(dir);
              setBusy(false);
            }}
            size="sm"
          >
            {busy ? "正在打开…" : "信任文件夹并打开"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
