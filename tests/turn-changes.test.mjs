// 回合改动：基线树、逐轮 diff、按轮撤销（不吞掉上一轮的修改）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-turn-changes-"));
process.env.PI_DESKTOP_HOME = path.join(root, "home");
process.env.PI_AGENT_DIR = path.join(root, "agent");

const repo = path.join(root, "repo");
const sessionFile = path.join(root, "sessions", "s1.jsonl");

function git(...args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function waitFor(fn, timeout = 10_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      try {
        const value = fn();
        if (value) return resolve(value);
      } catch {}
      if (Date.now() - started > timeout) return reject(new Error("等待超时"));
      setTimeout(tick, 50);
    };
    tick();
  });
}

test("每回合记录改动文件，撤销只回滚该回合", async () => {
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, "");
  git("init", "-q");
  git("config", "user.email", "e2e@example.com");
  git("config", "user.name", "E2E");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  fs.writeFileSync(path.join(repo, "deleted.txt"), "gone\n");
  git("add", ".");
  git("commit", "-qm", "init");

  const { createTurnTracker, listTurnChanges, turnChangeDiff, undoTurnChange } = await import(
    "../electron/turn-changes.js"
  );
  const events = [];
  const tracker = createTurnTracker({ send: (rec) => events.push(rec) });

  // 第一回合：改 tracked、删 deleted、加 new
  await tracker.begin(sessionFile, repo);
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\nfirst\n");
  fs.writeFileSync(path.join(repo, "new.txt"), "new1\nnew2\n");
  fs.rmSync(path.join(repo, "deleted.txt"));
  tracker.handleEvent(sessionFile, repo, {
    type: "message_end",
    message: { role: "assistant", timestamp: 111 },
  });
  tracker.handleEvent(sessionFile, repo, { type: "agent_settled" });

  const first = await waitFor(() => {
    const list = listTurnChanges(sessionFile);
    return list.length === 1 ? list[0] : null;
  });
  assert.equal(first.afterTimestamp, 111);
  assert.equal(first.files.length, 3);
  const byPath = new Map(first.files.map((file) => [file.path, file]));
  assert.ok(byPath.has("tracked.txt"));
  assert.ok(byPath.has("deleted.txt"));
  assert.ok(byPath.has("new.txt"));
  assert.equal(first.additions, 3);
  assert.equal(first.deletions, 1);
  assert.ok(events.some((rec) => rec.type === "turn_changes" && rec.record.id === first.id));

  const diff = await turnChangeDiff(sessionFile, first.id, "tracked.txt");
  assert.equal(diff.ok, true);
  assert.equal(diff.oldText, "base\n");
  assert.equal(diff.newText, "base\nfirst\n");

  // 第二回合：再改 new；基线应包含第一回合的 new1/new2
  await tracker.begin(sessionFile, repo);
  fs.writeFileSync(path.join(repo, "new.txt"), "new1\nnew2\nsecond\n");
  tracker.handleEvent(sessionFile, repo, {
    type: "message_end",
    message: { role: "assistant", timestamp: 222 },
  });
  tracker.handleEvent(sessionFile, repo, { type: "agent_settled" });
  const second = await waitFor(() => {
    const list = listTurnChanges(sessionFile);
    return list.length === 2 ? list[1] : null;
  });
  assert.equal(second.files.length, 1);
  assert.equal(second.files[0].path, "new.txt");
  assert.equal(second.files[0].additions, 1);

  // 撤销第二回合：new 回到第一回合的内容
  const undoSecond = await undoTurnChange(sessionFile, second.id);
  assert.equal(undoSecond.ok, true);
  assert.equal(fs.readFileSync(path.join(repo, "new.txt"), "utf8"), "new1\nnew2\n");

  // 撤销第一回合：tracked 回 base、new 被删、deleted 恢复
  const undoFirst = await undoTurnChange(sessionFile, first.id);
  assert.equal(undoFirst.ok, true);
  assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "base\n");
  assert.equal(fs.existsSync(path.join(repo, "new.txt")), false);
  assert.equal(fs.readFileSync(path.join(repo, "deleted.txt"), "utf8"), "gone\n");
});

test("非 git 目录不产生回合记录", async () => {
  const plain = path.join(root, "plain");
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, "a.txt"), "a\n");
  const { createTurnTracker, listTurnChanges } = await import("../electron/turn-changes.js");
  const tracker = createTurnTracker({ send: () => {} });
  const file = path.join(root, "sessions", "plain.jsonl");
  await tracker.begin(file, plain);
  fs.writeFileSync(path.join(plain, "a.txt"), "changed\n");
  tracker.handleEvent(file, plain, { type: "agent_settled" });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(listTurnChanges(file).length, 0);
});
