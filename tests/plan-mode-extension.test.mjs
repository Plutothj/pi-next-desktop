// 单测 plan-mode 扩展：jiti 加载真实 TS 源码（与 pi 同一条路径），断言
// Enter/Exit 工具、只读闸门、拒绝反馈与 plan 文档落盘。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { installPlanModeExtension } from "../electron/plan-mode-extension.js";

const runtimeModules = path.join(import.meta.dirname, "..", "runtime", "node_modules");

function makePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    tools,
    handlers,
    on(event, fn) {
      handlers.set(event, fn);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
}

function makeCtx({ sessionFile, cwd, confirmResult = true, feedback = "" }) {
  const calls = [];
  return {
    cwd,
    calls,
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => "sess-1",
      getCwd: () => cwd,
    },
    ui: {
      setStatus(key, text) {
        calls.push({ kind: "status", key, text });
      },
      async confirm(title, message) {
        calls.push({ kind: "confirm", title, message });
        return confirmResult;
      },
      async editor(title, prefill) {
        calls.push({ kind: "editor", title, prefill });
        return feedback;
      },
    },
  };
}

async function loadExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-unit-"));
  const file = installPlanModeExtension(dir);
  // typebox 由 runtime 提供；jiti 从扩展目录解析时需要它在 node_modules 下
  const tb = path.join(runtimeModules, "typebox");
  if (fs.existsSync(tb)) fs.cpSync(tb, path.join(dir, "node_modules", "typebox"), { recursive: true });
  const require = createRequire(path.join(dir, "noop.cjs"));
  const jiti = require(path.join(runtimeModules, "jiti"));
  const createJiti = jiti.default ?? jiti;
  const loader = createJiti(path.join(dir, "noop.cjs"), { interopDefault: true });
  const mod = loader(file);
  return { factory: mod.default ?? mod, dir };
}

test("plan-mode 扩展：进入/拦截/批准落盘/拒绝反馈", async () => {
  const { factory, dir } = await loadExtension();
  const pi = makePi();
  factory(pi);

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "plan-cwd-"));
  const sessionFile = path.join(cwd, "session.jsonl");
  const ctx = makeCtx({ sessionFile, cwd });

  const enter = pi.tools.get("EnterPlanMode");
  const exit = pi.tools.get("ExitPlanMode");
  assert.ok(enter && exit, "两个计划工具已注册");
  const gate = pi.handlers.get("tool_call");
  assert.ok(gate, "tool_call 闸门已注册");

  // 进入前：闸门放行写操作
  assert.equal(await gate({ toolName: "write", input: {} }, ctx), undefined);

  await enter.execute("t1", {}, null, null, ctx);
  assert.equal(fs.existsSync(`${sessionFile}.plan-mode.json`), true);
  assert.match(ctx.calls.at(-1).text, /计划模式/);

  // 计划模式：只读工具放行，写工具/shell 被拦截
  assert.equal(await gate({ toolName: "read", input: {} }, ctx), undefined);
  assert.equal(await gate({ toolName: "todo", input: {} }, ctx), undefined);
  assert.equal(await gate({ toolName: "table", input: { action: "read" } }, ctx), undefined);
  const blocked = await gate({ toolName: "write", input: {} }, ctx);
  assert.equal(blocked.block, true);
  const bash = await gate({ toolName: "bash", input: { command: "rm -rf" } }, ctx);
  assert.equal(bash.block, true);

  // 未进入计划模式时 ExitPlanMode 稳定失败
  const ctxOff = makeCtx({ sessionFile: path.join(cwd, "other.jsonl"), cwd });
  const notInPlan = await exit.execute("t2", { plan: "x" }, null, null, ctxOff);
  assert.equal(notInPlan.isError, true);
  assert.match(notInPlan.content[0].text, /plan mode is active/);

  // 拒绝 + 反馈：保持计划模式，错误结果带回反馈
  const rejectCtx = makeCtx({ sessionFile, cwd, confirmResult: false, feedback: "把测试步骤写细一点" });
  const rejected = await exit.execute("t3", { plan: "# 计划\n\n1. 改 A" }, null, null, rejectCtx);
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /把测试步骤写细一点/);
  assert.equal(fs.existsSync(`${sessionFile}.plan-mode.json`), true);
  const flag = JSON.parse(fs.readFileSync(`${sessionFile}.plan-mode.json`, "utf8"));
  assert.equal(flag.enabled, true);

  // 批准：退出计划模式 + 计划文档落到工作区 .pi/plans
  const approveCtx = makeCtx({ sessionFile, cwd, confirmResult: true });
  const approved = await exit.execute(
    "t4",
    { plan: "# 计划\n\n1. 改 A\n2. 跑测试" },
    null,
    null,
    approveCtx,
  );
  assert.equal(approved.details.approved, true);
  assert.equal(fs.existsSync(approved.details.planFile), true);
  assert.match(fs.readFileSync(approved.details.planFile, "utf8"), /跑测试/);
  const after = JSON.parse(fs.readFileSync(`${sessionFile}.plan-mode.json`, "utf8"));
  assert.equal(after.enabled, false);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

