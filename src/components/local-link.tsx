// assistant 正文里的可点击 token：URL 交给系统浏览器；本地路径目录打开文件管理器，
// 文件交给右侧预览面板（图片/markdown/文本/pdf/docx/xlsx 等）。
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { ExternalLinkIcon, FileCode2Icon, FileTextIcon, FolderIcon, LinkIcon } from "lucide-react";
import { cn } from "@/lib/utils";

const LOCAL_PREFIX = "pi-local://";

function baseName(path: string) {
  const clean = path.replace(/[\/]+$/, "");
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function iconFor(path: string) {
  if (/[\/]$/.test(path)) return FolderIcon;
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "c", "cpp", "css", "html", "json"].includes(ext)) {
    return FileCode2Icon;
  }
  return FileTextIcon;
}

export function LocalLink({
  href,
  children,
  className,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & { children?: ReactNode }) {
  const link = String(href ?? "");
  if (!link.startsWith(LOCAL_PREFIX)) {
    return (
      <a
        {...props}
        className={cn(
          "inline-flex items-center gap-0.5 text-primary underline decoration-primary/30 underline-offset-2 hover:decoration-primary",
          className,
        )}
        href={link}
        onClick={(event) => {
          event.preventDefault();
          if (/^https?:\/\//i.test(link)) void window.pi.openExternal(link);
        }}
        rel="noreferrer"
        target="_blank"
        title={link}
      >
        {children}
        <ExternalLinkIcon className="inline size-3 opacity-60" />
      </a>
    );
  }

  let raw = link.slice(LOCAL_PREFIX.length);
  try {
    raw = decodeURIComponent(raw);
  } catch {}
  const Icon = iconFor(raw);
  return (
    <button
      className={cn(
        "mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/40 px-1.5 py-0.5 align-baseline font-mono text-[0.88em] text-foreground transition-colors hover:border-primary/40 hover:bg-accent",
        className,
      )}
      data-pi-local={raw}
      onClick={() => void window.pi.openLocalPath(raw)}
      title={raw}
      type="button"
    >
      <Icon className="size-3 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{baseName(raw) || raw}</span>
    </button>
  );
}

export { LinkIcon };
