# AGENTS.md

pi coding agent 的桌面客户端：Electron 主进程 + React 渲染层 + `pi --mode rpc` 子进程（stdio JSONL）。外壳不实现 agent 循环，pi 是唯一事实来源，外壳只做编排、缓存与 UI。

**改协议、会话格式、IPC、pi-bg 桥之前先读 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)**（完整的模块图、RPC 命令表、IPC 通道表、排错索引）。

## 常用命令

```bash
npm start        # vite build + 启动 Electron（生产资源）
npm run dev      # 只跑 Vite dev server
PI_DEV_URL=http://localhost:5173 npm run electron   # 热更新开发模式（日常开发用这个）
npm run stage    # 把 ~/.pi/agent/install 下的 pi bundle 复制进 runtime/（gitignore，生成物，勿手改）
npm run dist     # stage + build + electron-builder（仅 dir 目标）
npx tsc --noEmit # 类型检查（当前 0 错误，务必保持）
```

测试 `npm test`（node --test tests/）；CI `.github/workflows/ci.yml`（tsc --noEmit + build + test）。Electron 下载失败（网络原因）用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js`。

## 发版

```bash
npm version patch -m "Bump version to %s"   # 一条命令：改 package.json + package-lock.json、自动提交、打 tag
git push --follow-tags                       # 推提交和 tag；release.yml 只认 v* tag，自动多平台打包
```

- **不要手改 package.json 版本号**——lockfile 不会跟着同步（历史上 package-lock.json 的 version 曾因此停留在旧版本）。
- bump 提交由 `npm version` 自动生成且独立；它默认拒绝脏工作区，所以先提交完代码改动再发版，天然不会混提交。
- 日常功能更新用 patch（现状惯例），破坏性改动用 minor。

## 目录与分层

- `electron/` 主进程，**纯 JS ESM**（`preload.cjs` 除外）。按职责拆模块：`main.js`（窗口/生命周期/扩展 UI 桥）、`pi-process.js`（运行时解析 + RPC 子进程）、`sessions.js`（扫描/标题/fork/导出）、`git.js`、`tasks.js`（后台任务桥 + pi-bg）、`workspace.js`、`projects.js`、`config-ipc.js` + `config.js`、`diag.js`、`ipc.js`。新功能进对应模块，不要往 `main.js` 里堆。
- `src/` 渲染层 React 19 + TypeScript + Tailwind v4，路径别名 `@/* → src/*`。
  - `hooks/usePi.ts`：所有 pi 事件进单一 reducer，是渲染层状态核心
  - `components/ui/` shadcn/ui、`components/ai-elements/` Vercel AI Elements，优先复用
- `runtime/`：pi 的 bundle（stage 脚本生成），`dist/`、`release/` 同为生成物。

## 硬性规则

- **IPC**：所有 `ipcMain.handle` 必须经 `ipc.js` 的 `safeHandle` 注册，参数用 `requireString` / `requireObject` 等校验；启动期预期错误（消息含 `pi 未运行` / `pi 重启中`）不记日志。
- **渲染层唯一 API 面是 `window.pi`**（preload contextBridge）；新增主进程能力 = 新 channel + preload 方法，渲染层不直接碰 Node。
- **RPC stdout 按 LF 严格切分**（不要换回 readline——它会额外切 U+2028/U+2029，JSON 字符串里合法）。
- **prompt 总是带 `streamingBehavior`**：空闲时 pi 忽略，流式中缺失会被拒。
- 会话 JSONL 是 pi 的内部格式（当前 v3，`SUPPORTED_SESSION_VERSION`）：手写/复制文件前必须过版本守卫；标题解析已有廉价预过滤，别逐行 `JSON.parse` 全量。
- `PiProcess` 的 exit 回调：被新进程顶替的旧进程不算新闻，但 `stop()` 主动停的**必须**照常触发 `onExit`（`this.stopped` 标记）——槽清理与退出钩子都挂在上面，历史 bug。
- **新建会话必须走 `pi:createSession`（新开池槽），不要用 pi 的 `new_session`**：后者是替换当前进程里的会话，会 teardown 正在跑的回合——"同项目开第二个会话就把第一个打断"的根因。后台会话的完整事件不转发，只发 `session_status` 驱动运行指示。项目里的「+」/打开项目也要走它；`pi:start` 的新会话必须用**唯一临时键**，绝不能拿 `null` 当池键（两次 boot 会命中同一个槽，把正在跑的会话当成新会话复用）。
- **阻塞型扩展对话框按会话归属记账**（`pendingDialogs: id → {sessionFile, request, dialog}`）：切会话/开新会话时用 `pool.stashDialog` 暂存回对应槽、切回时重放，回答也发给对话框所属会话。直接丢弃会让 pi 永远等一个没人回答的响应，正在跑的回合卡死在半路——表现为"在别的项目新建对话把这边打断了"。**回答后必须 `pool.clearDialog(owner,id)`**：槽里的 pendingDialog 不清掉，切走再切回会把已确认的计划/审批重放一遍（用户报障"确认过的 plan 又让确认"）。
- 渲染层事件订阅 effect 每次挂载都要重新注册，boot 用 `started` ref 护栏只跑一次（StrictMode 双挂载，历史 bug）。
- 注释与用户可见文案用中文，标识符用英文，与现有代码一致。
- **危险操作（删除/卸载/还原）的确认框必须用 `useConfirm()`（`src/components/ui/confirm-dialog.tsx`），不要用 `window.confirm`**：原生弹框和暗色 UI 割裂，阻塞渲染；CDP 驱动的 E2E 遇到原生 confirm 会直接挂住。
- **模型专用的注入文本不上屏**：附件解析正文（`<attachment name=…>` 块）、`/skill:` 展开的 `<skill …>` 正文、`[Image: original …]` 尺寸提示、计划/双模型指令前缀都只留在会话记录里；渲染层（用户气泡、排队 chip、会话树、顶栏标题）用 `src/lib/promptPrefixes.ts` 的 `stripAttachmentBlocks` / `stripSkillBlock` / `stripImageNotes` / `stripDirective` 剥离，侧栏标题用 `session-files.js` 的 `titleFromUserText`。
- **长会话滚动**：`Transcript` 用 `@tanstack/react-virtual` 按回合虚拟化（只挂可视区 + overscan，`measureElement` 动态测高）；**不要手工 `scrollToIndex`**（会让 `use-stick-to-bottom` 误判用户上滚、停止跟随）。会话切换用 `key={sessionFile}` 重挂载；渲染层 `viewCache` 按会话缓存消息/状态/UI，切回先上屏、`messageCount` 不变就跳过 `get_messages`，进程被回收时 `pi:switchSession({wait:false})` + 主进程后台预热；切视图**不要** `refreshSessions()`（改为 `agent_settled`/后台 `session_status(false)` 后 debounce）。侧栏悬停预热（`pi:warmSession`）有并发上限 3、预热完 `pool.trim(8)` 按 LRU 回收空闲槽；滚动位置/行高用模块级 `scrollCache`（offset+atBottom+virtualizer snapshot）恢复，切回非贴底会话要等测量收敛后重试，别用 `scrollToIndex`。**事件必须批量合并**（delta 以及 tool/widget/status/queue 攒 16ms 再进 reducer；`message_end`/`agent_end`/`agent_settled`/对话框等要先同步 flush 积压批次，顺序不能反），且**不要用 requestAnimationFrame 做合并**——窗口被遮挡/最小化时 rAF 暂停，deltas 会憋到 `message_end` 一次性出现（实测"流式全丢"）。**Composer 与 `HeaderBar` 是 memo**：children 必须用 `useMemo` 稳定、回调必须用 ref 包装（`stableSubmit`/`stableToggleSplit`），别传内联箭头或每次新造元素，否则 memo 直接失效。另外：正在写的最后一块 markdown 按 60ms 节流、流式期间关 shiki；`SessionSidebar` 按低频字段 memo（messages/streaming/tools 变化不重渲染），新面板别直接拿整个 `state` 当 prop 还指望它稳定。
- **正文链接 token**：`src/lib/linkify.ts` 的 rehype 插件把 URL/本地绝对路径变成可点击 token（跳过 code/pre/a；必须排在 `defaultRehypePlugins` 之后，避免 sanitize 清属性）。URL 走 `pi:openExternal`；本地目录走文件管理器，文件先 `approvePreviewFile` 再发 `preview_file` 让右侧面板预览（图片 data URL / markdown 渲染 / 文本 shiki）。
- **正文链接 token**：`src/lib/linkify.ts` 的 rehype 插件把 URL/本地绝对路径变成可点击 token（跳过 code/pre/a；必须排在 `defaultRehypePlugins` 之后，避免 sanitize 清属性）。URL 走 `pi:openExternal`；本地目录走文件管理器，文件先 `approvePreviewFile` 再发 `preview_file` 让右侧面板预览（图片 data URL / markdown 渲染 / 文本 shiki）。
- **浏览器控制默认内置**：AI 操作右侧 `BrowserPanel` 的 `<webview>`，主进程 `electron/browser-control.js` 用 Electron 官方 `webContents.debugger`（CDP）发可信输入/截图，扩展通过 `PI_DESKTOP_BROWSER_SOCK` 桥调用；`browser_open` 自动开面板。**不要另开外部窗口当默认**。设置可选内置 / 系统 Chrome / Edge（外部走 Playwright，`playwright-core` 随扩展分发，不下载 Chromium；旧 `auto` 值读取时迁移为 `builtin`）。工具名 `browser_*`，snapshot 的 `data-pi-ref` selector 是唯一可靠定位；设置存 `<AGENT_DIR>/browser-control.json`，默认 `builtin`。
- **浏览器手动选取元素**：`BrowserPanel` 准星注入的选择脚本必须在 `window.__piElementPicker` 登记 `cancel()` 并处理 Esc，宿主在再次点准星 / Esc / 页面导航 / 面板卸载时都要取消（否则全局 click 监听会把页面点击吞掉，用户表现为"选定模式卡住"）；选中结果提供「引用到输入框」（保留草稿追加 URL/标题/tag/selector/文本）与「复制 selector」，不要只显示 selector。
- **硬件加速**：Electron 默认开启；`ui.json` 的 `hardwareAcceleration === false` 时在 ready 前 `app.disableHardwareAcceleration()`（设置 → 外观 → Chrome 硬件加速，需重启生效）。
- **硬件加速**：Electron 默认开启；`ui.json` 的 `hardwareAcceleration === false` 时在 ready 前 `app.disableHardwareAcceleration()`（设置 → 外观 → Chrome 硬件加速，需重启生效）。
- **每回合文件改动**（`turn-changes.js`）：prompt 前用临时 `GIT_INDEX_FILE` 打 baseline 树（含未跟踪），agent_settled 再打 after 树，`git diff --numstat <baseline> <after>` 才是本轮改动；**不要**直接 `git diff <tree>`（未跟踪文件会按 index 误判删除）。记录存 `<APP_HOME>/turn-changes.json`，卡片挂最后一条 assistant 消息时间戳；撤销按 baseline 恢复，审查用 baseline→afterTree。
- **代码高亮走 Worker 插件**：Streamdown 2.x 不传 `plugins.code` 就完全不渲染高亮（代码块只显示原文）。`src/lib/highlight-plugin.ts` + `highlight.worker.ts` 负责按需加载 grammar/主题、异步回填 token；`chat.tsx` 的 `MD_PLUGINS` 必须是模块级常量（Streamdown 用引用比较），别每次渲染新建对象。
- UI 交互默认对齐 ZCode Desktop 的行为（Enter 发送、流式排队/steer、弹层从输入框上方出、模型选择器内嵌输入框）。

## 跨平台

Windows 与实际 macOS 均已真机日常使用（命名管道、`cmd /d /s /c`、`taskkill /T`、`pi-bg.cmd`、PATHEXT、任务栏图标/AUMID 均已实测）。路径拼接用 `path.delimiter` / 双分隔符。

## 环境变量

`PI_DEV_URL`（热更新）、`PI_CLI` / `PI_NODE`（覆盖 pi CLI/解释器）、`PI_DEBUG`（调试对话框/widget/优雅退出 + boot 日志）、`PI_DESKTOP_HOME` / `PI_AGENT_DIR`（数据目录覆盖，E2E 必须设）、`PI_DESKTOP_TERM_SOCK`（主进程注入给 pi 的任务桥地址）。

## 已知风险（改相关区域时注意）

- 会话存储保持 pi 的 JSONL（唯一事实来源，别换存储）；外壳的 SQLite（`electron/session-index.js`，`node:sqlite`）只做索引：`sessions` 元数据（只 stat + SELECT）、`messages_fts` 全文（**CJK 要在字符间插空格再建索引/查询**，否则 unicode61 搜不到子串）、`session_views` 尾部消息缓存（`get_messages` 写穿，重启先上屏）。`scanSessions()` 仍是回退路径。
- **pi 的 `settings.json` 是 pi 进程私有**：旁路写会被它下一次 save 整文件覆盖（思考档位因此走 ui.json + 注入，见 DEVELOPMENT §7.9）。
- **默认工具集**：pi 内置工具默认只有 `read/bash/edit/write`，grep/find/ls 要显式启用。桌面端 spawn pi 时统一传 `--tools +grep,+find,+ls`（`electron/main.js` 的 buildArgs 与 `electron/agents.js`，修饰符叠加在用户 `defaultTools` 之上），不要再往 pi 的 settings.json 里写 `defaultTools`。
- **扩展不能是黑盒**：`desktop-health.ts`（`electron/extension-health.js`）在 session_start/turn_end 把 `getAllTools()/getCommands()` 的 `sourceInfo` 写到 `<AGENT_DIR>/extension-health.json`；设置 → 扩展（`/plugin`）必须展示健康快照、目录扩展、npm 包、运行期错误与日志；聊天里的工具行标注扩展来源、斜杠命令标本地/扩展/技能/模板、`extension_error` 出顶部提示条。后台会话的 `extension_error` 也要转发给主进程记账（`session-pool`）。改这块先看 DEVELOPMENT §7.11.5。
- **思考档位必须按模型支持的列表收敛**：pi 的 `get_available_thinking_levels` 是唯一事实（`reasoning:false` 只有 `off`；`xhigh`/`max` 仅当模型声明了 `thinkingLevelMap` 才存在；其余不支持的档位会被静默 clamp，如 `max→high`，并广播 `thinking_level_changed`）。UI 用 `state.thinkingLevels` 渲染、按 `get_state`/事件的实际生效值回写，**不要写死 7 档**。配置入口在设置 → 模型设置 → 模型「参数」的推理档位/推理格式；`saveProvider` / `readProviders` 必须保留 `thinkingLevelMap` + `compat`（历史上保存会丢这两个字段），保存后重启 pi 才生效。
- **协作/权限模式走同一扩展，不要用 prompt 前缀**：`plan-mode.ts`（`electron/plan-mode-extension.js`）按 `.plan-mode.json` 的 `mode` 分四档——`plan` 只读计划（Enter/ExitPlanMode + `before_agent_start` 注入）、`ask` 改文件/命令逐次确认、`auto` 工作区内编辑免确认+危险命令确认（默认）、`full` 全放行；工具闸门是 `pi.on("tool_call")`，确认卡片走 `ctx.ui.confirm`（应用内 `ExtensionDialog`）。UI 选择器在输入框下方，IPC 是 `pi:setAgentMode` / `pi:getPlanMode`。注意系统提示 section 名必须匹配 `^[a-z][a-z0-9_-]*$`（写成 `"Plan mode"` 会让 pi 拒绝整个请求，见 DEVELOPMENT §7.11.1）。
- **新目录作为项目打开前必须确认信任**（对齐 ZCode「信任此文件夹吗？」）：`trust:check` 的 `known`（已在项目列表或已有会话）自动放行，其余由渲染层 `TrustFolderDialog` 确认并 `trust:add`；`openProject` 里先查信任再 `projects.add`，否则新目录会因「已知」被直接放行。
- **远程访问是内置模块**：`electron/remote-extension.js` 把应用自带的 `pi-mobile` 及整棵依赖复制到 `<agent>/extensions/pi-mobile` + `extensions/node_modules`；不要再把 `pi-mobile` 加进「推荐扩展」。`/remote` 是 pi 扩展命令，必须以 prompt 文本发送（pi 会先执行命令、不入模型回合），并且手机只走 HTTPS（Tailscale/自建反代），hub 只监听回环。
- **自研扩展的依赖解析以扩展文件为基准**（只有 typebox/@earendil-works 被别名进 runtime）：引第三方包要装到 `<agent>/extensions/node_modules`（table 扩展的 SheetJS 就是这么做的）。
- **技能有两个用户级根**：`<AGENT_DIR>/skills` 与 `~/.agents/skills`（`config.USER_SKILL_ROOTS`）。删除/读取的路径守卫必须覆盖两者，否则共享技能会"点了删除没反应"。
- **侧栏项目分组由会话的 cwd 推出来**：`projects:remove` 只改 projects.json 不会让有会话的项目消失。渲染层要用 `projects.state().removed` 把整组会话一起过滤掉（会话文件仍在磁盘上，重新添加文件夹即恢复）。
- **想"逼模型补做一件事"要走 boundary**：`agent_before_settle`（收尾前）和 `turn_end`（每次 assistant 消息后）都支持返回 `entries:[custom_message, …]` + `continue:true`。`sendUserMessage` 在回合仍在跑时会被拒，提醒根本到不了模型——todo 的自动打勾提醒曾因此完全失效。注意 `continue:true` 每次 boundary 只请求一次，同批要按签名/计数防循环；新用户输入用 `input` 事件判断，别用 `agent_start`（它对每次 provider 请求都触发）。
- **todo 工具是 `TodoWrite`（全量列表 + status）**：对齐 Claude Code / ZCode / opencode，每次调用发送整份 `todos` 并替换上一份；旧的 add/toggle 增量接口已废弃。模型"懒得建清单"要靠三处兜：工具描述/promptGuidelines（3+ 步骤、拿不准就用）、`turn_end` 连续 6 回合作业无写入时提醒、`agent_before_settle` 未完成项提醒。
- `App.tsx`（~900 行）与 `settings-dialog.tsx`（~1700 行）偏大，改时优先局部修改，拆分是既定方向但尚未做。
