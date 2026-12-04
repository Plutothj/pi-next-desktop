// 权限模式扩展（Pi Desktop 维护，勿手改）：对齐 ZCode 的四种协作模式。
//
//   plan  计划模式    只读探索，用 ExitPlanMode 提交计划后经用户批准
//   ask   变更前确认  改文件/跑命令前弹确认卡片
//   auto  自主模式    工作区内编辑直接放行，危险命令才询问（默认）
//   full  完全访问    跳过权限确认
//
// 与 UI 共用会话文件旁边的 sidecar（<sessionFile>.plan-mode.json，历史文件名
// 保留），桌面端写同一个文件，所以切模式不需要重启 pi；重启/切会话也不丢。
// 模式拦截靠 pi.on("tool_call")：返回 { block: true } 即可阻止执行。

import fs from "node:fs";
import path from "node:path";

export const PLAN_MODE_EXTENSION_SOURCE = `// 由 Pi Desktop 维护（勿手改，会被重新生成）——计划模式与权限模式。
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs";
import path from "node:path";

const MAX_PLAN_CHARS = 20_000;
const STATUS_KEY = "plan";
const MODES = ["plan", "ask", "auto", "full"];

// 只读工具白名单：文件浏览/搜索、todo、提问、浏览器观察类操作。
const READONLY_TOOLS = new Set([
  "read", "grep", "glob", "find", "ls", "fd", "ripgrep", "search",
  "web_search", "websearch", "todo", "TodoWrite", "todowrite", "ask_user_question",
  "browser_snapshot", "browser_screenshot", "browser_scroll", "browser_history",
  "browser_navigate", "browser_close",
]);
// 低风险、不需要在"变更前确认"模式下逐次询问的工具（浏览器操作不碰工作区）。
const LOW_RISK_TOOLS = new Set([
  "browser_navigate", "browser_snapshot", "browser_screenshot", "browser_click",
  "browser_type", "browser_select", "browser_press", "browser_scroll",
  "browser_history", "browser_close",
  "todo", "TodoWrite", "todowrite", "ask_user_question",
]);
const FILE_EDIT_TOOLS = new Set(["write", "edit", "apply_patch", "multiedit", "patch"]);
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

// "自主模式"里仍要逐次确认的危险命令（宁可多问，不可误删）。
const RISKY_PATTERNS = [
  /(^|[;&|])\\s*rm\\s+(-[a-z]*[rf][a-z]*\\s+)+/i,
  /\\b(del|erase)\\b[^\\n]*\\/[fsq]\\b/i,
  /\\brmdir\\b[^\\n]*\\/s\\b/i,
  /\\b(format|mkfs(\\.[a-z0-9]+)?|fdisk|diskpart)\\b/i,
  /\\bdd\\s+if=/i,
  /\\b(shutdown|reboot|poweroff|halt)\\b/i,
  /\\bgit\\s+(reset\\s+--hard|clean\\s+-[a-z]*f|push\\b[^\\n]*(--force|\\s-f\\b)|checkout\\s+--\\s+\\.)/i,
  /\\bsudo\\b/i,
  /\\b(chmod|chown)\\s+-R\\b/i,
  /\\b(taskkill|killall)\\b/i,
  /\\bnpm\\s+publish\\b|\\byarn\\s+publish\\b|\\bpnpm\\s+publish\\b/i,
  /\\bdocker\\s+(system\\s+prune|rm\\b)/i,
];

function sessionFile(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionFile?.() ?? undefined;
  } catch {
    return undefined;
  }
}

function flagPath(ctx: ExtensionContext): string | undefined {
  const file = sessionFile(ctx);
  if (file) return file + ".plan-mode.json";
  const id = ctx.sessionManager?.getSessionId?.() ?? "session";
  const cwd = ctx.cwd ?? process.cwd();
  return path.join(cwd, ".pi", "plan-mode", id.replace(/[^A-Za-z0-9._-]/g, "-") + ".json");
}

type ModeState = {
  mode: "plan" | "ask" | "auto" | "full";
  prePlanMode?: "ask" | "auto" | "full";
  autoApprove: boolean;
  chain: boolean;
};

function defaultState(): ModeState {
  // 默认自主模式：工作区内编辑不打断，危险命令才问；后台任务也不会被
  // 文件写入审批卡死。想更严格可在界面切到"变更前确认"。
  return { mode: "auto", autoApprove: false, chain: false };
}

function readState(ctx: ExtensionContext): ModeState {
  try {
    const file = flagPath(ctx);
    if (!file) return defaultState();
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const mode = MODES.includes(raw.mode) ? raw.mode : raw.enabled ? "plan" : "auto";
    const pre = ["ask", "auto", "full"].includes(raw.prePlanMode) ? raw.prePlanMode : undefined;
    return {
      mode,
      prePlanMode: pre,
      autoApprove: Boolean(raw.autoApprove),
      chain: Boolean(raw.chain),
    };
  } catch {
    return defaultState();
  }
}

function writeState(ctx: ExtensionContext, state: ModeState): void {
  try {
    const file = flagPath(ctx);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        mode: state.mode,
        prePlanMode: state.mode === "plan" ? state.prePlanMode : undefined,
        enabled: state.mode === "plan",
        autoApprove: state.mode === "plan" && Boolean(state.autoApprove),
        chain: state.mode === "plan" && Boolean(state.chain),
        updatedAt: Date.now(),
      }),
      "utf8",
    );
  } catch {}
}

function switchMode(ctx: ExtensionContext, mode: ModeState["mode"], extra?: { autoApprove?: boolean; chain?: boolean }): ModeState {
  const current = readState(ctx);
  const next: ModeState = { mode, autoApprove: false, chain: false };
  if (mode === "plan") {
    next.prePlanMode = current.mode === "plan" ? current.prePlanMode : (current.mode as "ask" | "auto" | "full");
    next.autoApprove = Boolean(extra?.autoApprove);
    next.chain = Boolean(extra?.chain);
  }
  writeState(ctx, next);
  return next;
}

function restoreAfterPlan(ctx: ExtensionContext): ModeState {
  const current = readState(ctx);
  const target = current.prePlanMode ?? "auto";
  const next: ModeState = { mode: target, autoApprove: false, chain: false };
  writeState(ctx, next);
  return next;
}

function paint(ctx: ExtensionContext): void {
  const { mode } = readState(ctx);
  ctx.ui.setStatus(STATUS_KEY, mode === "plan" ? "计划模式 · 只读" : undefined);
}

function errorResult(text: string, details?: Record<string, unknown>) {
  return { content: [{ type: "text", text }], isError: true, details };
}

function toolPath(input: Record<string, unknown>): string {
  const value = input?.path ?? input?.file_path ?? input?.file;
  return typeof value === "string" ? value : "";
}

function insideCwd(ctx: ExtensionContext, target: string): boolean {
  if (!target) return true;
  const root = path.resolve(ctx.cwd ?? process.cwd());
  const abs = path.isAbsolute(target) ? path.resolve(target) : path.resolve(root, target);
  return abs === root || abs.startsWith(root + path.sep);
}

function isReadOnly(name: string, input: Record<string, unknown>): boolean {
  if (name === "table" && input?.action === "read") return true;
  return READONLY_TOOLS.has(name);
}

function riskyCommand(command: string): boolean {
  return RISKY_PATTERNS.some((re) => re.test(command));
}

function clip(value: unknown, max = 1500): string {
  const text = String(value ?? "").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

// 权限确认串行化（同一 pi 进程 = 同一会话）
let permissionQueue: Promise<unknown> = Promise.resolve();

function describeCall(name: string, input: Record<string, unknown>): { title: string; body: string } {  if (COMMAND_TOOLS.has(name)) {
    const command = String(input?.command ?? input?.script ?? "");
    return { title: "允许执行命令？", body: "**" + name + "**\\n\\n" + clip(command) };
  }
  if (FILE_EDIT_TOOLS.has(name)) {
    return { title: "允许修改文件？", body: "**" + name + "**\\n\\n" + toolPath(input) };
  }
  if (name === "table") {
    return { title: "允许写入表格？", body: "**table**\\n\\n" + clip(JSON.stringify(input ?? {}, null, 2), 900) };
  }
  return {
    title: "允许使用工具 " + name + "？",
    body: "**" + name + "**\\n\\n" + clip(JSON.stringify(input ?? {}, null, 2), 1200),
  };
}

async function askPermission(
  ctx: ExtensionContext,
  name: string,
  input: Record<string, unknown>,
): Promise<{ block: true; reason: string } | undefined> {
  // 同一会话同一时间只允许一个确认卡片：并行工具调用各自弹窗会互相覆盖
  //（渲染层只有一个 dialog 槽），后一个把前一个顶掉后前一个就永远等不到回答。
  const run = async () => {
    const { title, body } = describeCall(name, input);
    let allowed = false;
    try {
      allowed = await ctx.ui.confirm(title, body, ctx.signal ? { signal: ctx.signal } : undefined);
    } catch {
      return {
        block: true as const,
        reason: "Permission prompt was dismissed; tool " + name + " was not executed. Ask the user how to proceed.",
      };
    }
    if (allowed) return undefined;
    return {
      block: true as const,
      reason:
        "The user denied permission to use " + name + ". Do not retry the same call; " +
        "ask the user how to proceed, or they can switch to a more permissive mode in the composer.",
    };
  };
  const result = permissionQueue.then(run, run);
  permissionQueue = result.catch(() => undefined);
  return result;
}

export default function (pi: ExtensionAPI) {
  // 会话恢复/分支切换后按落盘 flag 还原徽章（模型侧的拦截每次实时读文件）。
  pi.on("session_start", async (_event, ctx) => paint(ctx));
  pi.on("session_tree", async (_event, ctx) => paint(ctx));
  pi.on("turn_end", async (_event, ctx) => paint(ctx));

  // 系统提示注入：让模型知道当前只读、以及必须用 ExitPlanMode 提交计划。
  pi.on("before_agent_start", async (event, ctx) => {
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;
    if (readState(ctx).mode !== "plan") {
      delete sections["plan_mode"];
      return;
    }
    sections["plan_mode"] =
      "PLAN MODE IS ON (read-only). Explore with read-only tools only: read, grep, glob, find, ls. " +
      "File writes/edits, shell commands, and table writes are blocked by a tool gate. " +
      "Do not ask the user in prose whether the plan is acceptable; when the plan is complete and executable, " +
      "call ExitPlanMode with the full plan text. The user approves or rejects it; if rejected, revise the plan " +
      "and call ExitPlanMode again. Never call ExitPlanMode outside plan mode.";
  });

  // 工具闸门：按模式放行/询问/拦截。返回 { block: true, reason } 即阻止执行。
  pi.on("tool_call", async (event, ctx) => {
    const state = readState(ctx);
    const name = event.toolName;
    const input = (event.input ?? {}) as Record<string, unknown>;
    if (name === "EnterPlanMode" || name === "ExitPlanMode") return;

    // 只读工具在所有模式都放行
    if (isReadOnly(name, input)) return;

    if (state.mode === "full") return;

    if (state.mode === "plan") {
      return {
        block: true,
        reason:
          "Plan mode is read-only: tool \\"" + name + "\\" was blocked. " +
          "Use read-only tools (read/grep/glob/find/ls) to explore. When the plan is ready, " +
          "call ExitPlanMode with the full plan text; do not try to edit files or run commands.",
      };
    }

    if (state.mode === "auto") {
      if (FILE_EDIT_TOOLS.has(name) || (name === "table" && input?.action !== "read")) {
        // 工作区内编辑免确认；写到工作区外才询问（可能覆盖用户其它目录）
        if (insideCwd(ctx, toolPath(input))) return;
        return askPermission(ctx, name, input);
      }
      if (COMMAND_TOOLS.has(name)) {
        const command = String(input?.command ?? input?.script ?? "");
        if (riskyCommand(command)) return askPermission(ctx, name, input);
        return;
      }
      // 浏览器、子智能体、MCP 等副作用工具：自主模式默认放行
      return;
    }

    // ask（变更前确认）：文件编辑/命令必问；未知工具也问；低风险工具放行
    if (FILE_EDIT_TOOLS.has(name) || COMMAND_TOOLS.has(name) || name === "table" || !LOW_RISK_TOOLS.has(name)) {
      return askPermission(ctx, name, input);
    }
    return;
  });

  pi.registerTool({
    name: "EnterPlanMode",
    label: "Enter Plan Mode",
    description:
      "Switch the session to read-only plan mode before non-trivial implementation work. Explore the codebase, design an approach, then submit it with ExitPlanMode for user approval. Use for new features, multi-file changes, refactors, architecture decisions, or unclear requirements.",
    promptSnippet:
      "Enter read-only plan mode for non-trivial implementation tasks, explore first, then call ExitPlanMode with the complete plan for approval",
    promptGuidelines: [
      "Call EnterPlanMode before starting non-trivial implementation work (new features, multi-file changes, refactors, architecture choices, unclear requirements). Skip it for one-line fixes, pure research, or tasks with very detailed user instructions.",
      "In plan mode only read-only tools work; file edits, shell commands, and writes are blocked by a tool gate.",
      "When the plan is ready, call ExitPlanMode with the full plan text. Do not ask whether the plan is okay in prose.",
    ],
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const current = readState(ctx);
      switchMode(ctx, "plan");
      paint(ctx);
      return {
        content: [
          {
            type: "text",
            text:
              "Entered plan mode. Explore the codebase with read-only tools and design the implementation. " +
              "When the plan is complete, call ExitPlanMode with the full plan text for user approval.",
          },
        ],
        details: { planEnabled: true, previousMode: current.mode },
      };
    },
  });

  pi.registerTool({
    name: "ExitPlanMode",
    label: "Exit Plan Mode",
    description:
      "In plan mode only: submit the final implementation plan for user approval and, if approved, exit plan mode to start implementing. The plan argument is exactly what the user reviews.",
    promptSnippet:
      "In plan mode, submit the complete implementation plan for user approval (ExitPlanMode)",
    promptGuidelines: [
      "Only call ExitPlanMode while plan mode is active, after the plan is complete.",
      "Put the full, concrete, executable plan in the plan argument; the user reviews that text.",
      "If the user rejects or asks for changes, stay in plan mode, revise, and call ExitPlanMode again.",
    ],
    parameters: Type.Object({
      plan: Type.String({
        description: "The complete implementation plan shown to the user for approval (markdown).",
      }),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const state = readState(ctx);
      if (state.mode !== "plan") {
        return errorResult(
          "ExitPlanMode can only be used while plan mode is active. If the plan was already approved, continue implementing.",
        );
      }
      const plan = String((params && params.plan) || "");
      if (!plan.trim()) return errorResult("The plan argument is empty; pass the full plan text.");
      if (plan.length > MAX_PLAN_CHARS) return errorResult("The plan is too long; keep it under 20000 characters.");

      // 双模型链路会预先打开 autoApprove：规划模型交计划后不打断，由执行模型接手。
      const approved = state.autoApprove ? true : await ctx.ui.confirm("批准这份实施计划？", plan);
      if (!approved) {
        const feedback = await ctx.ui.editor("对计划的修改意见（可留空直接结束本回合）", "");
        paint(ctx);
        const note = String(feedback || "").trim();
        return errorResult(
          note
            ? "The user rejected the plan and asked for changes:\\n" + note + "\\nStay in plan mode, revise the plan, then call ExitPlanMode again."
            : "The user rejected the plan. Stay in plan mode and revise it, then call ExitPlanMode again.",
          { approved: false },
        );
      }

      // 批准后才落盘：作为 plan 文档，同时供 compact/resume 找回。
      let planFile = "";
      try {
        const cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? process.cwd();
        const id = ctx.sessionManager?.getSessionId?.() ?? "session";
        const safe = String(id).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "") || "session";
        const dir = path.join(cwd, ".pi", "plans");
        fs.mkdirSync(dir, { recursive: true });
        planFile = path.join(dir, "plan-" + safe + ".md");
        fs.writeFileSync(planFile, plan, "utf8");
      } catch {}

      if (state.autoApprove || state.chain) {
        // 双模型链路：保持 flag 到本回合结束（规划模型不能再趁机改文件），
        // 由链路在 settle 后关闭并切到执行模型。
        return {
          content: [
            {
              type: "text",
              text:
                "Plan recorded for the execution phase" +
                (planFile ? " at " + planFile : "") +
                ". Stop here and do not implement anything in this turn; the execution model will follow the document.",
            },
          ],
          details: { approved: true, auto: true, plan, planFile },
        };
      }

      restoreAfterPlan(ctx);
      paint(ctx);
      return {
        content: [
          {
            type: "text",
            text:
              "Plan approved. " +
              (planFile ? "Saved to " + planFile + ". " : "") +
              "Exit plan mode and implement it now; update the todo list first if appropriate.",
          },
        ],
        details: { approved: true, plan, planFile },
      };
    },
  });
}
`;

export function installPlanModeExtension(agentDir) {
  try {
    const dir = path.join(agentDir, "extensions");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "plan-mode.ts");
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (existing !== PLAN_MODE_EXTENSION_SOURCE) fs.writeFileSync(file, PLAN_MODE_EXTENSION_SOURCE);
    return file;
  } catch (err) {
    process.stderr.write(`[plan-mode-ext] 安装失败: ${err}\n`);
    return null;
  }
}
