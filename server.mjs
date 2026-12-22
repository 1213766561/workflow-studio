#!/usr/bin/env node
// workflow-studio 本地服务（零依赖，Node 18+）。
//   node server.mjs --project <目录>          启动；已经在跑就打印现有地址
//   node server.mjs --project <目录> --stop   停止
//   node server.mjs --project <目录> --status 查看状态
// 启动后服务在后台常驻：Windows 上经 WMI 在作业对象之外创建，不随启动它的工具一起结束。
// 端口和 token 按工作区固定，重启后地址不变；前台进程的 stdout/stderr 写在 workflow-studio/server.out.log。
// 职责：静态页 + 读写项目 .zcode 下的工作流文件 + 运行请求队列。
// 安全：只监听 127.0.0.1；/api/* 必须带 token（每个工作区一个，存在 workflow-studio/token）；写入限定在几个固定目录内。
import { createServer } from "node:http";
import { appendFileSync, openSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { readFile, writeFile, mkdir, readdir, stat, unlink, rename, appendFile } from "node:fs/promises";
import { join, resolve, dirname, extname } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { generate } from "./lib/generate.mjs";
import { sampleDesign } from "./lib/sample.mjs";
import { listAgents, renderAgent, parseAgent, TOOLS, COLORS } from "./lib/agents.mjs";
import { normalizeModels, loadProviderModels } from "./lib/models.mjs";
import { agyInfo } from "./lib/agy.mjs";
import { detach } from "./lib/detach.mjs";
import { readQueue, mutateQueue, appendQueueItem, patchQueueItem, removeQueueItem, readProgressSnapshots } from "./lib/queue-file.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(join(HERE, ".zcode-plugin", "plugin.json"), "utf8")).version;
const PUBLIC = join(HERE, "public");
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

// ───────────────────────── 参数与路径 ─────────────────────────

function parseArgs(argv) {
  const o = { project: process.cwd(), port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--project") o.project = argv[++i];
    else if (a === "--port") o.port = Number(argv[++i]) || 0;
    else if (a === "--stop") o.stop = true;
    else if (a === "--status") o.status = true;
    else if (a === "--foreground") o.foreground = true; // 内部用：真正的服务进程（由启动代理拉起）
  }
  return o;
}

const opts = parseArgs(process.argv.slice(2));
const project = resolve(opts.project);
const home = homedir();
const studioDir = join(project, ".zcode", "workflow-studio");
const designsDir = join(studioDir, "designs");
const serverFile = join(studioDir, "server.json");
const queueFile = join(studioDir, "queue.json");
const runsFile = join(studioDir, "runs.json");
const managedFile = join(studioDir, "managed-agents.json");
const modelsFile = join(studioDir, "models.json");
const tokenFile = join(studioDir, "token");
const outFile = join(studioDir, "server.out.log");
const wfDirs = { project: join(project, ".zcode", "workflows"), global: join(home, ".zcode", "workflows") };
const agentsDir = join(home, ".zcode", "agents");
const draftsDir = join(project, ".zcode", "workflow-drafts");
const runsDir = join(project, ".zcode", "workflow-runs");

// ───────────────────────── 小工具 ─────────────────────────

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}
async function writeJson(file, value) {
  await writeText(file, JSON.stringify(value, null, 2) + "\n");
}
async function writeText(file, text) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  try {
    await rename(tmp, file);
  } catch {
    await writeFile(file, text, "utf8"); // 目标被别的程序占着时退回直接写
    await unlink(tmp).catch(() => {});
  }
}
function send(res, code, data, type = "application/json; charset=utf-8") {
  const body = typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  // Connection: close——不复用连接。Node 默认 5 秒回收空闲连接，浏览器之后再复用它就会被重置，
  // 表现为页面停一会儿后刷新落到错误页。本地单用户工具，每个请求新建连接的开销可以忽略。
  try {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(body), Connection: "close" });
    res.end(body);
  } catch (e) {
    // 浏览器已经走了（关页面、点刷新）：这次响应没人收，记一笔就行
    diag(`send-failed ${e?.code || ""} ${e?.message}`);
  }
}

