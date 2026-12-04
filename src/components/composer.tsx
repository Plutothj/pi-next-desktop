import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CornerDownLeftIcon,
  FileIcon,
  HandIcon,
  LightbulbIcon,
  ListPlusIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShieldIcon,
  SlashIcon,
  SquareIcon,
  Loader2Icon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import {
  PromptInput,
  PromptInputAttachment,
  PromptInputAttachments,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputAttachments,
  usePromptInputController,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input";
import { cn } from "@/lib/utils";
import { stripAttachmentBlocks, stripSkillBlock } from "@/lib/promptPrefixes";
import type { AgentMode, CommandInfo, QueueState } from "@/lib/pi";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** Local commands the composer handles itself, merged with pi's own list. */
export const LOCAL_COMMANDS = [
  { name: "new", description: "开始新会话" },
  { name: "compact", description: "压缩上下文" },
  { name: "plan", description: "切换计划模式：只读探索，产出计划后经你批准" },
  { name: "plugin", description: "扩展管理：查看加载状态、工具/命令与运行期错误" },
];

// 协作模式（对齐 ZCode）：决定改文件/执行命令前是否询问。
export const AGENT_MODES: {
  value: AgentMode;
  label: string;
  description: string;
  Icon: typeof LightbulbIcon;
}[] = [
  { value: "plan", label: "计划模式", description: "编辑前先出计划", Icon: LightbulbIcon },
  { value: "ask", label: "变更前确认", description: "改文件前先问我", Icon: HandIcon },
  { value: "auto", label: "自主模式", description: "在有风险时询问", Icon: ShieldIcon },
  { value: "full", label: "完全访问", description: "减少确认次数", Icon: ShieldCheckIcon },
];

type Suggestion =
  | { kind: "command"; name: string; description: string; source?: string; sourcePath?: string }
  | { kind: "file"; path: string };

// 触发符前面允许：开头、空白、中文/日文文字与全角标点。中文输入习惯不在
// 词与词之间打空格（"帮我看下@"），只认 \s 会让 @ 在中文后面完全没反应；
// 同时避免把 http:// 里的 / 或邮箱里的 @ 当成触发符。
const TRIGGER_BEFORE = String.raw`(?:^|[\s\u3000-\u303f\uff00-\uffef\u4e00-\u9fff])`;
const SLASH_TRIGGER = new RegExp(`${TRIGGER_BEFORE}\\/([^\\s/]*)$`);
const AT_TRIGGER = new RegExp(`${TRIGGER_BEFORE}@([^\\s@]*)$`);

// memo：流式 delta 只影响 Transcript。App 每 16ms 重渲染时，只要命令列表/队列/
// 流式状态没变，Composer（含输入框、模型选择器、工具行）整块跳过 reconcile。
// 注意 children 必须在调用方用 useMemo 稳定住，否则浅比较永远失败。
function ComposerBase({
  streaming,
  commands,
  cwd,
  queue,
  onClearQueue,
  onQueueInsert,
  onSubmit,
  onStop,
  onLocalCommand,
  agentMode,
  onAgentModeChange,
  children,
}: {
  streaming: boolean;
  commands: CommandInfo[];
  cwd: string;
  queue: QueueState;
  onClearQueue: () => void;
  // 立即把某条排队消息插进当前回合（不再需要 Option+Enter）
  onQueueInsert: (text: string, kind: "steering" | "followUp") => Promise<void> | void;
  onSubmit: (message: PromptInputMessage, behavior?: "steer" | "followUp") => void;
  onStop: () => void;
  onLocalCommand: (name: string) => void;
  agentMode: AgentMode;
  onAgentModeChange: (mode: AgentMode) => void;
  children?: React.ReactNode;
}) {
  if ((window as any).__perfRender) (window as any).__perfRender.composer++;
  const controller = usePromptInputController();
  const attachments = usePromptInputAttachments();
  const text = controller.textInput.value;
  const hasText = text.trim().length > 0;
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [active, setActive] = useState(0);
  const requestRef = useRef(0);
  // Option/Alt+Enter asks pi to steer instead of queueing. The submit event
  // cannot carry the modifier, so stash it here for exactly one submit.
  const behaviorRef = useRef<"steer" | undefined>(undefined);

  const slashMatch = text.match(SLASH_TRIGGER);
  const atMatch = text.match(AT_TRIGGER);
  const slashQuery = slashMatch?.[1];
  const atQuery = atMatch?.[1];
  // 触发符在文本里的下标（查询串紧跟在它后面）
  const slashAt = slashQuery === undefined ? -1 : text.length - slashQuery.length - 1;

  const commandList = useMemo(() => {
    const merged = [
      ...LOCAL_COMMANDS.map((c) => ({ ...c, source: "local", sourcePath: undefined })),
      ...commands
        .filter((c) => !LOCAL_COMMANDS.some((l) => l.name === c.name))
        .map((c) => ({
          name: c.name,
          description: c.description ?? c.source ?? "",
          source: c.source,
          sourcePath: c.sourceInfo?.path,
        })),
    ];
    const q = (slashQuery ?? "").toLowerCase();
    return merged.filter((c) => c.name.toLowerCase().includes(q));
  }, [commands, slashQuery]);

  // 建议列表必须**跟着文本整体重算**：之前 / 与 @ 各一个 effect，文本改到
  // 两者都不匹配时没有任何 effect 触发，弹层会停在上一次的结果上（输错一个
  // 字后菜单还挂着）。这里统一成一个 effect，任何文本变化都重新判定。
  useEffect(() => {
    if (slashQuery !== undefined) {
      setSuggestions(commandList.map((c) => ({ kind: "command" as const, ...c })));
      setActive(0);
      return;
    }
    if (atQuery === undefined) {
      requestRef.current += 1; // 让在途的文件查询作废
      setSuggestions([]);
      return;
    }
    const id = ++requestRef.current;
    window.pi.files(cwd, atQuery).then((files) => {
      if (id !== requestRef.current) return;
      setSuggestions(files.map((path) => ({ kind: "file" as const, path })));
      setActive(0);
    });
  }, [text, cwd, commandList, slashQuery, atQuery]);

  const pick = useCallback(
    (item: Suggestion) => {
      if (item.kind === "command") {
        const isLocal = LOCAL_COMMANDS.some((l) => l.name === item.name);
        // 命令在文本中段时，把已经写下的文字变成参数（pi 只展开开头的
        // /命令 与 /skill:，原地插入不会生效）
        const prefix = slashAt > 0 ? text.slice(0, slashAt).trimEnd() : "";
        if (isLocal) {
          controller.textInput.setInput(prefix);
          onLocalCommand(item.name);
        } else {
          controller.textInput.setInput(prefix ? `/${item.name} ${prefix}` : `/${item.name} `);
        }
      } else {
        controller.textInput.setInput(text.replace(/@([^\s@]*)$/, `@${item.path} `));
      }
      setSuggestions([]);
    },
    [controller, onLocalCommand, text, slashAt],
  );

  // PromptInputTextarea's built-in Enter handling is overridden by this
  // handler, so everything Enter does lives here.
  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggestions.length) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive((i) => (i + 1) % suggestions.length);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive((i) => (i - 1 + suggestions.length) % suggestions.length);
      } else if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        pick(suggestions[active]);
      } else if (event.key === "Escape") {
        setSuggestions([]);
      }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!text.trim()) return;
      behaviorRef.current = event.altKey ? "steer" : undefined;
      event.currentTarget.form?.requestSubmit();
    }
  };

  const handleSubmit = (message: PromptInputMessage) => {
    const behavior = behaviorRef.current;
    behaviorRef.current = undefined;
    onSubmit(message, behavior);
  };

  // Clicking a suggestion happens on mousedown (with preventDefault), so a
  // short delay lets that land before blur tears the popup down.
  const onBlur = () => setTimeout(() => setSuggestions([]), 120);

  // 「插入」是 清空队列 + 按新顺序重发 的多步异步操作。点击后**把目标那一行
  // 就地变成「插入中…」**（不是再叠一个占位 chip，否则会出现两条一模一样的
  // item），并跟着这条消息（可能从"排队"改记为"打断"）一直转到它被消费为止。
  const [insertMark, setInsertMark] = useState<{
    raw: string;
    text: string;
    startedAt: number;
  } | null>(null);
  const insertQueued = async (item: { raw: string; text: string; kind: "打断" | "排队" }) => {
    if (insertMark) return;
    setInsertMark({ raw: item.raw, text: item.text, startedAt: Date.now() });
    // 插入按原始文本匹配 pi 的队列（含附件正文），展示用的 text 是剥离后的
    try {
      await onQueueInsert(item.raw, item.kind === "打断" ? "steering" : "followUp");
    } catch {
      // 插入失败也要让「插入中」收尾（队列没变，靠 10s 兜底）
    }
  };

  // 目标被 pi 消费掉（两个队列里都不在了）就收掉「插入中」；最短 350ms，
  // 避免 IPC 太快用户看不到任何反馈。还在队列里（steer 等到边界）就一直转。
  useEffect(() => {
    if (!insertMark) return;
    const present = queue.steering.includes(insertMark.raw) || queue.followUp.includes(insertMark.raw);
    const delay = present
      ? 10_000 // 兜底：pi 没回 queue_update 时最多转 10s
      : Math.max(0, 350 - (Date.now() - insertMark.startedAt));
    const timer = setTimeout(() => setInsertMark(null), delay);
    return () => clearTimeout(timer);
  }, [queue, insertMark]);

  const queueItems = useMemo(() => {
    // 同一段文本可能排队多次：用 (kind, raw) 的出现序号定位"点了插入的那一条"，
    // 队列下标在移除后会左移，序号不会。
    const seen = new Map<string, number>();
    const make = (raw: string, kind: "打断" | "排队") => {
      const key = `${kind}|${raw}`;
      const ordinal = (seen.get(key) ?? 0) + 1;
      seen.set(key, ordinal);
      // 队列 chip 只显示用户原文：附件解析正文 / skill 全文都是给模型的
      return {
        raw,
        text: stripSkillBlock(stripAttachmentBlocks(raw)).text,
        kind,
        ordinal,
      };
    };
    return [
      ...queue.steering.map((raw) => make(raw, "打断")),
      ...queue.followUp.map((raw) => make(raw, "排队")),
    ];
  }, [queue]);
  const commandItems = suggestions.filter((s) => s.kind === "command");
  const fileItems = suggestions.filter((s) => s.kind === "file");

  return (
    <div className="relative">
      {suggestions.length > 0 ? (
        <div className="absolute bottom-full left-0 z-30 mb-2 max-h-72 w-full overflow-auto rounded-xl border bg-popover p-1 shadow-lg">
          {commandItems.length > 0 ? (
            <p className="px-2 pt-1.5 pb-1 text-[10px] font-medium text-muted-foreground">命令</p>
          ) : null}
          {commandItems.map((item) => (
            <SuggestionRow
              active={suggestions[active] === item}
              item={item}
              key={item.name}
              onHover={() => setActive(suggestions.indexOf(item))}
              onPick={() => pick(item)}
            />
          ))}
          {fileItems.length > 0 ? (
            <p className="px-2 pt-1.5 pb-1 text-[10px] font-medium text-muted-foreground">文件</p>
          ) : null}
          {fileItems.map((item) => (
            <SuggestionRow
              active={suggestions[active] === item}
              item={item}
              key={item.path}
              onHover={() => setActive(suggestions.indexOf(item))}
              onPick={() => pick(item)}
            />
          ))}
        </div>
      ) : null}

      <PromptInput
        className="[&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:shadow-sm"
        // 拖到窗口任意位置都能加附件（含从资源管理器/桌面拖入，支持多选）
        globalDrop
        multiple
        onSubmit={handleSubmit}
      >
        {queueItems.length > 0 || insertMark ? (
          <div className="flex w-full flex-wrap items-center gap-1.5 px-3 pt-3">
            {(() => {
              // 只把**第一条**同文本的目标项就地转成「插入中」，其余（重复排队的
              // 另一份）保持普通排队态，避免出现两条一样的 item。
              let insertShown = false;
              return queueItems.map((item) => {
                const isInserting =
                  Boolean(insertMark) && !insertShown && insertMark!.raw === item.raw;
                if (isInserting) insertShown = true;
                return isInserting ? (
                // 正在插入：就地换成「插入中…」，不再重复渲染原始排队项
                <span
                  className="flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 py-0.5 pr-2 pl-1.5 text-[11px] text-primary"
                  key={`${item.kind}-${item.ordinal}`}
                >
                  <Loader2Icon className="size-3 animate-spin" />
                  <span className="text-primary/70">插入中…</span>
                  <span className="max-w-40 truncate">{item.text}</span>
                </span>
              ) : (
                <span
                  className="group/q flex items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-0.5 pl-1.5 text-[11px]"
                  key={`${item.kind}-${item.ordinal}`}
                  title={item.text}
                >
                  <span className="text-muted-foreground">{item.kind}</span>
                  <span className="max-w-40 truncate">{item.text}</span>
                  <button
                    className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-primary/80 transition-colors hover:bg-primary/15 hover:text-primary disabled:opacity-60"
                    disabled={Boolean(insertMark)}
                    onClick={() => void insertQueued(item)}
                    title="立即插入当前回合（不等当前回复结束）"
                    type="button"
                  >
                  <ZapIcon className="size-3" />
                  插入
                </button>
              </span>
              );
              });
            })()}
            {insertMark && !queueItems.some((i) => i.raw === insertMark.raw) ? (
              // clear_queue 与重放之间可能有一帧队列为空：补一个占位，别让反馈闪没
              <span className="flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 py-0.5 pr-2 pl-1.5 text-[11px] text-primary">
                <Loader2Icon className="size-3 animate-spin" />
                <span className="text-primary/70">插入中…</span>
                <span className="max-w-40 truncate">{insertMark.text}</span>
              </span>
            ) : null}
            <button
              className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
              onClick={onClearQueue}
              type="button"
            >
              <Trash2Icon className="size-3" /> 清空队列
            </button>
          </div>
        ) : null}

        <PromptInputAttachments>
          {(file) => <PromptInputAttachment className="h-7 text-xs" data={file} />}
        </PromptInputAttachments>

        <PromptInputBody>
          <PromptInputTextarea data-editor="main"
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            placeholder={
              streaming
                ? "回复处理中：Enter 排队 · Option+Enter 立即插入"
                : "输入消息…（Enter 发送 · / 命令 · @ 引用文件）"
            }
          />
        </PromptInputBody>
        <PromptInputFooter className="px-2 pb-2">
          <PromptInputTools className="min-w-0 flex-1 flex-wrap">
            {children}
            <AgentModePicker mode={agentMode} onChange={onAgentModeChange} />
            <PromptInputButton
              className="text-xs"
              onClick={attachments.openFileDialog}
              title="添加图片 / 文件"
            >
              <PlusIcon className="size-4" />
            </PromptInputButton>
          </PromptInputTools>
          {streaming && !hasText ? (
            <PromptInputButton
              className="size-8 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary/90"
              onClick={onStop}
              title="停止生成"
            >
              <SquareIcon className="size-3.5" fill="currentColor" />
            </PromptInputButton>
          ) : (
            <PromptInputSubmit
              className={cn("size-8 shrink-0 rounded-full", streaming && "w-auto gap-1 px-3 text-xs")}
              disabled={!hasText}
              title={streaming ? "Enter 排队 · Option+Enter 立即插入" : "发送（Enter）"}
            >
              {streaming ? (
                <>
                  <ListPlusIcon className="size-3.5" /> 排队
                </>
              ) : (
                <ArrowUpIcon className="size-4" />
              )}
            </PromptInputSubmit>
          )}
        </PromptInputFooter>
      </PromptInput>
    </div>
  );
}

