// ~/.zcode/agents/<id>.md 的读写。frontmatter 形状与 ZCode 自定义 agent 定义一致：
// name / description / color / model / thoughtLevel / tools / injectAgentsMd，正文是系统提示词。
// 认识的键按固定顺序重写；不认识的键原样保留，保证读进来再写出去不丢东西。
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const TOOLS = ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "WebFetch", "WebSearch", "TodoWrite"];
export const COLORS = ["red", "orange", "yellow", "green", "blue", "purple", "cyan", "magenta", "gray"];
const KNOWN = ["name", "description", "color", "model", "thoughtLevel", "tools", "injectAgentsMd"];
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

const unquote = (v) => {
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      /* 不是合法 JSON 字符串就按原样用 */
    }
  }
  return s;
};

export function parseAgent(src) {
  const m = FRONT.exec(src);
  if (!m) return null;
  const a = { body: m[2].trim(), tools: [], extra: {}, extraLines: [] };
  let inTools = false;
  for (const line of m[1].split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const km = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(t);
    if (km) {
      inTools = km[1] === "tools" && km[2] === "";
      if (inTools) continue;
      if (KNOWN.includes(km[1])) a[km[1]] = unquote(km[2]);
      else a.extra[km[1]] = km[2];
    } else if (inTools && t.startsWith("- ")) a.tools.push(unquote(t.slice(2)));
    else a.extraLines.push(line);
  }
  return a;
}

// a.body 是系统提示；从团队角色同步时传的是 a.system
export function renderAgent(a) {
  const L = ["---", `name: ${JSON.stringify(a.name || a.id)}`, `description: ${JSON.stringify(a.description || "")}`];
  if (a.color) L.push(`color: ${a.color}`);
  if (a.model) L.push(`model: ${a.model}`);
  if (a.thoughtLevel) L.push(`thoughtLevel: ${a.thoughtLevel}`);
  if (a.tools?.length) {
    L.push("tools:", ...a.tools.map((t) => `  - ${t}`));
  }
  L.push(`injectAgentsMd: ${"injectAgentsMd" in a ? a.injectAgentsMd : true}`);
  for (const [k, v] of Object.entries(a.extra || {})) L.push(`${k}: ${v}`);
  if (a.extraLines?.length) L.push(...a.extraLines);
  const body = "body" in a ? a.body : a.system;
  L.push("---", "", body || "");
  return L.join("\n").replace(/\r?\n/g, "\n") + "\n";
}

export async function listAgents(dir) {
  let names = [];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".md")).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const src = await readFile(join(dir, n), "utf8");
    const parsed = parseAgent(src);
    if (!parsed) continue;
    out.push({ id: n.slice(0, -3), file: join(dir, n), ...parsed });
  }
  return out;
}