// 诊断日志：只记页面与静态资源请求、被放弃的请求、连接异常和进程级错误；接口轮询不记
const LOG_FILE = join(studioDir, "server.log");
function diag(line) {
  appendFile(LOG_FILE, `${new Date().toISOString()} ${line}\n`).catch(() => {});
}
process.on("uncaughtException", (e) => diag(`uncaughtException ${e?.stack || e}`));
process.on("unhandledRejection", (e) => diag(`unhandledRejection ${e?.stack || e}`));
async function readBody(req, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("请求体过大"), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}
const unq = (v) => {
  const s = String(v ?? "").trim();
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  }
  if (s === "true") return true;
  if (s === "false") return false;
  return s;
};

// 解析 .dwf.ts：文件头是 /* zcode-workflow … */ 的 YAML 元数据（本工具只写扁平键 + args 两层）
function parseSaved(source) {
  const lines = source.split("\n");
  let n = 0;
  while (n < lines.length && lines[n].trim() === "") n++;
  if (n >= lines.length || lines[n].trim() !== "/* zcode-workflow") return { meta: null, script: source };
  let o = n + 1;
  while (o < lines.length && lines[o].trim() !== "*/") o++;
  if (o >= lines.length) return { meta: null, script: source };
  return { meta: parseMetaYaml(lines.slice(n + 1, o).join("\n")), script: lines.slice(o + 1).join("\n") };
}
function parseMetaYaml(text) {
  const meta = { description: "", whenToUse: "", args: [] };
  let cur = null;
  let inArgs = false;
  for (const raw of text.split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const m = /^(\s*)([A-Za-z_][\w-]*):\s*(.*)$/.exec(raw);
    if (!m) continue;
    const [, ind, key, val] = m;
    if (ind === "") {
      inArgs = key === "args" && val === "";
      cur = null;
      if (!inArgs && val !== "") meta[key] = unq(val);
    } else if (inArgs && ind.length === 2) {
      cur = { name: key };
      meta.args.push(cur);
    } else if (cur && ind.length === 4) {
      cur[key] = key === "required" ? unq(val) === true : unq(val);
    }
  }
  return meta;
}

async function listDir(dir, filter) {
  try {
    return (await readdir(dir)).filter(filter).sort();
  } catch {
    return [];
  }
}
async function fileMeta(file) {
  const s = await stat(file);
  return { mtime: s.mtimeMs, size: s.size };
}