export const Composer = memo(ComposerBase);

/**
 * 协作模式选择器（对齐 ZCode 的权限模式）：决定写文件/跑命令前要不要确认。
 * 弹层从输入框上方弹出，当前模式打勾。
 */
function AgentModePicker({
  mode,
  onChange,
}: {
  mode: AgentMode;
  onChange: (mode: AgentMode) => void;
}) {
  const current = AGENT_MODES.find((m) => m.value === mode) ?? AGENT_MODES[2];
  const Icon = current.Icon;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <PromptInputButton
          className={cn("gap-1 text-xs", mode === "plan" && "text-primary")}
          title="协作模式：决定写文件 / 执行命令前是否先征求你的同意"
        >
          <Icon className="size-3.5" />
          {current.label}
          <ChevronDownIcon className="size-3 opacity-60" />
        </PromptInputButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72" side="top">
        {AGENT_MODES.map((item) => (
          <DropdownMenuItem
            className="items-start gap-2 py-2"
            key={item.value}
            onSelect={() => onChange(item.value)}
          >
            <item.Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-xs font-medium">{item.label}</span>
              <span className="text-[11px] text-muted-foreground">{item.description}</span>
            </span>
            {mode === item.value ? <CheckIcon className="mt-0.5 size-3.5 shrink-0" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function sourceLabel(source?: string) {
  if (source === "local") return "本地";
  if (source === "skill") return "技能";
  if (source === "prompt") return "模板";
  if (source === "extension") return "扩展";
  return null;
}

function SuggestionRow({
  item,
  active,
  onHover,
  onPick,
}: {
  item: Suggestion;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  return (
    <button
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs",
        active && "bg-accent",
      )}
      onMouseEnter={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onPick();
      }}
      type="button"
    >
      {item.kind === "command" ? (
        <SlashIcon className="size-3 shrink-0 text-muted-foreground" />
      ) : (
        <FileIcon className="size-3 shrink-0 text-muted-foreground" />
      )}
      {item.kind === "command" ? (
        <>
          <span className="shrink-0 font-mono">{item.name}</span>
          {item.description ? (
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{item.description}</span>
          ) : (
            <span className="flex-1" />
          )}
          {sourceLabel(item.source) ? (
            <span
              className="shrink-0 rounded bg-muted px-1 text-[9px] text-muted-foreground/80"
              title={item.sourcePath ?? `来源：${item.source}`}
            >
              {sourceLabel(item.source)}
            </span>
          ) : null}
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate font-mono">
          <span className="text-muted-foreground">{dirOf(item.path)}</span>
          {baseOf(item.path)}
        </span>
      )}
      {active ? (
        <CornerDownLeftIcon className="ml-1 size-3 shrink-0 text-muted-foreground" />
      ) : null}
    </button>
  );
}

// File paths may use either separator depending on the OS.
const lastSep = (path: string) => Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
const dirOf = (path: string) => {
  const i = lastSep(path);
  return i >= 0 ? path.slice(0, i + 1) : "";
};
const baseOf = (path: string) => {
  const i = lastSep(path);
  return i >= 0 ? path.slice(i + 1) : path;
};
