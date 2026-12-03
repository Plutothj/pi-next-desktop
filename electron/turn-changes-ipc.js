// 回合改动 IPC：列表 / 审查 diff / 撤销。纯逻辑在 turn-changes.js，
// 这里单独拆出来，保证 node 单测可以直接 import 逻辑模块而不拉起 Electron。
import { requireString } from "./ipc-helpers.js";
import { safeHandle } from "./ipc.js";
import { listTurnChanges, turnChangeDiff, undoTurnChange } from "./turn-changes.js";

export function registerTurnChangeHandlers({ send } = {}) {
  safeHandle("turns:list", (_e, { sessionFile } = {}) =>
    listTurnChanges(requireString(sessionFile, "sessionFile")),
  );

  safeHandle("turns:undo", (_e, { sessionFile, id } = {}) => {
    const file = requireString(sessionFile, "sessionFile");
    const turnId = requireString(id, "id");
    return undoTurnChange(file, turnId);
  });

  safeHandle("turns:diff", (_e, { sessionFile, id, path: file } = {}) => {
    const session = requireString(sessionFile, "sessionFile");
    const turnId = requireString(id, "id");
    const rel = requireString(file, "path");
    return turnChangeDiff(session, turnId, rel);
  });

  // E2E：注入一张假的回合改动卡片，只验证 UI 渲染（不碰 git）
  safeHandle("turns:debug", (_e, { record } = {}) => {
    if (process.env.PI_DEBUG !== "1" || !record || !send) return { ok: false };
    const sessionFile = requireString(record.sessionFile, "sessionFile");
    send({ type: "turn_changes", sessionFile, record: { ...record, sessionFile } });
    return { ok: true };
  });
}