async function listWorkflows() {
  const out = [];
  for (const scope of ["project", "global"]) {
    for (const n of await listDir(wfDirs[scope], (x) => x.endsWith(".dwf.ts"))) {
      const file = join(wfDirs[scope], n);
      try {
        const src = await readFile(file, "utf8");
        const { meta } = parseSaved(src);
        out.push({
          scope,
          name: n.slice(0, -7),
          path: file,
          description: meta?.description || "",
          whenToUse: meta?.whenToUse || "",
          args: meta?.args || [],
          valid: Boolean(meta),
          managed: src.includes("由 workflow-studio 生成"),
          ...(await fileMeta(file)),
        });
      } catch {
        /* 读不了的文件跳过 */
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

let modelsCache = { mtimeMs: -1, list: null };
async function getModels() {
  try {
    const st = await stat(modelsFile);
    if (modelsCache.list && st.mtimeMs === modelsCache.mtimeMs) return modelsCache.list;
    modelsCache = { mtimeMs: st.mtimeMs, list: normalizeModels((await readJson(modelsFile, {})).models) };
    return modelsCache.list;
  } catch {
    return loadProviderModels(home);
  }
}

async function managedAgents() {
  const v = await readJson(managedFile, []);
  return Array.isArray(v) ? v : [];
}

// 覆盖或删除 agent 文件前留一份旧版本；每个标识最多留 10 份
async function backupAgent(id, content) {
  const dir = join(studioDir, "agent-backups");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${id}.${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  await writeFile(file, content, "utf8");
  const olds = (await readdir(dir)).filter((n) => n.startsWith(`${id}.`) && n.endsWith(".md")).sort();
  for (const n of olds.slice(0, -10)) await unlink(join(dir, n)).catch(() => {});
  return file;
}

// ───────────────────────── API ─────────────────────────

async function api(req, res, pathname, url) {
  const q = Object.fromEntries(url.searchParams);
  const method = req.method;
  const route = `${method} ${pathname}`;

  if (route === "GET /api/context") {
    return send(res, 200, {
      version: VERSION,
      project,
      home,
      dirs: { workflows: wfDirs, agents: agentsDir, studio: studioDir, drafts: draftsDir, runs: runsDir },
      tools: TOOLS,
      colors: COLORS,
    });
  }

  if (route === "GET /api/models") {
    // source 告诉页面这份清单从哪来：models.json 是 agent 用 ListModels 写的完整清单；
    // 退回读 ZCode 配置文件时，账号套餐里的模型可能不在里面
    const fromFile = await stat(modelsFile).then(() => true, () => false);
    return send(res, 200, { models: await getModels(), source: fromFile ? "models.json" : "provider-config" });
  }
  if (route === "PUT /api/models") {
    const b = await readBody(req);
    const list = normalizeModels(b.models);
    await writeJson(modelsFile, { updatedAt: new Date().toISOString(), models: list });
    modelsCache = { mtimeMs: -1, list: null };
    return send(res, 200, { models: list });
  }

  if (route === "GET /api/sample") return send(res, 200, { design: sampleDesign(await getModels()) });

  if (route === "POST /api/preview") {
    const b = await readBody(req);
    const result = generate(b.design);
    // 用到谷歌模型的角色（model 写成 agy:…）和外部模型阶段一样，都要 agy 可用、模型在清单里
    const team = b.design?.team || [];
    const agySlugs = new Set();
    for (const p of b.design?.phases || []) {
      const ids = p.type === "task" || p.type === "fanout" ? [p.agent] : p.type === "loop" ? [p.worker, p.critic] : [];
      for (const id of ids) {
        const r = team.find((x) => x.id === id);
        if (r && String(r.model || "").startsWith("agy:")) agySlugs.add(r.model.slice(4));
      }
    }
    // 设计里有外部模型阶段而 agy 不可用时，在预览里直接提醒
    if (result.ok && ((b.design?.phases || []).some((p) => p.type === "external") || agySlugs.size)) {
      const info = await agyInfo();
      if (!info.available) result.warnings.push({ message: `外部模型需要谷歌 Antigravity 命令行（agy）：${info.error}`, phaseId: null });
      else {
        const known = new Set(info.models.map((m) => m.slug));
        for (const p of b.design.phases) if (p.type === "external" && !known.has(p.model)) result.warnings.push({ message: `agy 的模型列表里没有「${p.model}」，运行时可能报错`, phaseId: p.id });
        for (const slug of agySlugs) if (!known.has(slug)) result.warnings.push({ message: `团队角色的谷歌模型「${slug}」不在 agy 的模型列表里，运行时可能报错`, phaseId: null });
        // 这台电脑上 agy 的自动模式不可用时，选了 auto / accept-edits 的外部角色拿不到产出
        if (!info.autoSupported) {
          for (const r of team) if (agySlugs.has(String(r.model || "").slice(4)) && (r.agyMode || "plan") !== "plan") result.warnings.push({ message: `角色「${r.name}」用了 ${r.agyMode} 模式，但${info.autoNote}`, phaseId: null });
        }
      }
    }
    return send(res, 200, result);
  }

  if (route === "GET /api/agy") return send(res, 200, await agyInfo());
  if (route === "POST /api/agy/refresh") return send(res, 200, await agyInfo(true));

  if (route === "GET /api/designs") {
    // designs 里每个条目带 hasWf（在 project / global 里都找一遍同名 .dwf.ts）：页面的下拉框靠它标注
    // “无工作流”的僵尸设计，“清理”按钮也靠它知道能删哪些。names 是旧字段，旧版页面还认它
    const files = await listDir(designsDir, (x) => x.endsWith(".json"));
    const designs = [];
    for (const f of files) {
      const file = f.slice(0, -5);
      const d = await readJson(join(designsDir, f), null);
      const name = d && typeof d.name === "string" && d.name ? d.name : file;
      const hasWf =
        (await stat(join(wfDirs.project, `${name}.dwf.ts`)).then(() => true, () => false)) ||
        (await stat(join(wfDirs.global, `${name}.dwf.ts`)).then(() => true, () => false));
      const mtime = await stat(join(designsDir, f)).then((s) => s.mtimeMs, () => 0);
      designs.push({ file, name, scope: d && d.scope === "global" ? "global" : "project", hasWf, mtime });
    }
    return send(res, 200, { names: files, designs });
  }
  if (route === "GET /api/designs/file") {
    if (!FILE_NAME.test(q.name || "")) return send(res, 400, { error: "设计名不合法" });
    const file = join(designsDir, `${q.name}.json`);
    try {
      return send(res, 200, { name: q.name, design: JSON.parse(await readFile(file, "utf8")) });
    } catch {
      return send(res, 404, { error: "设计不存在" });
    }
  }
  if (route === "PUT /api/designs/file") {
    const b = await readBody(req);
    if (!FILE_NAME.test(b.name || "")) return send(res, 400, { error: "设计名不合法" });
    await writeJson(join(designsDir, `${b.name}.json`), b.design);
    return send(res, 200, { ok: true, name: b.name });
  }
  if (route === "DELETE /api/designs/file") {
    if (!FILE_NAME.test(q.name || "")) return send(res, 400, { error: "设计名不合法" });
    await unlink(join(designsDir, `${q.name}.json`)).catch(() => {});
    return send(res, 200, { ok: true });
  }

  if (route === "GET /api/workflows") return send(res, 200, { workflows: await listWorkflows() });
  if (route === "GET /api/workflows/file") {
    if (!wfDirs[q.scope] || !FILE_NAME.test(q.name || "")) return send(res, 400, { error: "名字不合法" });
    const file = join(wfDirs[q.scope], `${q.name}.dwf.ts`);
    try {
      const source = await readFile(file, "utf8");
      const { meta, script } = parseSaved(source);
      return send(res, 200, { scope: q.scope, name: q.name, source, meta, script, ...(await fileMeta(file)) });
    } catch {
      return send(res, 404, { error: "工作流不存在" });
    }
  }
  if (route === "PUT /api/workflows/file") {
    const b = await readBody(req);
    if (!wfDirs[b.scope] || !FILE_NAME.test(b.name || "")) return send(res, 400, { error: "名字不合法" });
    if (typeof b.source !== "string" || !b.source.trim()) return send(res, 400, { error: "脚本是空的" });
    const file = join(wfDirs[b.scope], `${b.name}.dwf.ts`);
    const exists = await stat(file).then(() => true, () => false);
    if (exists && !b.overwrite) return send(res, 409, { error: `${b.name}.dwf.ts 已存在；要覆盖请勾选“覆盖”` });
    await writeText(file, b.source.replace(/\r?\n/g, "\n").endsWith("\n") ? b.source.replace(/\r?\n/g, "\n") : b.source.replace(/\r?\n/g, "\n") + "\n");
    return send(res, 200, { ok: true, path: file, overwritten: exists });
  }
  if (route === "DELETE /api/workflows/file") {
    if (!wfDirs[q.scope] || !FILE_NAME.test(q.name || "")) return send(res, 400, { error: "名字不合法" });
    await unlink(join(wfDirs[q.scope], `${q.name}.dwf.ts`)).catch(() => {});
    return send(res, 200, { ok: true });
  }

  if (route === "GET /api/agents") {
    const managed = await managedAgents();
    const agents = (await listAgents(agentsDir)).map((a) => ({ ...a, managed: managed.includes(a.id) }));
    return send(res, 200, { agents, dir: agentsDir });
  }
  if (route === "PUT /api/agents") {
    const b = await readBody(req);
    const a = b.agent || {};
    if (!AGENT_NAME.test(a.id || "")) return send(res, 400, { error: "agent 标识只能用小写字母、数字、横线和下划线" });
    if (!String(a.description || "").trim()) return send(res, 400, { error: "description 不能为空（它决定 agent 何时被派发）" });
    if (a.model && a.thoughtLevel && !/^[a-z-]+$/.test(a.thoughtLevel)) return send(res, 400, { error: "推理强度只能用小写字母和横线" });
    const file = join(agentsDir, `${a.id}.md`);
    const managed = await managedAgents();
    const current = await readFile(file, "utf8").catch(() => null);
    if (current !== null && !managed.includes(a.id) && !b.overwrite) return send(res, 409, { error: `${a.id}.md 不是本工具写的；要覆盖请勾选“覆盖”` });
    // 从团队角色同步时没带扩展字段，沿用磁盘上原有的，别把它们弄丢
    if (current !== null && a.extra === undefined) {
      const cur = parseAgent(current);
      Object.assign(a, { extra: cur.extra, extraLines: cur.extraLines, name: a.name || cur.name, injectAgentsMd: a.injectAgentsMd ?? cur.injectAgentsMd });
    }
    const backup = current !== null ? await backupAgent(a.id, current) : null;
    await writeText(file, renderAgent({ ...a, body: a.system ?? a.body, tools: (a.tools || []).filter((t) => TOOLS.includes(t)) }));
    if (!managed.includes(a.id)) await writeJson(managedFile, [...managed, a.id]);
    return send(res, 200, { ok: true, path: file, backup });
  }
  if (route === "DELETE /api/agents") {
    if (!AGENT_NAME.test(q.id || "")) return send(res, 400, { error: "标识不合法" });
    const file = join(agentsDir, `${q.id}.md`);
    const current = await readFile(file, "utf8").catch(() => null);
    if (current !== null) await backupAgent(q.id, current);
    await unlink(file).catch(() => {});
    await writeJson(managedFile, (await managedAgents()).filter((id) => id !== q.id));
    return send(res, 200, { ok: true, backup: current !== null });
  }

  if (route === "GET /api/build-status") {
    // 打包进度：读 UBT 日志算编译进度，看 UBT/编辑器进程判断是否在跑，看产物目录判断是否完成。
    const r = { running: false, phase: "idle", step: 0, total: 0, errors: 0, current: "", outputDir: "", log: "" };
    const uatLogs = "C:/UE/Engines/UnrealEngine-5.8.2-release/Engine/Programs/AutomationTool/Saved/Logs";
    const mainLog = "C:/UE/Projects/DZ_Project_Develop/packaging_run_steam.log";
    try {
      const procs = await new Promise((ok) => execFile("powershell", ["-NoProfile", "-Command",
        "(Get-CimInstance Win32_Process -Filter \"Name='dotnet.exe'\" | Where-Object { $_.CommandLine -match 'UnrealBuildTool|AutomationTool' } | Measure-Object).Count"],
        { windowsHide: true }, (e, so) => ok(e ? 0 : Number(so.trim()) || 0)));
      r.running = procs > 0;
    } catch { r.running = false; }
    // 最近的 UBT 日志（按修改时间）
    let latest = null;
    try {
      for (const n of await readdir(uatLogs)) {
        if (!/^UBA-.*\.txt$/i.test(n)) continue;
        const f = join(uatLogs, n);
        const m = (await stat(f)).mtimeMs;
        if (!latest || m > latest.m) latest = { f, m };
      }
    } catch {}
    if (latest) {
      r.log = latest.f;
      try {
        const t = await readFile(latest.f, "utf8");
        const steps = [...t.matchAll(/^\[(\d+)\/(\d+)\]/gm)];
        if (steps.length) { const s = steps.at(-1); r.step = Number(s[1]); r.total = Number(s[2]); }
        r.errors = (t.match(/\berror (?:C|LNK)\d+|fatal error C\d+/g) || []).length;
        r.current = (t.split(/\r?\n/).filter((l) => /^\[\d+\/\d+\]/.test(l)).at(-1) || "").replace(/^\[\d+\/\d+\]\s*/, "").slice(0, 80);
      } catch {}
    }
    // 阶段：看主日志
    try {
      const m = await readFile(mainLog, "utf8");
      if (/COOK COMMAND STARTED/i.test(m)) r.phase = "cook";
      else if (/BUILD COMMAND STARTED/i.test(m)) r.phase = "build";
      if (/SUCCESS!/.test(m)) { r.phase = "done"; r.running = false; }
      else if (/ERROR: Package failed/.test(m)) { r.phase = "failed"; r.running = false; }
      const mm = m.match(/Output: (.+?Packaged\\v[^\s]+)/i);
      if (mm) r.outputDir = mm[1].trim();
    } catch {}
    if (r.phase === "idle" && r.running) r.phase = "build";
    // 外部模型（agy）调用失败的提醒：从工作流运行记录里抓最新的 ⚠️ 行，让用户在设计器里就能看到「该换模型了」
    r.modelWarning = "";
    try {
      const runsDir = join(project, ".zcode", "workflow-runs");
      const runFiles = (await readdir(runsDir)).filter((n) => n.startsWith("dwfrun-") && n.endsWith(".mjs"));
      let latest = null;
      for (const n of runFiles) {
        const f = join(runsDir, n);
        const m = (await stat(f)).mtimeMs;
        if (!latest || m > latest.m) latest = { f, m };
      }
      if (latest) {
        const t = await readFile(latest.f, "utf8");
        const hits = [...t.matchAll(/⚠️ 建议到工作流设计器换一个模型试试[^"]*/g)];
        if (hits.length) r.modelWarning = hits.at(-1)[0].slice(0, 200);
      }
    } catch {}
    return send(res, 200, r);
  }

  if (route === "GET /api/queue") return send(res, 200, await readQueue(project));
  if (route === "GET /api/progress") return send(res, 200, { snapshots: await readProgressSnapshots(project) });
  if (route === "POST /api/queue") {
    const b = await readBody(req);
    if (!wfDirs[b.scope] || !FILE_NAME.test(b.name || "")) return send(res, 400, { error: "名字不合法" });
    const file = join(wfDirs[b.scope], `${b.name}.dwf.ts`);
    if (!(await stat(file).then(() => true, () => false))) return send(res, 404, { error: `先保存 ${b.name}.dwf.ts，再排队运行` });
    return send(res, 200, await appendQueueItem(project, { scope: b.scope, name: b.name, args: b.args }));
  }
  if (route === "PATCH /api/queue") {
    const b = await readBody(req);
    if (b.rush === true) {
      // 插队运行：提到队首并打上 rush 标记。网页调不到启动接口，由会话侧的轮询器发现 rush 后立即启动。
      const outcome = await mutateQueue(project, (qd) => {
        const item = (qd.items || []).find((x) => x.id === b.id);
        if (!item) return { code: 404, error: "队列项不存在" };
        if (item.status !== "pending") return { code: 400, error: "只有待运行的请求可以插队" };
        item.rush = true;
        item.rushAt = Date.now();
        item.updatedAt = Date.now();
        qd.items = [item, ...(qd.items || []).filter((x) => x.id !== item.id)];
        return { code: 200, item: structuredClone(item) };
      });
      return send(res, outcome.code, outcome.code === 200 ? outcome.item : { error: outcome.error });
    }
    const result = await patchQueueItem(project, b);
    return send(res, result.status, result.status === 200 ? result.item : { error: result.error });
  }
  if (route === "DELETE /api/queue") {
    await removeQueueItem(project, q.id);
    return send(res, 200, { ok: true });
  }

  if (route === "GET /api/runs") {
    const [entries, drafts] = await Promise.all([listDir(runsDir, (x) => x.endsWith(".mjs")), listDir(draftsDir, (x) => /\.(ts|mjs)$/.test(x))]);
    const meta = async (dir, n) => ({ name: n, ...(await fileMeta(join(dir, n))) });
    return send(res, 200, {
      reported: await readJson(runsFile, []),
      entries: await Promise.all(entries.map((n) => meta(runsDir, n))),
      drafts: await Promise.all(drafts.map((n) => meta(draftsDir, n))),
      dirs: { runs: runsDir, drafts: draftsDir },
    });
  }

  return send(res, 404, { error: `没有这个接口：${route}` });
}

// ───────────────────────── 启动 / 停止 ─────────────────────────

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function isOlderVersion(running, current) {
  if (!running) return true; // 0.1.1 之前的旧服务不报版本号
  const a = parseSemver(running);
  const b = parseSemver(current);
  if (!a || !b) return running !== current;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

async function probe(info) {
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/api/context`, { headers: { "x-studio-token": info.token }, signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    const body = await r.json().catch(() => ({}));
    return { version: typeof body?.version === "string" ? body.version : null };
  } catch {
    return null;
  }
}

const saved = await readJson(serverFile, null);

if (opts.stop) {
  if (!saved || !(await probe(saved))) {
    if (saved) await unlink(serverFile).catch(() => {});
    console.log(JSON.stringify({ stopped: false, reason: "没有在运行的服务" }));
  } else {
    try {
      process.kill(saved.pid);
    } catch {
      /* 已经退出 */
    }
    await unlink(serverFile).catch(() => {});
    console.log(JSON.stringify({ stopped: true }));
  }
  process.exit(0);
}
if (opts.status) {
  const alive = saved ? await probe(saved) : null;
  console.log(JSON.stringify({ running: Boolean(alive), ...(saved || {}), ...(alive?.version ? { version: alive.version } : {}) }, null, 2));
  process.exit(0);
}
let upgradedFrom = null;
if (saved) {
  const alive = await probe(saved);
  if (alive) {
    const runningVersion = alive.version || saved.version || null;
    if (!isOlderVersion(runningVersion, VERSION)) {
      console.log(JSON.stringify({ url: saved.url, port: saved.port, token: saved.token, version: runningVersion, reused: true }));
      process.exit(0);
    }
    // 运行中的服务版本更旧：停掉旧进程，下面按同工作区固定端口与 token 拉起新版（只升不降，不打断运行中的工作流）
    upgradedFrom = runningVersion || "legacy";
    try {
      process.kill(saved.pid);
    } catch {
      /* 已经退出 */
    }
    const until = Date.now() + 5000;
    while (Date.now() < until && (await probe(saved))) await new Promise((r) => setTimeout(r, 150));
    await unlink(serverFile).catch(() => {});
  }
}

// 每个工作区固定一个 token：服务重启后地址不变，浏览器里记住的页面还能用
async function loadToken() {
  const prev = (await readFile(tokenFile, "utf8").catch(() => "")).trim();
  if (/^[A-Za-z0-9_-]{16,64}$/.test(prev)) return prev;
  const fresh = randomBytes(18).toString("base64url");
  await writeText(tokenFile, fresh);
  return fresh;
}

// 等代理拉起的服务就绪：server.json 里记的是它的 pid，且探活得通
async function waitReady(pid, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const info = await readJson(serverFile, null);
    if (info && info.pid === pid && (await probe(info))) return info;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}
async function tailOf(file, bytes) {
  try {
    return (await readFile(file, "utf8")).slice(-bytes);
  } catch {
    return "";
  }
}

if (!opts.foreground) {
  // 从对话工具里直接启动的进程属于工具的作业对象，工具收尾时会被一并结束（这个设计器的服务
  // 因此反复“自己停了”）。所以这里只当启动代理：请 detach() 在作业对象之外起真正的服务，
  // 等它就绪、打印地址后就退出。服务一直跑到被 --stop 或用户注销。
  await mkdir(studioDir, { recursive: true });
  const child = await detach(process.execPath, [fileURLToPath(import.meta.url), "--foreground", "--project", project], outFile, HERE);
  const ready = await waitReady(child.pid, 25000);
  if (!ready) {
    console.error(JSON.stringify({ error: "设计器服务没能启动", log: await tailOf(outFile, 1500) }));
    process.exit(1);
  }
  console.log(JSON.stringify({ url: ready.url, port: ready.port, token: ready.token, pid: ready.pid, project, version: ready.version || VERSION, reused: false, detached: child.detached, ...(upgradedFrom ? { upgradedFrom } : {}) }));
  process.exit(0);
}

// 前台进程没有控制台：把 console.* 落到 server.out.log，启动失败的原因才查得到
{
  await mkdir(studioDir, { recursive: true }); // 日志在它里面；不经启动代理直接 --foreground 时目录还不存在
  const fd = openSync(outFile, "a");
  for (const level of ["log", "warn", "error"]) console[level] = (...parts) => appendFileSync(fd, `${new Date().toISOString()} [${level}] ${parts.map(String).join(" ")}\n`);
}
await mkdir(designsDir, { recursive: true });
const token = await loadToken();
let port = 0;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, { error: "只接受 127.0.0.1 访问" });
    if (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${port}`) return send(res, 403, { error: "拒绝跨站请求" });
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith("/api/")) {
      if (req.headers["x-studio-token"] !== token) return send(res, 401, { error: "token 不对，请用启动时打印的完整地址打开页面" });
      return await api(req, res, pathname, url);
    }
    diag(`${req.method} ${pathname}${req.headers["cache-control"] ? ` cache-control=${req.headers["cache-control"]}` : ""}${req.headers["sec-fetch-dest"] ? ` dest=${req.headers["sec-fetch-dest"]}` : ""}`);
    res.on("close", () => {
      if (!res.writableFinished) diag(`abandoned ${req.method} ${pathname}`);
    });
    const file = resolve(PUBLIC, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(PUBLIC)) return send(res, 403, "forbidden", "text/plain; charset=utf-8");
    try {
      return send(res, 200, await readFile(file), MIME[extname(file)] || "application/octet-stream");
    } catch {
      return send(res, 404, "not found", "text/plain; charset=utf-8");
    }
  } catch (e) {
    diag(`error ${req.method} ${req.url} ${e?.stack || e}`);
    return send(res, e && e.status ? e.status : 500, { error: String((e && e.message) || e) });
  }
});

server.on("clientError", (err, socket) => {
  diag(`clientError ${err.code || ""} ${err.message}`);
  socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
});

server.on("error", (e) => {
  // 固定端口被别的程序占了（且不是本工具的旧实例——那种情况上面已经复用掉了），退回随机端口
  if (e.code === "EADDRINUSE" && !opts.port) {
    chosenPort = 0;
    return server.listen(0, "127.0.0.1");
  }
  console.error(JSON.stringify({ error: e.message }));
  process.exit(1);
});
// 端口按工作区路径固定：同一个工作区重启后地址不变，浏览器记住的“上次打开的设计”才不会丢
function stablePort(s) {
  let h = 2166136261;
  for (const c of s.toLowerCase()) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return 21000 + (h % 20000);
}
let chosenPort = opts.port || stablePort(project);
server.listen(chosenPort, "127.0.0.1", async () => {
  port = server.address().port;
  const out = { url: `http://127.0.0.1:${port}/#token=${token}`, port, token, pid: process.pid, project, version: VERSION, reused: false };
  await writeJson(serverFile, { ...out, startedAt: new Date().toISOString() });
  console.log(JSON.stringify(out));
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await unlink(serverFile).catch(() => {});
    process.exit(0);
  });
}
