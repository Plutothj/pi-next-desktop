// 供应商保存必须保留 pi 的思考档位映射与 compat：
// 历史上 saveProvider 只写 id/name/reasoning/contextWindow 等，用户配好的
// thinkingLevelMap（xhigh/max 的发送值）和 thinkingFormat 一编辑就丢。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-cfg-"));
process.env.PI_AGENT_DIR = dir;
const { saveProvider } = await import(
  pathToFileURL(path.join(import.meta.dirname, "..", "electron", "config.js")).href
);

test("saveProvider 保留 thinkingLevelMap / compat，null 表示明确不支持", () => {
  saveProvider({
    name: "tokenhub",
    displayName: "tokenhub",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    models: [
      {
        id: "deepseek-v4.1-flash-1017",
        name: "DeepSeek",
        reasoning: true,
        contextWindow: 1048576,
        maxTokens: 65536,
        thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null },
        compat: { thinkingFormat: "deepseek", supportsReasoningEffort: true },
      },
    ],
  });

  const raw = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"));
  const model = raw.providers.tokenhub.models[0];
  assert.deepEqual(model.thinkingLevelMap, {
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  });
  assert.deepEqual(model.compat, { thinkingFormat: "deepseek", supportsReasoningEffort: true });

  // 文件里可能有编辑器没暴露的 pi 字段（手工配置/未来版本）：保存时不能丢
  raw.providers.tokenhub.models[0].samplingParams = { temperature: 0.3 };
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify(raw, null, 2));

  // 再次保存：空值/非法键被清掉，其余原样
  saveProvider({
    name: "tokenhub",
    displayName: "tokenhub",
    api: "openai-completions",
    baseUrl: "https://example.invalid/v1",
    models: [
      {
        id: "deepseek-v4.1-flash-1017",
        name: "DeepSeek",
        reasoning: true,
        thinkingLevelMap: { max: "max", bogus: "x", low: "  " },
        compat: { thinkingFormat: "openai" },
      },
    ],
  });
  const again = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8")).providers.tokenhub
    .models[0];
  assert.deepEqual(again.thinkingLevelMap, { max: "max" });
  assert.deepEqual(again.compat, { thinkingFormat: "openai" });
  // 编辑器没暴露的字段不能因为保存一次就丢
  assert.deepEqual(again.samplingParams, { temperature: 0.3 });

  fs.rmSync(dir, { recursive: true, force: true });
});