test("plan-mode 扩展：autoApprove 跳过审批且不关闭计划模式（双模型链路）", async () => {
  const { factory, dir } = await loadExtension();
  const pi = makePi();
  factory(pi);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "plan-cwd-"));
  const sessionFile = path.join(cwd, "session.jsonl");
  fs.writeFileSync(
    `${sessionFile}.plan-mode.json`,
    JSON.stringify({ enabled: true, autoApprove: true, chain: true }),
    "utf8",
  );
  const ctx = makeCtx({ sessionFile, cwd, confirmResult: false });
  const approved = await pi.tools
    .get("ExitPlanMode")
    .execute("t1", { plan: "# 双模型方案\n\n1. 改 A" }, null, null, ctx);
  assert.equal(approved.details.auto, true);
  assert.equal(
    ctx.calls.some((c) => c.kind === "confirm"),
    false,
    "autoApprove 不应弹用户审批",
  );
  assert.match(approved.content[0].text, /Stop here/);
  assert.equal(fs.existsSync(approved.details.planFile), true);
  // 链路在 settle 后自己关闭，扩展不提前开闸
  const flag = JSON.parse(fs.readFileSync(`${sessionFile}.plan-mode.json`, "utf8"));
  assert.equal(flag.enabled, true);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

test("权限模式：默认自主、变更前确认、完全访问与危险命令", async () => {
  const { factory, dir } = await loadExtension();
  const pi = makePi();
  factory(pi);
  const gate = pi.handlers.get("tool_call");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mode-cwd-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mode-out-"));
  const sessionFile = path.join(cwd, "session.jsonl");
  const setMode = (mode) =>
    fs.writeFileSync(`${sessionFile}.plan-mode.json`, JSON.stringify({ mode }), "utf8");

  // 默认自主模式：工作区内编辑放行，危险命令询问，普通命令放行
  const ctx = makeCtx({ sessionFile, cwd });
  assert.equal(await gate({ toolName: "write", input: { path: "a.txt" } }, ctx), undefined);
  await gate({ toolName: "write", input: { path: path.join(outside, "a.txt") } }, ctx);
  assert.ok(
    ctx.calls.some((c) => c.kind === "confirm" && /修改文件/.test(c.title)),
    "自主模式下工作区外写入要先询问",
  );
  // 上面 makeCtx.confirm 默认 true，所以询问被放行；用 false 的 ctx 验证会被拦
  const denyCtx = makeCtx({ sessionFile, cwd, confirmResult: false });
  const outsideDenied = await gate(
    { toolName: "write", input: { path: path.join(outside, "a.txt") } },
    denyCtx,
  );
  assert.equal(outsideDenied.block, true);
  assert.match(outsideDenied.reason, /denied/);
  const riskyDenied = await gate({ toolName: "bash", input: { command: "rm -rf /tmp/x" } }, denyCtx);
  assert.equal(riskyDenied.block, true);
  assert.equal(await gate({ toolName: "bash", input: { command: "npm test" } }, denyCtx), undefined);
  assert.equal(await gate({ toolName: "browser_click", input: {} }, denyCtx), undefined);

  // 变更前确认：写文件/命令/未知工具都问；只读与浏览器操作放行
  setMode("ask");
  assert.equal(await gate({ toolName: "read", input: {} }, ctx), undefined);
  const askWrite = makeCtx({ sessionFile, cwd, confirmResult: false });
  assert.equal((await gate({ toolName: "write", input: { path: "a.txt" } }, askWrite)).block, true);
  assert.equal((await gate({ toolName: "bash", input: { command: "ls" } }, askWrite)).block, true);
  assert.equal((await gate({ toolName: "some_mcp_tool", input: {} }, askWrite)).block, true);
  assert.equal(await gate({ toolName: "browser_click", input: {} }, askWrite), undefined);

  // 完全访问：一律放行
  setMode("full");
  assert.equal(await gate({ toolName: "bash", input: { command: "rm -rf /tmp/x" } }, askWrite), undefined);

  // 计划模式恢复：从 ask 进 plan，批准后回到 ask 而不是写死 auto
  setMode("ask");
  await pi.tools.get("EnterPlanMode").execute("t1", {}, null, null, ctx);
  assert.equal(JSON.parse(fs.readFileSync(`${sessionFile}.plan-mode.json`, "utf8")).mode, "plan");
  await pi.tools
    .get("ExitPlanMode")
    .execute("t2", { plan: "# 计划" }, null, null, makeCtx({ sessionFile, cwd, confirmResult: true }));
  const restored = JSON.parse(fs.readFileSync(`${sessionFile}.plan-mode.json`, "utf8"));
  assert.equal(restored.mode, "ask");

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("plan-mode 扩展：系统提示只在计划模式注入", async () => {
  const { factory, dir } = await loadExtension();
  const pi = makePi();
  factory(pi);
  const before = pi.handlers.get("before_agent_start");
  assert.ok(before);

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "plan-cwd-"));
  const sessionFile = path.join(cwd, "session.jsonl");
  const ctx = makeCtx({ sessionFile, cwd });
  const event = { systemPromptOptions: { sections: {} } };

  await before(event, ctx);
  assert.equal(event.systemPromptOptions.sections["plan_mode"], undefined);

  await pi.tools.get("EnterPlanMode").execute("t1", {}, null, null, ctx);
  await before(event, ctx);
  assert.match(event.systemPromptOptions.sections["plan_mode"], /read-only/);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});
