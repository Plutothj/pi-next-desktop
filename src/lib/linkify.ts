// 把 assistant 正文里的 URL / 本地绝对路径变成可点击 token。
// 用 rehype 插件在 markdown AST 上做（跳过 code/pre/a），这样不会破坏代码块里的
// 路径示例，也不需要正则替换整段 markdown（容易把链接/代码改坏）。
//
// 本地路径统一编码成 pi-local://，由 <LocalLink> 决定打开预览还是文件管理器。
import type { Element, Root, Text } from "hast";

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const WIN_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\|~[\\/])[^\s<>"'`]+/g;
const POSIX_PATH_RE = /(?:\/[\w.@+%-]+){2,}\/?/g;

const TRAILING = /[.,;:!?。，；：！？）】」》"'`]+$/;

function trimToken(token: string) {
  return token.replace(TRAILING, "");
}

function isPath(token: string) {
  return (
    /^[A-Za-z]:[\\/]/.test(token) ||
    token.startsWith("\\\\") ||
    token.startsWith("~/") ||
    token.startsWith("~\\") ||
    token.startsWith("/")
  );
}

function linkNode(token: string): Element {
  return {
    type: "element",
    tagName: "a",
    properties: {
      href: isPath(token) ? `pi-local://${encodeURIComponent(token)}` : token,
      className: [isPath(token) ? "pi-local-link" : "pi-url-link"],
    },
    children: [{ type: "text", value: token }],
  };
}

function splitText(value: string): (Text | Element)[] {
  const matches: { index: number; token: string }[] = [];
  // URL 优先；本地路径从 URL 之后的片段里找，避免把 https://host/a/b 拆成路径
  const urlSpans: [number, number][] = [];
  for (const match of value.matchAll(URL_RE)) {
    const token = trimToken(match[0]);
    if (token.length <= "https://".length) continue;
    matches.push({ index: match.index ?? 0, token });
    urlSpans.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
  }
  const insideUrl = (index: number) => urlSpans.some(([start, end]) => index >= start && index < end);
  for (const regex of [WIN_PATH_RE, POSIX_PATH_RE]) {
    for (const match of value.matchAll(regex)) {
      const index = match.index ?? 0;
      if (insideUrl(index)) continue;
      const token = trimToken(match[0]);
      if (token.length < 2) continue;
      // 已经和某个 token 重叠（比如 Windows 路径里再匹配 POSIX）就跳过
      if (matches.some((entry) => index >= entry.index && index < entry.index + entry.token.length)) {
        continue;
      }
      matches.push({ index, token });
    }
  }
  if (!matches.length) return [{ type: "text", value }];
  matches.sort((a, b) => a.index - b.index);
  const out: (Text | Element)[] = [];
  let cursor = 0;
  for (const { index, token } of matches) {
    if (index < cursor) continue;
    if (index > cursor) out.push({ type: "text", value: value.slice(cursor, index) });
    out.push(linkNode(token));
    cursor = index + token.length;
  }
  if (cursor < value.length) out.push({ type: "text", value: value.slice(cursor) });
  return out;
}

function walk(node: Root | Element, blocked = false) {
  if (!node.children) return;
  const nextBlocked = blocked || (node.type === "element" && ["code", "pre", "a"].includes(node.tagName));
  for (let index = 0; index < node.children.length; index++) {
    const child = node.children[index];
    if (child.type === "text") {
      if (nextBlocked) continue;
      const parts = splitText(child.value);
      if (parts.length === 1 && parts[0].type === "text") continue;
      node.children.splice(index, 1, ...parts);
      index += parts.length - 1;
      continue;
    }
    if (child.type === "element") walk(child, nextBlocked);
  }
}

export function rehypeLinkify() {
  return (tree: Root) => {
    walk(tree);
  };
}
