// workflow-studio 前端：原生 JS 单页，无构建、无依赖。
// 状态都在 S 里；输入框通过 data-k 路径写回 S.design，每次改动后重新生成脚本预览并自动保存设计。

const HASH = new URLSearchParams(location.hash.slice(1));
const TOKEN = HASH.get("token") || "";
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const TYPE_LABEL = { task: "单任务", fanout: "并行扇出", loop: "循环打磨", gate: "命令闸门", external: "外部模型（agy）" };
const TYPE_BADGE = { task: "①", fanout: "⫴", loop: "⇄", gate: "⚙", external: "◈" };
const AGY_MODES = ["plan", "auto", "accept-edits"];
const AGY_MODE_LABEL = { plan: "只读", auto: "自动", "accept-edits": "接受编辑" };
const AGY_MODE_HINT = {
  plan: "只读：它能读工作区文件，但不能改文件、不能执行命令。最安全，适合分析、设计、评审、出方案。",
  auto: "自动：它能改工作区文件、执行命令，安全操作自动放行。注意这不受 ZCode 的确认机制约束，确认窗口里只会显示一条 agy 命令。",
  "accept-edits": "接受编辑：改文件自动放行，其余操作按 agy 自己的规则处理。",
};
const AGY_FAMILY = { gemini: "Gemini", claude: "Claude", orchestrator: "Orchestrator" };
const FIELD_TYPE_LABEL = { text: "文本", number: "数字", boolean: "是/否", "string-list": "字符串列表", "object-list": "对象列表" };
const FIELD_TYPES = Object.keys(FIELD_TYPE_LABEL);
const SOURCE_LABEL = { field: "上游的列表字段", glob: "文件匹配（glob）", gitChanged: "git 改动的文件" };
const ARG_TYPE_LABEL = { string: "字符串", number: "数字", boolean: "是/否", json: "JSON" };
const STATUS_LABEL = { pending: "待执行", running: "运行中", done: "已完成", failed: "失败", cancelled: "已取消" };
const TABS = [
  ["team", "团队"],
  ["flow", "流程"],
  ["output", "输出"],
  ["run", "运行"],
];
const HANDOFF = "执行工作流队列";
const DESIGN_KEYS = new Set(["name", "title", "description", "whenToUse", "scope", "args", "team", "phases"]);

const S = {
  tab: (["team", "flow", "output", "run"].includes(HASH.get("tab")) ? HASH.get("tab") : localStorage.getItem("ws.tab")) || "flow",
  ctx: null,
  models: [],
  modelsSource: null, // models.json（完整）还是 provider-config（可能不全）
  agents: [],
  tools: [],
  colors: [],
  design: null,
  designNames: [],
  designs: [], // 设计清单（含 hasWf：对应的工作流文件还在不在），下拉框标注“僵尸”和清理按钮都靠它
  build: null,
  preview: null,
  workflows: [],
  queue: null,
  progress: [],
  runs: null,
  viewing: null,
  dirty: false,
  withMeta: true,
  agy: { available: null, path: null, models: [], error: null },
  folded: new Set(), // 窄屏下折叠起来的阶段（按设计名记在 localStorage）
  statusOpen: null, // 窄屏底部状态条的问题清单是否展开；null = 有错误时自动展开
};

// 折叠起来的阶段：按设计名各记各的，换设计、刷新页面都还在
function loadFolded(name) {
  try {
    return new Set(JSON.parse(localStorage.getItem(`ws.folded.${name}`) || "[]"));
  } catch {
    return new Set();
  }
}
const saveFolded = () => localStorage.setItem(`ws.folded.${S.design.name}`, JSON.stringify([...S.folded]));

// ───────────────────────── 基础工具 ─────────────────────────

async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: { "x-studio-token": TOKEN, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${method} ${path} → ${r.status}`);
  return j;
}

const getPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);
function setPath(obj, path, value) {
  const ks = path.split(".");
  const last = ks.pop();
  const o = ks.reduce((o, k) => (o[k] ||= {}), obj);
  o[last] = value;
}
function uniqueId(prefix, arr) {
  const ids = new Set(arr.map((x) => x.id || x.name));
  let n = arr.length + 1;
  while (ids.has(prefix + n)) n++;
  return prefix + n;
}
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—");
// 阶段里某个角色的显示名；选了谷歌模型的角色带上模型名和调用模式
function roleName(p, key = "agent") {
  const r = S.design.team.find((x) => x.id === p[key]);
  if (!r) return "未指定";
  return isAgyModel(r.model) ? `${r.name} · ${agyLabel(agySlugOf(r.model))} · ${AGY_MODE_LABEL[r.agyMode || "plan"]}` : r.name;
}
// 外部模型的短名：去掉“Gemini 4 Hydrogen (High)”里的括号部分
const agyLabel = (slug) => {
  const m = S.agy.models.find((x) => x.slug === slug);
  return m ? m.label.replace(/\s*\([^)]*\)\s*$/, "") : slug || "未选择模型";
};
// 阶段用的角色是谷歌模型时，在角色下拉下面说明一句
const agyNote = (roleId) => {
  const r = S.design.team.find((x) => x.id === roleId);
  return r && isAgyModel(r.model) ? `<div class="hint">该角色经 agy 调用（${agyLabel(agySlugOf(r.model))} · ${AGY_MODE_LABEL[r.agyMode || "plan"]}）：产出是一段文本或约定字段。要改模型或调用方式，到「团队」页。</div>` : "";
};

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = `t ${kind}`;
  el.textContent = msg;
  $("#toast").appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

// 阶段产出的形态：string | typed | strlist | objlist | gate（与生成器一致）
function kindOf(p) {
  if (p.type === "gate") return "gate";
  const typed = (p.output?.fields || []).length > 0;
  if (p.type === "fanout") return typed ? "objlist" : "strlist";
  return typed ? "typed" : "string";
}

// attr：绑定到哪个命名空间——团队角色用 data-k（写回 S.design），Agent 库用 data-a（写回 S.agents）
// agy：要不要列出谷歌 Antigravity 的模型。只有团队角色列——Agent 定义库里的 agent 由 ZCode 派发，
// 而 ZCode 没有谷歌模型源，所以那里不列
function modelSelect(path, current, attr = "data-k", { agy = false } = {}) {
  const groups = new Map();
  for (const m of S.models) {
    if (!groups.has(m.providerName)) groups.set(m.providerName, []);
    groups.get(m.providerName).push(m);
  }
  const external = agy ? agyOptions(current) : "";
  const unknown = current && !isAgyModel(current) && !S.models.some((m) => m.id === current)
    ? `<option value="${esc(current)}" selected>${esc(current)}（不在当前模型列表里）</option>`
    : "";
  if (!S.models.length && !external && !unknown) return `<select ${attr}="${path}"><option value="">（没有模型列表，可手填）</option></select>`;
  return (
    `<select ${attr}="${path}"><option value=""${current ? "" : " selected"}>跟随会话默认</option>` +
    unknown +
    [...groups].map(([name, list]) => `<optgroup label="${esc(name)}">${list.map((m) => `<option value="${esc(m.id)}"${m.id === current ? " selected" : ""}>${esc(m.label)}${m.current ? " · 当前会话" : ""}</option>`).join("")}</optgroup>`).join("") +
    external +
    "</select>"
  );
}

const isAgyModel = (model) => String(model || "").startsWith("agy:");
const agySlugOf = (model) => String(model || "").replace(/^agy:/, "");

// 谷歌模型那几个选项组（Gemini / Claude / Orchestrator）。还没检测到 agy 时留一行说明，让人知道有这个选项
function agyOptions(current) {
  const agy = S.agy;
  // 页面文件是共享的，但别的项目里可能还跑着旧版服务（它的生成器不认识谷歌模型角色）：先不给选，免得生成出无效的脚本
  if (S.modelsSource === undefined) return `<option value="" disabled>谷歌模型：设计器服务还是旧版本，重启后才能给角色选（对 ZCode 说“打开工作流设计器”）</option>${isAgyModel(current) ? `<option value="${esc(current)}" selected>${esc(agySlugOf(current))}</option>` : ""}`;
  if (agy.models.length) {
    const groups = new Map();
    for (const m of agy.models) {
      if (!groups.has(m.family)) groups.set(m.family, []);
      groups.get(m.family).push(m);
    }
    const stale = isAgyModel(current) && !agy.models.some((m) => `agy:${m.slug}` === current);
    return (
      [...groups].map(([f, list]) => `<optgroup label="${esc(AGY_FAMILY[f] || f)} · 谷歌 Antigravity（agy）">${list.map((m) => `<option value="agy:${esc(m.slug)}"${`agy:${m.slug}` === current ? " selected" : ""}>${esc(m.label)}</option>`).join("")}</optgroup>`).join("") +
      (stale ? `<option value="${esc(current)}" selected>${esc(agySlugOf(current))}（不在 agy 当前的模型列表里）</option>` : "")
    );
  }
  const note = agy.available === null ? "谷歌模型：正在检测 agy…" : "谷歌模型：检测不到 agy，暂不能选";
  return `<option value="" disabled>${note}</option>` + (isAgyModel(current) ? `<option value="${esc(current)}" selected>${esc(agySlugOf(current))}（agy 暂时不可用）</option>` : "");
}
function levelSelect(path, current, modelId, attr = "data-k") {
  const m = S.models.find((x) => x.id === modelId);
  const levels = m ? m.levels : ["low", "high", "max"];
  const stale = current && !levels.includes(current) ? `<option value="${esc(current)}" selected>${esc(current)}（当前模型不支持）</option>` : "";
  return `<select ${attr}="${path}"><option value="">默认${m ? `（${esc(m.defaultLevel)}）` : ""}</option>${stale}${levels.map((l) => `<option value="${esc(l)}"${l === current ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
}

// ───────────────────────── 启动 ─────────────────────────

// /api/designs 的响应 → 设计清单。旧版服务只回 names（没有 hasWf）：照常列出，只是没有“僵尸”标注和清理
const designList = (r) => (Array.isArray(r.designs) ? r.designs : (r.names || []).map((n) => ({ file: n.replace(/\.json$/, ""), hasWf: undefined })));

async function init() {
  if (!TOKEN) {
    document.body.innerHTML = '<div class="fatal">地址里缺少 token。请用启动服务时打印的完整地址打开本页。</div>';
    return;
  }
  try {
    const [ctx, models, agents, designs] = await Promise.all([api("GET", "/api/context"), api("GET", "/api/models"), api("GET", "/api/agents"), api("GET", "/api/designs")]);
    S.designs = designList(designs);
    Object.assign(S, { ctx, models: models.models, modelsSource: models.source, tools: ctx.tools, colors: ctx.colors, designNames: S.designs.map((x) => x.file) });
    setAgents(agents.agents);
  } catch (e) {
    document.body.innerHTML = `<div class="fatal">连不上服务：${esc(e.message)}</div>`;
    return;
  }
  $("#project").textContent = S.ctx.project;
  $(".brand").title = S.ctx.project; // 窄屏下不显示路径，留给悬停
  bind();
  const last = HASH.get("design") || localStorage.getItem("ws.design");
  if (S.designNames.length) await openDesign(S.designNames.includes(last) ? last : S.designNames[0]);
  else await newDesign();
  refreshRunData(); // 一打开就停在「运行」页时，别让列表等 5 秒的定时刷新
  loadAgy(); // agy 探测要几秒，不挡首屏
  setInterval(() => {
    if (S.tab === "run" && document.visibilityState === "visible") refreshRunData();
  }, 5000);
}

async function openDesign(name) {
  const { design } = await api("GET", `/api/designs/file?name=${encodeURIComponent(name)}`);
  S.design = design;
  S.dirty = false;
  S.folded = loadFolded(name);
  S.statusOpen = null;
  localStorage.setItem("ws.design", name);
  renderAll();
}

async function newDesign() {
  const { design } = await api("GET", "/api/sample");
  const taken = new Set([...S.designNames, ...S.workflows.map((w) => w.name)]);
  let name = design.name;
  for (let n = 2; taken.has(name); n++) name = `${design.name}-${n}`;
  S.design = { ...design, name };
  S.dirty = true;
  S.folded = new Set();
  S.statusOpen = null;
  renderAll();
  await saveDesign();
}

async function saveDesign() {
  const name = S.design.name;
  await api("PUT", "/api/designs/file", { name, design: S.design });
  S.dirty = false;
  localStorage.setItem("ws.design", name);
  await refreshDesigns(); // 清单连同“无工作流”标注一起刷新
}

// 重新拉一遍设计清单（每个设计带 hasWf），刷新顶栏下拉框
async function refreshDesigns() {
  S.designs = designList(await api("GET", "/api/designs"));
  S.designNames = S.designs.map((x) => x.file);
  renderDesignBar();
}

// 删掉一批设计文件；当前打开的设计在其中就切到剩下的第一个（一个不剩就新建示例设计）
async function deleteDesigns(files) {
  for (const n of files) await api("DELETE", `/api/designs/file?name=${encodeURIComponent(n)}`);
  if (files.includes(S.design.name)) {
    const rest = S.designNames.filter((n) => !files.includes(n));
    if (rest.length) await openDesign(rest[0]);
    else await newDesign();
  }
  await refreshDesigns();
}

// ───────────────────────── 渲染 ─────────────────────────

function renderAll() {
  // 页签画两份：宽屏在顶栏里（#tabs），竖屏在底部导航栏里（#tabsDock），显示哪一份由样式按宽度决定
  const tabs = TABS.map(([t, l]) => `<button data-act="tab" data-tab="${t}" class="${S.tab === t ? "active" : ""}"${S.tab === t ? ' aria-current="page"' : ""}>${l}</button>`).join("");
  for (const nav of document.querySelectorAll("nav.tabs")) nav.innerHTML = tabs;
  renderDesignBar();
  renderMain();
  renderStatus();
  schedulePreview();
}

function renderDesignBar() {
  // 下拉里把“无工作流”的设计标出来（僵尸：工作流已删除，或从没保存过工作流），
  // 旁边的 🧹 可以把它们批量清掉。设计的操作同样是两份：宽屏并排成按钮，窄屏收进“⋯”菜单
  const info = new Map(S.designs.map((x) => [x.file, x]));
  const option = (n) => {
    const x = info.get(n);
    const text = x && x.hasWf === false ? `${n} · 无工作流` : n;
    const title = !x || x.hasWf === undefined ? "打开已保存的设计" : x.hasWf ? `${n}：对应的工作流文件还在` : `${n}：没有对应的 .dwf.ts（工作流已删除，或从未保存过工作流）。可用旁边的 🧹 批量清理这类设计`;
    return `<option value="${esc(n)}" title="${esc(title)}"${n === S.design.name ? " selected" : ""}>${esc(text)}</option>`;
  };
  const names = [...new Set([...S.designNames, S.design.name])].sort();
  $("#designBar").innerHTML =
    `<select id="designPick" title="打开已保存的设计">${names.map(option).join("")}</select>` +
    `<span class="pill ${S.dirty ? "warn" : ""}">${S.dirty ? "未保存" : "已自动保存"}</span>` +
    '<span class="design-acts"><button class="btn icon" data-act="design-clean" title="清理“无工作流”的设计：工作流已删除或从未保存，只留下设计文件的那些">🧹</button><button class="btn" data-act="design-new">新建</button><button class="btn" data-act="design-save">保存</button><button class="btn danger" data-act="design-del">删除</button></span>' +
    '<details class="design-menu"><summary class="btn icon" title="设计：新建 / 保存 / 删除 / 清理僵尸" aria-label="设计操作">⋯</summary><div class="menu">' +
    '<button data-act="design-new">新建设计</button><button data-act="design-save">保存设计</button><button data-act="design-clean">清理无工作流的设计…</button><button class="danger" data-act="design-del">删除设计</button></div></details>';
}

function renderMain() {
  const d = S.design;
  $("#main").innerHTML = S.tab === "team" ? teamTab(d) : S.tab === "flow" ? flowTab(d) : S.tab === "output" ? outputTab(d) : runTab();
}

function renderStatus() {
  const d = S.design;
  const pv = S.preview;
  const issues = [
    ...(pv?.errors || []).map((x) => ({ ...x, cls: "e", tag: "错误" })),
    ...(pv?.saveBlockers || []).map((x) => ({ ...x, cls: "b", tag: "保存前" })),
    ...(pv?.warnings || []).map((x) => ({ ...x, cls: "w", tag: "提示" })),
  ];
  const state = !pv
    ? '<span class="pill">生成中…</span>'
    : pv.errors.length
      ? `<span class="pill err">${pv.errors.length} 个错误</span>`
      : pv.saveBlockers.length
        ? `<span class="pill warn">脚本可生成，保存前还需补 ${pv.saveBlockers.length} 项</span>`
        : '<span class="pill ok">脚本可生成 · 可保存</span>';
  // 竖屏的底部状态条只占一行，问题清单收在一个开关后面：有错误时自动展开，用户点过就按用户的选择来
  const open = S.statusOpen ?? ((pv?.errors || []).length > 0);
  const count = (cls) => issues.filter((x) => x.cls === cls).length;
  const toggle = !issues.length
    ? ""
    : `<button class="pill ${count("e") ? "err" : count("b") ? "warn" : ""} issues-toggle" data-act="status-toggle" aria-expanded="${open}">${count("e") || count("b") ? "详情" : `${count("w")} 条提示`} ${open ? "▲" : "▼"}</button>`;
  $("#status").className = open ? "open" : "";
  $("#status").innerHTML =
    `<div class="inner"><div class="head">${state}<span class="muted">${d.phases.length} 个阶段 · ${d.team.length} 个角色</span>${toggle}</div>` +
    `<ol class="issues">${issues.map((x) => `<li class="${x.cls}"${x.phaseId ? ` data-phase="${esc(x.phaseId)}"` : ""}>[${x.tag}] ${esc(x.message)}</li>`).join("")}</ol></div>`;
}

function scriptText() {
  const pv = S.preview;
  if (!pv) return "（生成中…）";
  return S.withMeta && pv.saved ? pv.saved : pv.script || "（有错误，生成不了脚本）";
}
function codeHtml(text) {
  let inMeta = false;
  return text
    .split("\n")
    .map((l) => {
      let cls = "";
      if (l.trim() === "/* zcode-workflow") inMeta = true;
      if (inMeta) cls = "meta";
      else if (/^\s*(\/\/|\/\*\*|\s\*)/.test(l)) cls = "cmt";
      const out = cls ? `<span class="${cls}">${esc(l)}</span>` : esc(l);
      if (inMeta && l.trim() === "*/") inMeta = false;
      return out;
    })
    .join("\n");
}
function renderScriptPre() {
  const pre = $("#scriptPre");
  if (pre) pre.innerHTML = codeHtml(scriptText());
}

// ── 团队页 ──

// ── 团队页：上半是本工作流的团队角色，下半是全局的 Agent 定义库 ──

function teamTab(d) {
  return (
    '<div class="card"><header><h3>本工作流的团队角色</h3><span class="pill accent wide-only">每个角色固定一个模型</span><span class="spacer"></span><button class="btn" data-act="role-add">＋ 添加角色</button></header>' +
    '<div class="hint" style="margin-bottom:8px">只作用于这个工作流：用到的角色会写进脚本的 MODELS / PERSONA 表；选了谷歌模型（Gemini / Claude）的角色写进 AGY_ROLES 表，由工作流经 agy 调用。想让它在日常 Agent 派发里也能用，点“同步到 agents 目录”。</div>' +
    (S.modelsSource === "provider-config" ? '<div class="notice">模型列表读自 ZCode 的配置文件，可能不含账号套餐里的模型。回到 ZCode 对话说「刷新模型列表」，让 agent 用完整清单写入 models.json。</div>' : "") +
    (S.agy.warning ? `<div class="notice">agy 的模型列表是上次成功取到的：${esc(S.agy.warning)}</div>` : "") +
    d.team.map((r, i) => roleCard(r, i)).join("") +
    "</div>" +
    `<div class="card" id="agentLib"><header><h3>Agent 定义</h3><span class="hint mono">${esc(S.ctx.dirs.agents)}</span><span class="spacer"></span><button class="btn" data-act="agent-new">＋ 新建 Agent</button></header>
      <div class="hint" style="margin-bottom:8px">所有会话都能用 Agent 工具按名字派发它们。直接改模型、推理强度、工具和提示词，保存即写回文件；覆盖前会把旧版本备份到 workflow-studio/agent-backups/。</div>
      ${S.agents.length ? S.agents.map((a, i) => agentCard(a, i)).join("") : '<div class="hint">~/.zcode/agents/ 里还没有定义。</div>'}</div>`
  );
}

const toolsChecks = (bind, tools) => S.tools.map((t) => `<label class="small" style="margin-right:10px;white-space:nowrap"><input type="checkbox" ${bind} data-kind="tool" data-tool="${t}"${tools.includes(t) ? " checked" : ""}> ${t}</label>`).join("");
const colorSelect = (bind, current) => `<select ${bind}><option value="">默认</option>${S.colors.map((c) => `<option${c === current ? " selected" : ""}>${c}</option>`).join("")}</select>`;

function roleCard(r, i) {
  const k = `team.${i}`;
  const external = isAgyModel(r.model); // 选了谷歌模型：经 agy 调用，不是 ZCode 子 agent
  const uses = S.design.phases.filter((p) => [p.agent, p.worker, p.critic].includes(r.id)).length;
  const synced = S.agents.find((a) => a.id === r.id);
  const syncPill = external
    ? '<span class="pill accent">外部模型 · 经 agy 调用</span>'
    : synced
      ? synced.managed
        ? `<span class="pill ok">已关联 agents/${esc(r.id)}.md</span>`
        : `<span class="pill warn">agents/${esc(r.id)}.md 已存在（非本工具写入）</span>`
      : '<span class="pill">未同步</span>';
  const tools = r.tools || [];
  const mode = r.agyMode || "plan";
  const callRows =
    `<div class="row"><span class="pair grow"><label>调用方式</label><select data-k="${k}.agyMode" data-after="rerender">${AGY_MODES.map((m) => `<option value="${m}"${mode === m ? " selected" : ""}>${AGY_MODE_LABEL[m]}（${m}）${m !== "plan" && S.agy.autoSupported === false ? " · 这台电脑用不了" : ""}</option>`).join("")}</select></span><span class="pair"><label>超时</label><input type="number" min="1" max="120" data-k="${k}.agyTimeoutMin" data-kind="number" value="${Number(r.agyTimeoutMin) || 20}" style="width:76px"> 分钟</span><span class="pair grow"><label>失败时</label><select data-k="${k}.agyOnFail"><option value="stop"${r.agyOnFail === "continue" ? "" : " selected"}>终止流程并出报告</option><option value="continue"${r.agyOnFail === "continue" ? " selected" : ""}>继续往下走（产出置为占位值）</option></select></span></div>
      ${mode !== "plan" && S.agy.autoSupported === false ? `<div class="notice">⚠️ ${esc(S.agy.autoNote)}。运行时它会“成功”但给不出回复，这个角色会按调用失败处理。</div>` : ""}
      <div class="hint">${AGY_MODE_HINT[mode]}${S.agy.path ? ` <label><input type="checkbox" data-after="bin-toggle"${r.agyBin ? " checked" : ""}> 运行时找不到 agy 的话，勾上它把完整路径写进脚本</label>` : ""}</div>`;
  const agentRows = `<div class="hint">Agent 定义（可选）</div>
      <div class="row"><label>派发说明</label><textarea data-k="${k}.description" rows="2" placeholder="什么时候该派这个 agent（Agent 工具按它路由）">${esc(r.description || "")}</textarea></div>
      <div class="row"><label>可用工具</label><div style="flex:1">${toolsChecks(`data-k="${k}.tools"`, tools)}</div></div>
      <div class="row"><span class="spacer"></span>${syncPill}<button class="btn" data-act="agent-sync" data-id="${esc(r.id)}">同步到 agents 目录</button></div>`;
  return `<section class="card" id="role-${i}">
    <header><input class="mono" data-k="${k}.id" data-after="role-id" data-old="${esc(r.id)}" value="${esc(r.id)}" placeholder="标识" style="width:150px" title="标识：字母、数字、下划线">
      <input data-k="${k}.name" value="${esc(r.name)}" placeholder="显示名" style="width:150px">
      <span class="acts"><span class="pill">${uses ? `用于 ${uses} 个阶段` : "未被使用"}</span>
      <button class="btn icon danger" data-act="role-del" data-i="${i}" title="删除角色" ${uses ? "disabled" : ""}>×</button></span></header>
    <div class="grid"><div>
      <div class="row"><label>模型</label>${modelSelect(`${k}.model`, r.model, "data-k", { agy: true })}${external && S.agy.available === false ? '<button class="btn small" data-act="agy-refresh">重新检测 agy</button>' : ""}</div>
      ${external ? callRows : `<div class="row"><label>推理强度</label>${levelSelect(`${k}.level`, r.level, r.model)}</div>`}
      <div class="row"><label>显示颜色</label>${colorSelect(`data-k="${k}.color"`, r.color)}</div>
      <div class="row"><label>系统提示</label><textarea data-k="${k}.system" rows="5" placeholder="这个角色的职责、判断标准和禁区…">${esc(r.system)}</textarea></div>
    </div><div>
      ${external
        ? `<div class="notice">这个角色经谷歌 Antigravity 命令行（agy）调用，不是 ZCode 的子 agent：产出是一段文本或约定字段（JSON），每次调用约 10 秒启动开销。它用不到 ZCode 的工具和派发说明，也不能同步到 agents 目录。</div>`
        : agentRows}
    </div></div></section>`;
}

// Agent 定义库：直接编辑 ~/.zcode/agents/<id>.md
const agentFields = (a) => ({ id: a.id, description: a.description || "", model: a.model || "", thoughtLevel: a.thoughtLevel || "", color: a.color || "", tools: a.tools || [], body: a.body || "" });
function setAgents(list) {
  S.agents = list.map((a) => ({ ...a, _orig: JSON.stringify(agentFields(a)) }));
}
const agentDirty = (a) => a._new || JSON.stringify(agentFields(a)) !== a._orig;
const agentStatePill = (a) => `<span class="pill state ${agentDirty(a) ? "warn" : "ok"}">${a._new ? "尚未保存" : agentDirty(a) ? "有改动未保存" : a.managed ? "已保存" : "已保存 · 手写文件"}</span>`;

function agentCard(a, i) {
  const k = `agents.${i}`;
  const linked = S.design.team.some((r) => r.id === a.id);
  const rows = Math.max(5, Math.min(16, String(a.body || "").split("\n").length + 1));
  return `<section class="card" id="agent-${i}">
    <header><input class="mono" data-a="${k}.id" value="${esc(a.id)}" placeholder="标识（即文件名）" style="width:190px"${a._new ? "" : ' readonly title="标识即文件名，不可改"'}>
      <span class="pill state ${agentDirty(a) ? "warn" : "ok"}">${a._new ? "尚未保存" : agentDirty(a) ? "有改动未保存" : a.managed ? "已保存" : "已保存 · 手写文件"}</span>${linked ? '<span class="pill accent">已导入为团队角色</span>' : ""}<span class="spacer"></span>
      <button class="btn" data-act="role-import" data-id="${esc(a.id)}"${a._new || linked ? " disabled" : ""}>导入为团队角色</button>
      <button class="btn icon danger" data-act="agent-del" data-i="${i}" title="${a._new ? "放弃这个新 agent" : `删除 agents/${esc(a.id)}.md（先备份）`}">×</button></header>
    <div class="grid"><div>
      <div class="row"><label>模型</label>${modelSelect(`${k}.model`, a.model, "data-a")}</div>
      <div class="row"><label>推理强度</label>${levelSelect(`${k}.thoughtLevel`, a.thoughtLevel, a.model, "data-a")}</div>
      <div class="row"><label>显示颜色</label>${colorSelect(`data-a="${k}.color"`, a.color)}</div>
      <div class="row"><label>派发说明</label><textarea data-a="${k}.description" rows="3" placeholder="什么时候该派这个 agent（Agent 工具按它路由）">${esc(a.description || "")}</textarea></div>
    </div><div>
      <div class="row"><label>系统提示</label><textarea data-a="${k}.body" rows="${rows}" placeholder="这个 agent 的职责、判断标准和禁区…">${esc(a.body)}</textarea></div>
      <div class="row"><label>可用工具</label><div style="flex:1">${toolsChecks(`data-a="${k}.tools"`, a.tools || [])}</div></div>
      <div class="row"><span class="spacer"></span><button class="btn primary" data-act="agent-save" data-i="${i}"${agentDirty(a) ? "" : " disabled"}>保存到 agents 目录</button></div>
    </div></div></section>`;
}

async function saveAgent(i) {
  const a = S.agents[i];
  if (!a) return;
  const id = String(a.id || "").trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) return toast("标识只能用小写字母、数字、横线和下划线，且以字母或数字开头", "err");
  if (!String(a.description || "").trim()) return toast("派发说明不能为空：它决定 agent 何时被派发", "err");
  if (a._new && S.agents.some((x, j) => j !== i && x.id === id)) return toast(`已有同名 agent「${id}」`, "err");
  const payload = { id, name: a.name || id, description: a.description, model: a.model || "", thoughtLevel: a.thoughtLevel || "", color: a.color || "", tools: a.tools || [], body: a.body || "", extra: a.extra || {}, extraLines: a.extraLines || [] };
  try {
    const put = (overwrite) => api("PUT", "/api/agents", { agent: payload, overwrite });
    let r;
    try {
      r = await put(!a._new); // 已有的是明确在改它，直接覆盖；新建的先试探，撞上已有文件再问
    } catch (e) {
      if (!/不是本工具写的/.test(e.message)) throw e;
      if (!confirm(`agents/${id}.md 已存在且不是本工具写的。确定覆盖吗？旧版本会先备份。`)) return;
      r = await put(true);
    }
    setAgents((await api("GET", "/api/agents")).agents);
    if (S.tab === "team") renderMain();
    toast(`已保存 agents/${id}.md${r.backup ? "，旧版本已备份" : ""}`);
  } catch (e) {
    toast(e.message, "err");
  }
}

// ── 流程页 ──

function flowStrip() {
  const node = (p, i) => {
    const b =
      p.type === "fanout"
        ? `${roleName(p)} · 每项一个实例`
        : p.type === "loop"
          ? `${roleName(p, "worker")} ⇄ ${roleName(p, "critic")} · 最多 ${Number(p.rounds) || 3} 轮`
          : p.type === "gate"
            ? `${p.command || "命令"} ${(p.commandArgs || []).join(" ")}`
            : p.type === "external"
              ? `${agyLabel(p.model)} · ${AGY_MODE_LABEL[p.mode] || p.mode || "只读"}`
              : roleName(p);
    return `<div class="node" data-type="${p.type}" data-act="jump" data-i="${i}"><span class="t">${TYPE_BADGE[p.type]} ${esc(p.title || "未命名")}</span><span class="b">${esc(b)}</span></div>`;
  };
  // 第 2 个节点起，箭头和它后面的节点绑成一组（.step）：流程条换行或改成纵向时，箭头跟着自己的节点走
  const steps = S.design.phases.map((p, i) => (i ? `<span class="step"><span class="arrow">→</span>${node(p, i)}</span>` : node(p, i)));
  return `<div class="flow">${steps.join("")}</div>`;
}

function refsFor(i, kind) {
  const d = S.design;
  const out = (d.args || []).map((a) => `args.${a.name}`);
  if (kind === "item") out.push("item", "index");
  if (kind === "worker" && d.phases[i].type === "loop") out.push("feedback", "round");
  if (kind === "critic") out.push("draft", "round");
  if (kind !== "args") {
    for (const q of d.phases.slice(0, i)) {
      const k = kindOf(q);
      if (k === "typed") {
        out.push(q.id, ...q.output.fields.map((f) => `${q.id}.${f.name}`));
      } else if (k === "gate") out.push(`${q.id}.exitCode`, `${q.id}.stdout`, `${q.id}.stderr`);
      else out.push(q.id);
    }
  }
  return out;
}

function taskArea(p, i, key, kind, label) {
  const g = `${i}-${kind}`;
  return `<div class="row"><label>${label}</label><textarea data-k="phases.${i}.${key}" rows="4" data-refgroup="${g}" placeholder="要它做什么。点下面的占位符可以插到光标处">${esc(p[key] || "")}</textarea></div>
    <div class="refs">${refsFor(i, kind).map((r) => `<span class="chip" data-act="ref" data-group="${g}" data-ref="${esc(r)}">{{${esc(r)}}}</span>`).join("")}</div>`;
}

function fieldsEditor(p, i) {
  const base = `phases.${i}.output.fields`;
  const fields = (p.output?.fields) || [];
  const row = (f, path) => `<div class="field-row">
      <input class="mono" data-k="${path}.name" value="${esc(f.name)}" placeholder="字段名">
      <select data-k="${path}.type" data-after="field-type" data-field="${path}">${FIELD_TYPES.map((t) => `<option value="${t}"${f.type === t ? " selected" : ""}>${FIELD_TYPE_LABEL[t]}</option>`).join("")}</select>
      <input data-k="${path}.description" value="${esc(f.description || "")}" placeholder="含义（会作为说明写给模型）">
      <button class="btn icon danger" data-act="field-del" data-path="${path}" title="删除">×</button>
      ${
        f.type === "object-list"
          ? `<div class="subfields"><div class="hint">子字段</div>${(f.fields || []).map((sf, j) => row(sf, `${path}.fields.${j}`)).join("")}<button class="btn small" data-act="field-add" data-path="${path}.fields">＋ 子字段</button></div>`
          : ""
      }</div>`;
  return `<div class="row"><label>产出字段</label><span class="hint">不填字段时，产出是一段自由文本</span></div>
    ${fields.map((f, j) => row(f, `${base}.${j}`)).join("")}
    <button class="btn small" data-act="field-add" data-path="${base}">＋ 字段</button>`;
}

function blankPhase(type, base = {}) {
  const t = S.design.team;
  const head = { id: base.id, type, title: base.title || "" };
  if (type === "task") return { ...head, agent: t[0]?.id || "", task: "", output: { fields: [] } };
  if (type === "fanout") {
    const i = S.design.phases.indexOf(base.ref);
    const earlier = i >= 0 ? S.design.phases.slice(0, i) : [];
    let source = { kind: "glob", pattern: "src/**/*" };
    for (const q of earlier) {
      const f = (q.output?.fields || []).find((x) => x.type.includes("list"));
      if (f) {
        source = { kind: "field", phase: q.id, field: f.name };
        break;
      }
      if (kindOf(q) === "strlist") {
        source = { kind: "field", phase: q.id, field: "" };
        break;
      }
    }
    return { ...head, agent: t[0]?.id || "", task: "", source, output: { fields: [] } };
  }
  if (type === "loop") return { ...head, worker: t[0]?.id || "", critic: t[1]?.id || t[0]?.id || "", rounds: 3, workerTask: "", criticTask: "", criticTitle: "", output: { fields: [] } };
  if (type === "external") {
    const prefer = S.agy.models.find((m) => m.slug === "gemini-4-hydrogen-high") || S.agy.models.find((m) => m.family === "gemini") || S.agy.models[0];
    return { ...head, model: prefer?.slug || "", mode: "plan", timeoutMin: 20, bin: "", task: "", output: { fields: [] } };
  }
  return { ...head, command: "", commandArgs: [], timeoutMs: 300000, onFail: "stop", outputMode: "tail", tailBytes: 65536 };
}

function phaseCard(p, i) {
  const k = `phases.${i}`;
  const d = S.design;
  const typeSel = `<select class="ptype" data-k="${k}.type" data-after="phase-type">${Object.entries(TYPE_LABEL).map(([t, l]) => `<option value="${t}"${p.type === t ? " selected" : ""}>${l}</option>`).join("")}</select>`;
  const roleSel = (key) => `<select data-k="${k}.${key}"><option value="">— 选择角色 —</option>${d.team.map((r) => `<option value="${esc(r.id)}"${r.id === p[key] ? " selected" : ""}>${esc(r.name)}（${esc(r.id)}）${isAgyModel(r.model) ? ` · ${agyLabel(agySlugOf(r.model))} · ${AGY_MODE_LABEL[r.agyMode || "plan"]}` : ""}</option>`).join("")}</select>`;
  const earlier = d.phases.slice(0, i);
  let body = "";

  if (p.type === "task") {
    body = `<div class="row"><label>角色</label>${roleSel("agent")}</div>${agyNote(p.agent)}${taskArea(p, i, "task", "worker", "任务")}${fieldsEditor(p, i)}`;
  } else if (p.type === "fanout") {
    const s = p.source || { kind: "field" };
    let src = "";
    if (s.kind === "field") {
      const lists = [];
      for (const q of earlier) {
        const kk = kindOf(q);
        if (kk === "strlist") lists.push([q.id, "", `${q.title}（整个列表）`]);
        if (kk === "typed") for (const f of q.output.fields) if (f.type.includes("list")) lists.push([q.id, f.name, `${q.title} › ${f.name}`]);
      }
      const phase = s.phase || earlier[0]?.id;
      src =
        `<select data-k="${k}.source.phase" data-after="source-phase">${earlier.length ? earlier.map((q) => `<option value="${esc(q.id)}"${q.id === phase ? " selected" : ""}>${esc(q.title)}</option>`).join("") : '<option value="">（前面还没有阶段）</option>'}</select>` +
        `<select data-k="${k}.source.field" data-after="source-field">${lists.filter(([pid]) => pid === phase).map(([, f, l]) => `<option value="${esc(f)}"${f === s.field ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
    } else if (s.kind === "glob") src = `<input class="mono" data-k="${k}.source.pattern" value="${esc(s.pattern || "")}" placeholder="src/**/*.ts" style="flex:1">`;
    else src = `<input class="mono" data-k="${k}.source.base" value="${esc(s.base || "")}" placeholder="对比基线（分支或提交）；留空对比 HEAD" style="flex:1">`;
    body = `<div class="row"><label>角色</label>${roleSel("agent")}</div>${agyNote(p.agent)}
      <div class="row"><label>列表来源</label><select data-k="${k}.source.kind" data-after="source-kind">${Object.entries(SOURCE_LABEL).map(([t, l]) => `<option value="${t}"${s.kind === t ? " selected" : ""}>${l}</option>`).join("")}</select>${src}</div>
      ${taskArea(p, i, "task", "item", "每项任务")}${fieldsEditor(p, i)}`;
  } else if (p.type === "loop") {
    body = `<div class="row"><label>执行者</label>${roleSel("worker")}</div><div class="row"><label>审查者</label>${roleSel("critic")}</div>${agyNote(p.worker)}${agyNote(p.critic)}
      <div class="row"><span class="pair"><label>最多轮数</label><input type="number" min="1" max="20" data-k="${k}.rounds" data-kind="number" value="${Number(p.rounds) || 3}" style="width:90px"></span><span class="pair grow"><label>审查阶段名</label><input data-k="${k}.criticTitle" value="${esc(p.criticTitle || "")}" placeholder="默认「阶段名（复核）」"></span></div>
      ${taskArea(p, i, "workerTask", "worker", "执行者任务")}${taskArea(p, i, "criticTask", "critic", "审查者任务")}${fieldsEditor(p, i)}`;
  } else if (p.type === "external") {
    const agy = S.agy;
    const groups = new Map();
    for (const m of agy.models) {
      if (!groups.has(m.family)) groups.set(m.family, []);
      groups.get(m.family).push(m);
    }
    const stale = p.model && !agy.models.some((m) => m.slug === p.model) ? `<option value="${esc(p.model)}" selected>${esc(p.model)}（不在 agy 当前的模型列表里）</option>` : "";
    const modelSel = agy.models.length
      ? `<select data-k="${k}.model">${stale}${[...groups].map(([f, list]) => `<optgroup label="${esc(AGY_FAMILY[f] || f)}">${list.map((m) => `<option value="${esc(m.slug)}"${m.slug === p.model ? " selected" : ""}>${esc(m.label)}</option>`).join("")}</optgroup>`).join("")}</select>`
      : `<input class="mono" data-k="${k}.model" value="${esc(p.model || "")}" placeholder="agy 的模型标识，如 gemini-4-hydrogen-high" style="flex:1">`;
    body = `<div class="row"><span class="pair grow"><label>模型</label>${modelSel}</span><span class="pair grow"><label>模式</label><select data-k="${k}.mode" data-after="rerender">${AGY_MODES.map((m) => `<option value="${m}"${p.mode === m ? " selected" : ""}>${AGY_MODE_LABEL[m]}（${m}）</option>`).join("")}</select></span><span class="pair"><label>超时</label><input type="number" min="1" max="120" data-k="${k}.timeoutMin" data-kind="number" value="${Number(p.timeoutMin) || 20}" style="width:76px"> 分钟</span><span class="pair grow"><label>失败时</label><select data-k="${k}.onFail"><option value="stop"${p.onFail === "continue" ? "" : " selected"}>终止流程并出报告</option><option value="continue"${p.onFail === "continue" ? " selected" : ""}>继续往下走（产出置为占位值）</option></select></span></div>
      <div class="hint">${AGY_MODE_HINT[p.mode] || AGY_MODE_HINT.plan}${p.onFail === "continue" ? " 选了「继续往下走」：agy 调用失败或产出不符约定时不终止，各字段置为占位值（文本字段为「[外部模型调用失败…]」、数字 0、是/否 false、列表 []），由后面的阶段自行判断。" : ""}</div>
      ${agy.available === false ? `<div class="notice">检测不到 agy：${esc(agy.error || "未知原因")}。装好并登录后点 <button class="btn small" data-act="agy-refresh">重新检测</button>。这种阶段仍然可以保存，但运行时会失败。</div>` : ""}
      ${agy.path ? `<div class="hint">agy 位置：<span class="mono">${esc(agy.path)}</span> · <label><input type="checkbox" data-after="bin-toggle"${p.bin ? " checked" : ""}> 运行时找不到 agy 的话，勾上它把完整路径写进脚本</label> <button class="btn small" data-act="agy-refresh">重新检测</button></div>` : agy.available ? `<div class="hint"><button class="btn small" data-act="agy-refresh">重新检测</button></div>` : ""}
      ${taskArea(p, i, "task", "worker", "任务")}${fieldsEditor(p, i)}`;
  } else if (p.type === "gate") {
    body = `<div class="row"><span class="pair"><label>程序</label><input class="mono" data-k="${k}.command" value="${esc(p.command || "")}" placeholder="npm" style="max-width:220px"></span><span class="pair"><label>超时(毫秒)</label><input type="number" data-k="${k}.timeoutMs" data-kind="number" value="${Number(p.timeoutMs) || 300000}" style="max-width:150px"></span></div>
      <div class="row"><label>参数</label><textarea data-k="${k}.commandArgs" data-kind="lines" rows="3" placeholder="每行一个参数，可含 {{args.x}} 占位符">${esc((p.commandArgs || []).join("\n"))}</textarea></div>
      <div class="row"><span class="pair grow"><label>失败时</label><select data-k="${k}.onFail"><option value="stop"${p.onFail === "stop" ? " selected" : ""}>终止流程并出报告</option><option value="continue"${p.onFail === "continue" ? " selected" : ""}>继续往下走</option></select></span>
      <span class="pair grow"><label>输出</label><select data-k="${k}.outputMode" data-after="rerender"><option value="full"${p.outputMode === "full" ? " selected" : ""}>完整</option><option value="tail"${p.outputMode === "tail" ? " selected" : ""}>只留末尾</option><option value="discard"${p.outputMode === "discard" ? " selected" : ""}>丢弃</option></select>${
        p.outputMode === "tail" ? `<input type="number" data-k="${k}.tailBytes" data-kind="number" value="${Number(p.tailBytes) || 65536}" style="max-width:130px" title="保留末尾多少字节">` : ""
      }</span></div>`;
  }

  // 折叠（窄屏）：卡片只留一行头，正文不显示。折叠状态记在 S.folded，重绘后还在
  const folded = S.folded.has(p.id);
  return `<section class="card phase${folded ? " folded" : ""}" id="phase-${i}">
    <header><button class="btn icon fold" data-act="phase-fold" data-i="${i}" title="${folded ? "展开" : "折叠"}这个阶段" aria-expanded="${!folded}">${folded ? "▸" : "▾"}</button><span class="pill accent">${i + 1}</span>${typeSel}<span class="ptype-label">${TYPE_LABEL[p.type] || ""}</span><input class="ptitle" data-k="${k}.title" value="${esc(p.title || "")}" placeholder="阶段名（显示在确认流程图上）">
      <code class="small muted" title="引用名，例如 {{${p.id}.字段}}">{{${esc(p.id)}}}</code><span class="spacer"></span><span class="acts">
      <button class="btn icon" data-act="phase-up" data-i="${i}"${i === 0 ? " disabled" : ""}>↑</button><button class="btn icon" data-act="phase-down" data-i="${i}"${i === d.phases.length - 1 ? " disabled" : ""}>↓</button><button class="btn icon danger" data-act="phase-del" data-i="${i}">×</button></span></header>
    ${body}</section>`;
}

function flowTab(d) {
  const all = d.phases.every((p) => S.folded.has(p.id));
  return `<div class="card"><header><h3>流程</h3><span class="hint">点节点跳到对应阶段；箭头方向就是执行顺序</span><span class="spacer"></span><button class="btn small narrow-only" data-act="phases-fold">${all ? "全部展开" : "全部折叠"}</button></header><div id="flowStrip">${flowStrip()}</div></div>
    ${d.phases.map((p, i) => phaseCard(p, i)).join("")}
    <div class="row btn-grid"><span class="muted">添加阶段：</span><button class="btn" data-act="phase-add" data-type="task">＋ 单任务</button><button class="btn" data-act="phase-add" data-type="fanout">＋ 并行扇出</button><button class="btn" data-act="phase-add" data-type="loop">＋ 循环打磨</button><button class="btn" data-act="phase-add" data-type="gate">＋ 命令闸门</button><button class="btn" data-act="phase-add" data-type="external">＋ 外部模型（agy）</button></div>`;
}

// ── 输出页 ──

function outputTab(d) {
  return `<div class="grid"><div>
    <div class="card"><header><h3>工作流信息</h3></header>
      <div class="row"><label>名字</label><input class="mono" data-k="name" value="${esc(d.name)}" placeholder="文件名，如 pr-review"></div>
      <div class="row"><label>标题</label><input data-k="title" value="${esc(d.title || "")}" placeholder="显示在报告和运行卡片上"></div>
      <div class="row"><label>描述</label><textarea data-k="description" rows="2" placeholder="这个工作流做什么">${esc(d.description || "")}</textarea></div>
      <div class="row"><label>适用场景</label><textarea data-k="whenToUse" rows="2" placeholder="什么时候该用它（可选）">${esc(d.whenToUse || "")}</textarea></div>
      <div class="row"><label>作用域</label><select data-k="scope"><option value="project"${d.scope === "project" ? " selected" : ""}>本项目（.zcode/workflows/）</option><option value="global"${d.scope === "global" ? " selected" : ""}>全局（~/.zcode/workflows/）</option></select></div>
    </div>
    <div class="card"><header><h3>参数</h3><span class="hint">每次运行可能不同的值；任务里用 {{args.名字}} 引用</span><span class="spacer"></span><button class="btn" data-act="arg-add">＋ 参数</button></header>
      ${(d.args || []).map((a, j) => `<div class="row"><input class="mono" data-k="args.${j}.name" value="${esc(a.name)}" placeholder="名字" style="max-width:150px"><select data-k="args.${j}.type">${Object.entries(ARG_TYPE_LABEL).map(([t, l]) => `<option value="${t}"${a.type === t ? " selected" : ""}>${l}</option>`).join("")}</select><input data-k="args.${j}.description" value="${esc(a.description || "")}" placeholder="说明"><input class="mono" data-k="args.${j}.default" value="${esc(a.default ?? "")}" placeholder="默认值" style="max-width:150px"><label class="small" style="white-space:nowrap"><input type="checkbox" data-k="args.${j}.required"${a.required ? " checked" : ""}> 必填</label><button class="btn icon danger" data-act="arg-del" data-i="${j}">×</button></div>`).join("")}
    </div>
    ${resultCard(d)}
  </div><div>
    <div class="card"><header><h3>脚本预览</h3><label class="small" style="margin-left:auto"><input type="checkbox" data-toggle="withMeta"${S.withMeta ? " checked" : ""}> 含元数据块</label></header><pre class="code" id="scriptPre">${codeHtml(scriptText())}</pre></div>
  </div></div>`;
}

// “生成结果”这张卡单独成函数：预览结果回来时只重画它（见 preview）——保存按钮能不能点要跟着预览走，
// 而重画整页会打断正在输入的框
function resultCard(d) {
  const pv = S.preview;
  const existing = S.workflows.find((w) => w.name === d.name && w.scope === d.scope);
  return `<div class="card" id="resultCard"><header><h3>生成结果</h3><span class="pill ${pv?.ok ? "ok" : "err"}">${pv?.ok ? "脚本已生成" : "脚本未生成"}</span></header>
      <div class="row btn-grid"><button class="btn primary" data-act="save-workflow"${pv?.saved ? "" : " disabled"}>保存到 .zcode/workflows</button><button class="btn" data-act="enqueue-current"${pv?.saved ? "" : " disabled"}>保存并排队运行</button><button class="btn" data-act="copy-script">复制脚本</button></div>
      <div class="hint">${existing ? `${existing.scope === d.scope ? "" : "注意：另一个作用域里也有同名工作流；"}${esc(d.scope)} 里已有 <span class="mono">${esc(d.name)}.dwf.ts</span>（${fmtTime(existing.mtime)}${existing.managed ? "" : "，不是本工具写的"}），保存时会询问是否覆盖。` : `将写入 <span class="mono">${esc((d.scope === "global" ? S.ctx.dirs.workflows.global : S.ctx.dirs.workflows.project).replace(/[\\/]+$/, "") + "/")}${esc(d.name)}.dwf.ts</span>`}</div>
    </div>`;
}

// ── 运行页 ──

// 打包进度卡片：数据来自 GET /api/build-status（读 UBT 日志 + 看进程 + 看产物）
const PHASE_LABEL = { idle: "空闲", build: "编译 C++", cook: "烘焙资源（Cook）", done: "已完成", failed: "失败" };
function buildCard() {
  const b = S.build;
  if (!b) return "";
  const pct = b.total ? Math.min(100, Math.round((b.step / b.total) * 100)) : 0;
  const pillCls = b.phase === "done" ? "ok" : b.phase === "failed" ? "err" : b.running ? "warn" : "";
  const bar = `<div style="background:var(--bg2,#1a1d24);border:1px solid var(--border,#2a2f3a);border-radius:6px;height:14px;overflow:hidden;margin:8px 0"><div style="width:${pct}%;height:100%;background:${b.phase === "failed" ? "#e5534b" : b.phase === "done" ? "#57ab5a" : "#539bf5"};transition:width .5s"></div></div>`;
  return `<div class="card"><header><h3>打包进度</h3><span class="pill ${pillCls}">${PHASE_LABEL[b.phase] || esc(b.phase)}</span>${b.running ? '<span class="hint">UBT 正在运行 · 每 5 秒自动刷新</span>' : ""}<span class="spacer"></span><span class="small muted">${b.phase === "done" || b.phase === "failed" ? "" : "最新: " + esc(b.current)}</span></header>
      ${b.phase === "idle" ? '<div class="hint">当前没有打包在跑。启动打包后这里会显示编译 / Cook 进度。</div>' : bar}
      ${b.total ? `<div class="small">编译步骤 <b>${b.step}</b> / ${b.total}</div>` : ""}
      ${b.errors ? `<div class="small" style="color:#e5534b">编译错误 <b>${b.errors}</b> 个</div>` : ""}
      ${b.outputDir ? `<div class="small muted">输出目录: <span class="mono">${esc(b.outputDir)}</span></div>` : ""}
      ${b.modelWarning ? `<div class="notice" style="margin-top:8px;border-color:#d29922;color:#e3b341">⚠️ 外部模型调用失败，建议换模型：<span class="muted">${esc(b.modelWarning)}</span></div>` : ""}
    </div>`;
}

// 运行进度卡片：数据来自 GET /api/progress（生成的脚本逐阶段写入 runs/<队列项>.progress.json）。
// 只展示仍在进行（队列项 running）或有取消故事的快照；结束的运行在「运行记录」里看结论。
const SNAP_STATUS = { running: "运行中", done: "已完成", failed: "失败", cancelled: "已取消" };
const PHASE_PILL = (st) => (st === "done" ? '<span class="pill ok">完成</span>' : st === "running" ? '<span class="pill warn">进行中</span>' : st === "failed" ? '<span class="pill err">失败</span>' : st === "cancelled" ? '<span class="pill err">已取消</span>' : '<span class="pill">待执行</span>');
function progressCards(items) {
  const running = new Map((items || []).filter((x) => x.status === "running").map((x) => [x.id, x]));
  const snaps = (S.progress || []).filter((s) => running.has(s.queueId));
  if (!snaps.length) return "";
  const one = (s) => {
    const item = running.get(s.queueId);
    const phases = (s.phases || [])
      .map(
        (p) =>
          `<tr><td>${esc(p.title || p.id)}</td><td>${PHASE_PILL(p.status)}</td><td class="small muted">${p.status === "running" ? "进行中" : ""}${p.round ? ` 第 ${p.round} 轮` : ""}${p.batch != null ? ` 第 ${p.batch + 1} 项起` : ""}</td></tr>`,
      )
      .join("");
    return `<div class="card"><header><h3>${esc(s.title || item?.name || s.queueId)}</h3><span class="pill ${s.status === "cancelled" || s.status === "failed" ? "err" : "warn"}">${item?.cancelRequested ? "取消中…（下一个阶段边界收尾）" : SNAP_STATUS[s.status] || esc(s.status)}</span><span class="hint">${esc(s.runId || "")}</span><span class="spacer"></span><span class="small muted">更新于 ${fmtTime(s.updatedAt)} · 每 5 秒自动刷新</span></header>
      ${item?.cancelRequested ? '<div class="callout">已请求取消。脚本会在当前阶段结束后的边界优雅收尾，出一份已取消报告并把队列项标记为已取消；卡在长子任务里时可回会话直接停止该运行。</div>' : ""}
      <table class="list"><tr><th>阶段</th><th>状态</th><th></th></tr>${phases}</table></div>`;
  };
  return snaps.map(one).join("");
}

function runTab() {
  const items = S.queue?.items || [];
  const pending = items.filter((x) => x.status === "pending").length;
  const running = items.filter((x) => x.status === "running").length;
  const reported = Array.isArray(S.runs?.reported) ? S.runs.reported : [];
  return `${buildCard()}${progressCards(items)}<div class="card"><header><h3>运行请求队列</h3>${pending ? `<span class="pill warn">${pending} 项待执行</span>` : '<span class="pill">队首空闲</span>'}${running ? `<span class="pill accent">${running} 项运行中</span>` : ""}<span class="spacer"></span><button class="btn primary" data-act="copy-handoff">复制指令「${HANDOFF}」</button><button class="btn" data-act="queue-clean">清空已结束</button></header>
      <div class="hint">启动工作流的接口只存在于 ZCode 会话内部，外部页面调不到。这里排队后，回到会话输入 <b>${HANDOFF}</b>，由 agent 真正启动，并把运行编号和结果回写到这里。</div>
      ${pending ? `<div class="callout"><span><b>下一步：</b>回到 ZCode 对话，发送</span><code>${HANDOFF}</code><button class="btn primary" data-act="copy-handoff">复制这句</button><span class="small">然后在弹出的确认窗口里点确认，才会真正开始运行</span></div>` : ""}
      ${queueTable(items)}</div>
    <div class="wf-runs"><div class="card"><header><h3>已保存的工作流</h3><span class="spacer"></span><button class="btn" data-act="refresh">刷新</button></header>${wfTable()}</div>
    <div class="card"><header><h3>运行记录</h3><span class="hint">agent 回写的记录 + 本地 .zcode/ 目录扫描</span></header>${runsHtml(reported)}</div>
    ${S.viewing ? `<div class="card"><header><h3 class="mono">${esc(S.viewing.title)}</h3><span class="spacer"></span><button class="btn icon" data-act="view-close" title="关闭">×</button></header><pre class="code">${codeHtml(S.viewing.source)}</pre></div>` : ""}`;
}

// 表格单元格都带 data-label：窄屏下表格改成逐条卡片（table.list.stack），标签显示在值的前面。
// 值包在 .v 里，文本和胶囊在卡片式里才不会被拆成两格；tip 是悬停提示——宽屏下被截断的长内容靠它看全文
const td = (label, html, cls = "", tip = "") => `<td${cls ? ` class="${cls}"` : ""} data-label="${label}">${html ? `<div class="v"${tip ? ` title="${esc(tip)}"` : ""}>${html}</div>` : ""}</td>`;

function queueTable(items) {
  if (!items.length) return '<div class="hint">还没有请求。在「输出」里点“保存并排队运行”，或在下面的列表里排队。</div>';
  const rows = [...items].reverse().map((x) => {
    const pill = `<span class="pill ${x.status === "done" ? "ok" : x.status === "failed" ? "err" : x.status === "pending" ? "warn" : x.status === "running" ? "accent" : ""}">${STATUS_LABEL[x.status] || esc(x.status)}</span>${x.rush && x.status === "pending" ? ' <span class="pill accent">已插队</span>' : ""}${x.status === "running" && x.cancelRequested ? ' <span class="pill err">取消中…</span>' : ""}`;
    const acts =
      x.status === "pending"
        ? `<button class="btn" data-act="queue-rush" data-id="${esc(x.id)}" title="提到队首并请求立即运行"${x.rush ? " disabled" : ""}>插队运行</button> <button class="btn icon" data-act="queue-cancel" data-id="${esc(x.id)}" title="取消">×</button>`
        : x.status === "running" && !x.cancelRequested
          ? `<button class="btn danger" data-act="queue-stop" data-id="${esc(x.id)}" title="请求取消：脚本会在下一个阶段边界优雅收尾">取消运行</button>`
          : "";
    return (
      `<tr>${td("#", esc(x.id), "mono c-id")}${td("工作流", `${esc(x.name)} <span class="muted small">${esc(x.scope)}</span>`, "c-name")}${td("参数", `<span class="small mono">${esc(JSON.stringify(x.args))}</span>`)}${td("状态", pill, "c-status")}` +
      `${td("运行编号 / 备注", `${esc(x.runId || "")}${x.note ? `<div class="muted">${esc(x.note)}</div>` : ""}`, "mono small ellip", `${x.runId || ""}${x.note ? ` · ${x.note}` : ""}`)}${td("时间", fmtTime(x.ts), "small muted")}${td("", acts, "acts")}</tr>`
    );
  });
  return `<table class="list stack"><thead><tr><th>#</th><th>工作流</th><th>参数</th><th>状态</th><th>运行编号 / 备注</th><th>时间</th><th></th></tr></thead>${rows.join("")}</table>`;
}

function wfTable() {
  if (!S.workflows.length) return '<div class="hint">.zcode/workflows/ 和 ~/.zcode/workflows/ 里还没有保存过的工作流。</div>';
  const rows = S.workflows.map((w) => {
    const args = (w.args || []).filter((a) => a.name !== "__studioQueueId").map((a) => a.name + (a.required ? "*" : "")).join(", ");
    const nameTip = `${w.name}${w.managed ? "" : " · 手写文件"}${w.valid ? "" : " · 元数据无法解析"}`;
    return (
      `<tr>${td("名字", `${esc(w.name)}${w.managed ? "" : ' <span class="pill">手写</span>'}${w.valid ? "" : ' <span class="pill warn">元数据无法解析</span>'}`, "mono ellip", nameTip)}${td("范围", esc(w.scope), "small")}${td("描述", esc(w.description), "small ellip", w.description)}${td("参数", esc(args), "small mono ellip", args)}${td("修改时间", fmtTime(w.mtime), "small muted")}` +
      `${td("", `<button class="btn" data-act="wf-view" data-scope="${w.scope}" data-name="${esc(w.name)}">查看</button> <button class="btn" data-act="wf-enqueue" data-scope="${w.scope}" data-name="${esc(w.name)}"${w.valid ? "" : " disabled"}>排队运行</button> <button class="btn danger" data-act="wf-del" data-scope="${w.scope}" data-name="${esc(w.name)}">删除</button>`, "acts")}</tr>`
    );
  });
  return `<table class="list stack"><thead><tr><th>名字</th><th>范围</th><th>描述</th><th>参数</th><th>修改时间</th><th></th></tr></thead>${rows.join("")}</table>`;
}

function runsHtml(reported) {
  const entries = S.runs?.entries || [];
  const drafts = S.runs?.drafts || [];
  const fmtRuns = (arr, key) => (arr.length ? `<table class="list">${arr.map((x) => `<tr><td class="mono small">${esc(x[key])}</td><td class="small muted">${fmtTime(x.mtime ?? x.ts)}</td></tr>`).join("")}</table>` : '<div class="hint">无</div>');
  const rows = reported.map((r) => `<tr>${td("运行编号", esc(r.runId || ""), "mono small")}${td("工作流", esc(r.name))}${td("状态", `<span class="pill ${r.status === "done" ? "ok" : r.status === "failed" ? "err" : r.status === "running" ? "accent" : ""}">${STATUS_LABEL[r.status] || esc(r.status)}</span>`)}${td("时间", fmtTime(r.ts), "small muted")}</tr>`);
  return `<div class="hint">agent 回写（${reported.length}）</div>${rows.length ? `<table class="list stack">${rows.join("")}</table>` : '<div class="hint">无</div>'}
    <div class="hint" style="margin-top:8px">运行入口脚本（${entries.length}）· <span class="mono small">${esc(S.runs?.dirs?.runs || "")}</span></div>${entries.length ? fmtRuns(entries, "name") : '<div class="hint">还没有运行过</div>'}
    <div class="hint" style="margin-top:8px">草稿（${drafts.length}）· <span class="mono small">${esc(S.runs?.dirs?.drafts || "")}</span></div>${drafts.length ? fmtRuns(drafts, "name") : '<div class="hint">无</div>'}`;
}

// ───────────────────────── 预览与保存 ─────────────────────────

let previewTimer = null;
let saveTimer = null;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(preview, 160);
}
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveDesign().catch((e) => toast(e.message, "err")), 1000);
}
async function preview() {
  try {
    S.preview = await api("POST", "/api/preview", { design: S.design });
  } catch (e) {
    S.preview = { ok: false, errors: [{ message: e.message }], saveBlockers: [], warnings: [] };
  }
  renderStatus();
  renderScriptPre();
  const card = $("#resultCard"); // 「输出」页的“生成结果”：保存按钮能不能点，要跟着预览更新
  if (card) card.outerHTML = resultCard(S.design);
}
function changed() {
  S.dirty = true;
  renderDesignBar();
  const strip = $("#flowStrip");
  if (strip) strip.innerHTML = flowStrip();
  schedulePreview();
  scheduleSave();
}

async function saveWorkflow() {
  const pv = S.preview;
  if (!pv?.saved) return null;
  const d = S.design;
  const put = (overwrite) => api("PUT", "/api/workflows/file", { scope: d.scope, name: d.name, source: pv.saved, overwrite });
  try {
    try {
      await put(false);
    } catch (e) {
      if (/已存在/.test(e.message)) {
        if (!confirm(`${e.message}\n\n${d.scope === "global" ? "~/.zcode/workflows/" : ".zcode/workflows/"}${d.name}.dwf.ts 会被新内容替换。确定覆盖吗？`)) return null;
        await put(true);
      } else throw e;
    }
    await saveDesign();
    S.workflows = (await api("GET", "/api/workflows")).workflows;
    if (S.tab === "output" || S.tab === "run") renderMain();
    toast(`已保存 ${d.name}.dwf.ts`);
    return pv.saved;
  } catch (e) {
    toast(e.message, "err");
    return null;
  }
}

async function enqueue(scope, name, argsDecl, defaults = {}) {
  const args = await askArgs(argsDecl, `排队运行：${name}`, defaults);
  if (args === null) return;
  await api("POST", "/api/queue", { scope, name, args });
  S.queue = await api("GET", "/api/queue");
  toast(`已排队。回到会话输入「${HANDOFF}」即可启动`);
  if (S.tab === "run") renderMain();
}

// 清理“僵尸”设计：只列出没有对应工作流文件（hasWf === false）的设计，勾选后批量删。
// 当前打开的设计默认不勾（它正在屏幕上被编辑）；服务是旧版、报不出 hasWf 时提示先重启
function cleanDesigns() {
  if (!S.designs.some((x) => x.hasWf !== undefined)) {
    toast("这份设计清单里没有工作流状态：这个工作区的设计器服务还是旧版本，重启后（对它说「打开工作流设计器」）再用清理", "err");
    return Promise.resolve(null);
  }
  const zombies = S.designs.filter((x) => x.hasWf === false);
  if (!zombies.length) {
    toast("没有可清理的：每个设计都还有对应的工作流文件");
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const dlg = $("#dlg");
    dlg.innerHTML =
      `<h3>清理无工作流的设计</h3><div class="hint" style="margin-bottom:8px">这些设计在项目 / 全局的 .zcode/workflows 里都找不到对应的 .dwf.ts：工作流已删除，或者这个设计从没保存过工作流。勾选要删除的：</div>` +
      zombies
        .map((z) => `<label class="row" style="justify-content:flex-start"><input type="checkbox" style="flex:0 0 auto" data-clean="${esc(z.file)}"${z.file === S.design.name ? "" : " checked"}> <span class="mono">${esc(z.file)}</span><span class="muted small">${fmtTime(z.mtime)}</span></label>`)
        .join("") +
      '<div class="row" style="justify-content:flex-end"><button class="btn" id="dlgCancel">取消</button><button class="btn danger" id="dlgOk">删除所选</button></div>';
    const done = (v) => {
      dlg.close();
      resolve(v);
    };
    $("#dlgCancel", dlg).onclick = () => done(null);
    $("#dlgOk", dlg).onclick = async () => {
      const picked = [...dlg.querySelectorAll("[data-clean]:checked")].map((c) => c.dataset.clean);
      done(picked.length ? picked : null);
    };
    dlg.oncancel = () => done(null);
    dlg.showModal();
  });
}

function askArgs(argsDecl, title, defaults = {}) {
  const visible = (argsDecl || []).filter((a) => a.name !== "__studioQueueId");
  return new Promise((resolve) => {
    const dlg = $("#dlg");
    const input = (a) => {
      const def = defaults[a.name] ?? a.default;
      if (a.type === "boolean") {
        const b = def === true || def === "true" ? "true" : def === false || def === "false" ? "false" : "";
        return `<select data-arg="${esc(a.name)}"><option value="">（未填）</option><option value="true"${b === "true" ? " selected" : ""}>true</option><option value="false"${b === "false" ? " selected" : ""}>false</option></select>`;
      }
      const val = a.type === "json" && def != null && typeof def !== "string" ? JSON.stringify(def) : (def ?? "");
      return `<input data-arg="${esc(a.name)}" value="${esc(val)}" placeholder="${esc(a.description || "")}">`;
    };
    dlg.innerHTML = `<h3>${esc(title)}</h3>${
      visible.length ? visible.map((a) => `<div class="row"><label class="mono">${esc(a.name)}${a.required ? " *" : ""}</label>${input(a)}</div>`).join("") : '<div class="hint">这个工作流没有参数。</div>'
    }<div class="row" style="justify-content:flex-end"><button class="btn" id="dlgCancel">取消</button><button class="btn primary" id="dlgOk">${visible.length ? "排队" : "确定"}</button></div>`;
    const done = (v) => {
      dlg.close();
      resolve(v);
    };
    $("#dlgCancel", dlg).onclick = () => done(null);
    $("#dlgOk", dlg).onclick = () => {
      const out = {};
      for (const a of visible) {
        const el = dlg.querySelector(`[data-arg="${a.name}"]`);
        const raw = el ? el.value : "";
        if (a.required && raw.trim() === "") return toast(`参数 ${a.name} 为必填项`, "err");
        if (a.type === "number") {
          if (raw.trim() === "") continue;
          const n = Number(raw);
          if (!Number.isFinite(n)) return toast(`${a.name} 必须是有效数字`, "err");
          out[a.name] = n;
        } else if (a.type === "boolean") {
          if (raw !== "") out[a.name] = raw === "true";
        } else if (a.type === "json") {
          if (raw.trim() === "") continue;
          try {
            out[a.name] = JSON.parse(raw);
          } catch {
            return toast(`${a.name} 不是合法 JSON`, "err");
          }
        } else {
          out[a.name] = raw;
        }
      }
      done(out);
    };
    dlg.oncancel = () => done(null);
    dlg.showModal();
  });
}

async function refreshRunData() {
  try {
    const [w, q, p, r, b] = await Promise.all([api("GET", "/api/workflows"), api("GET", "/api/queue"), api("GET", "/api/progress"), api("GET", "/api/runs"), api("GET", "/api/build-status").catch(() => null)]);
    Object.assign(S, { workflows: w.workflows, queue: q, progress: p.snapshots || [], runs: r, build: b });
    if (S.tab === "run") renderMain();
  } catch (e) {
    toast(e.message, "err");
  }
}

// 探测 agy（要几秒）。结果到了以后，只要用户没在输入，就把流程页重绘一遍让外部模型卡片更新
async function loadAgy(force = false) {
  try {
    S.agy = await api(force ? "POST" : "GET", force ? "/api/agy/refresh" : "/api/agy");
  } catch (e) {
    S.agy = { available: false, path: null, models: [], error: e.message };
  }
  const a = document.activeElement;
  const typing = a && $("#main").contains(a) && ["INPUT", "TEXTAREA", "SELECT"].includes(a.tagName);
  if (!typing && (S.tab === "flow" || S.tab === "team" || S.design?.phases.some((p) => p.type === "external"))) renderMain();
}

async function syncAgent(id) {
  const r = S.design.team.find((x) => x.id === id);
  if (!r) return;
  if (isAgyModel(r.model)) return toast(`「${r.name}」用的是谷歌模型，不能写进 agents 目录：ZCode 的 Agent 工具用不了它，它只能在工作流里经 agy 调用。`, "err");
  const agent = { id: r.id, description: r.description || `${r.name}：${(r.system || "").slice(0, 60) || "工作流团队成员"}`, system: r.system || "", model: r.model || "", thoughtLevel: r.level || "", tools: r.tools || [], color: r.color || "" };
  try {
    const put = (overwrite) => api("PUT", "/api/agents", { agent, overwrite });
    try {
      await put(false);
    } catch (e) {
      if (!/不是本工具写的/.test(e.message)) throw e;
      if (!confirm(`${e.message}\n\n确定覆盖 agents/${r.id}.md 吗？`)) return;
      await put(true);
    }
    setAgents((await api("GET", "/api/agents")).agents);
    if (S.tab === "team") renderMain();
    toast(`已同步到 agents/${r.id}.md`);
  } catch (e) {
    toast(e.message, "err");
  }
}

// ───────────────────────── 事件 ─────────────────────────

function renameRole(oldId, newId) {
  for (const p of S.design.phases) for (const key of ["agent", "worker", "critic"]) if (p[key] === oldId) p[key] = newId;
}
function jumpToPhase(phaseId) {
  const i = S.design.phases.findIndex((p) => p.id === phaseId);
  if (i < 0) return;
  S.tab = "flow";
  if (S.folded.delete(phaseId)) saveFolded(); // 跳过去的目标是折叠的：先展开
  renderAll();
  requestAnimationFrame(() => {
    const card = $(`#phase-${i}`);
    if (!card) return;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.add("flash");
  });
}

function bind() {
  document.addEventListener("click", async (e) => {
    const li = e.target.closest("#status li[data-phase]");
    if (li) return jumpToPhase(li.dataset.phase);
    // “⋯”菜单：点了别处、或点完菜单里的项，就收起
    for (const m of document.querySelectorAll("details.design-menu[open]")) if (!e.target.closest("summary")) m.open = false;
    const el = e.target.closest("[data-act]");
    if (!el || el.disabled) return;
    const act = el.dataset.act;
    const d = S.design;
    const rerender = () => {
      const y = window.scrollY;
      renderAll();
      window.scrollTo(0, y);
    };
    try {
      switch (act) {
        case "tab":
          S.tab = el.dataset.tab;
          localStorage.setItem("ws.tab", S.tab);
          S.statusOpen = null; // 换页后问题清单回到自动：有错误才展开
          renderAll();
          if (S.tab === "run") refreshRunData();
          break;
        case "status-toggle":
          S.statusOpen = !$("#status").classList.contains("open");
          renderStatus();
          break;
        case "jump":
          return jumpToPhase(d.phases[Number(el.dataset.i)]?.id);
        case "ref": {
          const ta = document.querySelector(`textarea[data-refgroup="${el.dataset.group}"]`);
          if (!ta) return;
          const s = ta.selectionStart ?? ta.value.length;
          ta.setRangeText(`{{${el.dataset.ref}}}`, s, ta.selectionEnd ?? s, "end");
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.focus();
          break;
        }
        case "role-add":
          d.team.push({ id: uniqueId("role", d.team), name: "新角色", system: "", model: "", level: "", tools: ["Read", "Glob", "Grep"], color: "", description: "" });
          rerender();
          break;
        case "role-del":
          if (confirm(`删除角色「${d.team[Number(el.dataset.i)]?.name}」？`)) {
            d.team.splice(Number(el.dataset.i), 1);
            rerender();
          }
          break;
        case "role-import": {
          const a = S.agents.find((x) => x.id === el.dataset.id);
          if (!a) return;
          d.team.push({ id: a.id.replace(/-/g, "_"), name: a.id, system: a.body || "", model: a.model || "", level: a.thoughtLevel || "", tools: a.tools || [], color: a.color || "", description: a.description || "" });
          S.dirty = true;
          rerender();
          break;
        }
        case "agent-sync":
          await syncAgent(el.dataset.id);
          break;
        case "agent-new": {
          S.agents.push({ _new: true, id: "", name: "", description: "", model: "", thoughtLevel: "", tools: ["Read", "Glob", "Grep"], color: "", body: "", managed: false, extra: {}, extraLines: [] });
          renderMain();
          requestAnimationFrame(() => {
            const input = $(`#agent-${S.agents.length - 1} input[data-a$=".id"]`);
            input?.scrollIntoView({ behavior: "smooth", block: "center" });
            input?.focus();
          });
          break;
        }
        case "agent-save":
          await saveAgent(Number(el.dataset.i));
          break;
        case "agent-del": {
          const a = S.agents[Number(el.dataset.i)];
          if (!a) return;
          if (a._new) {
            S.agents = S.agents.filter((x) => x !== a);
            return renderMain();
          }
          if (!confirm(`删除 agents/${a.id}.md？删掉后 Agent 工具就不能再按名字派发它。旧版本会先备份到 workflow-studio/agent-backups/。`)) return;
          await api("DELETE", `/api/agents?id=${encodeURIComponent(a.id)}`);
          setAgents((await api("GET", "/api/agents")).agents);
          if (S.tab === "team") renderMain();
          toast(`已删除 agents/${a.id}.md`);
          break;
        }
        case "phase-add": {
          const type = el.dataset.type;
          const added = blankPhase(type, { id: uniqueId("p", d.phases), ref: d.phases[d.phases.length - 1] });
          d.phases.push(added);
          if (S.folded.delete(added.id)) saveFolded(); // 新加的阶段展开给人看，哪怕这个编号以前折叠过
          S.dirty = true;
          rerender();
          break;
        }
        case "phase-del":
          if (confirm(`删除阶段「${d.phases[Number(el.dataset.i)]?.title || Number(el.dataset.i) + 1}」？引用了它的后续阶段会报错。`)) {
            S.folded.delete(d.phases[Number(el.dataset.i)]?.id);
            saveFolded();
            d.phases.splice(Number(el.dataset.i), 1);
            S.dirty = true;
            rerender();
          }
          break;
        case "phase-fold": {
          const i = Number(el.dataset.i);
          const p = d.phases[i];
          if (!p) break;
          S.folded.has(p.id) ? S.folded.delete(p.id) : S.folded.add(p.id);
          saveFolded();
          rerender();
          // 折叠后卡片矮了一大截：把这个卡片头留在视野里，别让页面跳到别处
          $(`#phase-${i}`)?.scrollIntoView({ block: "nearest" });
          break;
        }
        case "phases-fold": {
          const all = d.phases.every((p) => S.folded.has(p.id));
          for (const p of d.phases) (all ? S.folded.delete(p.id) : S.folded.add(p.id));
          saveFolded();
          rerender();
          break;
        }
        case "phase-up":
        case "phase-down": {
          const i = Number(el.dataset.i);
          const j = act === "phase-up" ? i - 1 : i + 1;
          [d.phases[i], d.phases[j]] = [d.phases[j], d.phases[i]];
          S.dirty = true;
          rerender();
          break;
        }
        case "field-add": {
          const arr = getPath(d, el.dataset.path);
          if (!Array.isArray(arr)) return;
          arr.push({ name: uniqueId("field", arr), type: "text", description: "" });
          changed();
          renderMain();
          break;
        }
        case "field-del": {
          const path = el.dataset.path;
          const idx = Number(path.split(".").pop());
          getPath(d, path.split(".").slice(0, -1).join(".")).splice(idx, 1);
          changed();
          renderMain();
          break;
        }
        case "arg-add":
          (d.args ||= []).push({ name: `arg${(d.args || []).length + 1}`, type: "string", description: "", required: false, default: "" });
          changed();
          renderMain();
          break;
        case "arg-del":
          d.args.splice(Number(el.dataset.i), 1);
          changed();
          renderMain();
          break;
        case "save-workflow":
          await saveWorkflow();
          break;
        case "enqueue-current": {
          const scope = d.scope;
          const name = d.name;
          if (S.preview?.saved && (await saveWorkflow())) await enqueue(scope, name, d.args || {}, Object.fromEntries((d.args || []).map((a) => [a.name, a.default])));
          break;
        }
        case "copy-script":
          await navigator.clipboard.writeText(scriptText());
          toast("脚本已复制");
          break;
        case "copy-handoff":
          await navigator.clipboard.writeText(HANDOFF);
          toast(`已复制「${HANDOFF}」，回到 ZCode 会话粘贴即可`);
          break;
        case "refresh":
          await refreshRunData();
          break;
        case "agy-refresh":
          await loadAgy(true);
          toast(S.agy.available ? `检测到 agy，共 ${S.agy.models.length} 个模型` : `检测不到 agy：${S.agy.error || "未知原因"}`, S.agy.available ? "" : "err");
          break;
        case "view-close":
          S.viewing = null;
          renderMain();
          break;
        case "wf-view": {
          const f = await api("GET", `/api/workflows/file?scope=${el.dataset.scope}&name=${encodeURIComponent(el.dataset.name)}`);
          S.viewing = { title: `${el.dataset.scope}/${el.dataset.name}.dwf.ts`, source: f.source };
          renderMain();
          break;
        }
        case "wf-enqueue": {
          const w = S.workflows.find((x) => x.scope === el.dataset.scope && x.name === el.dataset.name);
          if (w) await enqueue(w.scope, w.name, w.args || []);
          break;
        }
        case "wf-del":
          if (confirm(`删除 ${el.dataset.scope} 里的工作流「${el.dataset.name}」？文件会从磁盘移除。`)) {
            await api("DELETE", `/api/workflows/file?scope=${el.dataset.scope}&name=${encodeURIComponent(el.dataset.name)}`);
            // 同名的设计还留着的话，它就是下拉框里的“僵尸”：问一句要不要连它一起删
            const linked = designList(await api("GET", "/api/designs")).filter((x) => x.name === el.dataset.name);
            if (linked.length && confirm(`这个工作流的设计「${linked.map((x) => x.file).join("、")}」还留着（留着它会在设计下拉里显示为“无工作流”）。也一并删除吗？`)) {
              await deleteDesigns(linked.map((x) => x.file));
              toast(`已删除工作流和 ${linked.length} 个设计`);
            } else {
              toast("已删除工作流");
              await refreshDesigns(); // 下拉里的“无工作流”标注要跟上
            }
            await refreshRunData();
          }
          break;
        case "queue-cancel":
          await api("DELETE", `/api/queue?id=${encodeURIComponent(el.dataset.id)}`);
          await refreshRunData();
          break;
        case "queue-stop": {
          if (!confirm(`请求取消 ${el.dataset.id} 的运行？脚本会在下一个阶段边界优雅收尾（正在跑的子任务会先完成）。`)) break;
          await api("PATCH", "/api/queue", { id: el.dataset.id, cancel: true });
          await refreshRunData();
          toast("已请求取消。等脚本在阶段边界收尾后，队列项会被回写为「已取消」；长时间无动静就回会话直接停止该运行。");
          break;
        }
        case "queue-rush": {
          await api("PATCH", "/api/queue", { id: el.dataset.id, rush: true });
          await refreshRunData();
          toast("已插队到队首并请求立即运行。会话侧轮询器会马上启动它（若会话未在轮询，回会话说「执行工作流队列」）");
          break;
        }
        case "queue-clean":
          // 只清已结束（done / failed / cancelled），绝不动排队中或运行中的项
          for (const x of (S.queue?.items || [])) if (!["pending", "running"].includes(x.status)) await api("DELETE", `/api/queue?id=${encodeURIComponent(x.id)}`);
          await refreshRunData();
          break;
        case "design-new":
          if (!S.dirty || confirm("当前设计有未保存的改动，放弃并新建？")) await newDesign();
          break;
        case "design-save":
          await saveDesign();
          toast("设计已保存");
          break;
        case "design-del":
          if (confirm(`删除设计「${d.name}」？（不影响已保存的 .dwf.ts 工作流文件）`)) {
            await deleteDesigns([d.name]);
            toast("设计已删除");
          }
          break;
        case "design-clean": {
          const picked = await cleanDesigns();
          if (!picked) break;
          await deleteDesigns(picked);
          toast(picked.length ? `已删除 ${picked.length} 个无工作流的设计` : "没有勾选要删的设计");
          break;
        }
      }
    } catch (err) {
      toast(String(err.message || err), "err");
    }
  });

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement)) return;
    if (el.dataset.toggle) {
      S[el.dataset.toggle] = el.checked;
      return renderMain();
    }
    // Agent 定义库：绑定到 S.agents，改完只刷新状态胶囊和保存按钮，不整卡重绘（保住光标）
    if (el.dataset.a) {
      const k = el.dataset.a;
      if (el.dataset.kind === "tool") {
        const arr = getPath(S, k) || [];
        const t = el.dataset.tool;
        setPath(S, k, el.checked ? [...new Set([...arr, t])] : arr.filter((x) => x !== t));
      } else setPath(S, k, el.type === "checkbox" ? el.checked : el.value);
      const i = Number(k.split(".")[1]);
      const a = S.agents[i];
      const card = $(`#agent-${i}`);
      if (a && card) {
        $(".pill.state", card).outerHTML = agentStatePill(a);
        const save = $('[data-act="agent-save"]', card);
        if (save) save.disabled = !agentDirty(a);
        if (k.endsWith(".model")) {
          const m = S.models.find((x) => x.id === a.model);
          if (a.thoughtLevel && m && !m.levels.includes(a.thoughtLevel)) a.thoughtLevel = "";
          const lv = $("select[data-a$='.thoughtLevel']", card);
          if (lv) lv.outerHTML = levelSelect(`agents.${i}.thoughtLevel`, a.thoughtLevel, a.model, "data-a");
          $(".pill.state", card).outerHTML = agentStatePill(a);
          if (save) save.disabled = !agentDirty(a);
        }
      }
      return;
    }
    if (el.dataset.after === "bin-toggle") {
      // 流程页的勾选框写外部模型阶段的 bin；团队页的写外部角色的 agyBin
      const phase = el.closest(".phase");
      const i = Number((phase || el.closest("#role-")).id.replace(/^\D+-/, ""));
      if (phase) S.design.phases[i].bin = el.checked && S.agy.path ? S.agy.path : "";
      else S.design.team[i].agyBin = el.checked && S.agy.path ? S.agy.path : "";
      changed();
      return renderMain();
    }
    if (!el.dataset.k) return;
    const k = el.dataset.k;
    const kind = el.dataset.kind;
    // 防线：设计只认这几个顶层字段，别的路径一律拒收，避免绑定写错时悄悄往设计里塞垃圾
    if (!DESIGN_KEYS.has(k.split(".")[0])) return console.warn("拒收写进设计的未知路径", k);
    if (kind === "tool") {
      const arr = getPath(S.design, k) || [];
      const t = el.dataset.tool;
      setPath(S.design, k, el.checked ? [...new Set([...arr, t])] : arr.filter((x) => x !== t));
      return changed();
    }
    let v = el.value;
    if (el.type === "checkbox") v = el.checked;
    if (kind === "lines") v = String(el.value).split("\n").map((s) => s.trim()).filter(Boolean);
    if (kind === "number") v = el.value === "" ? 0 : Number(el.value);
    setPath(S.design, k, v);
    if (/^team\.\d+\.model$/.test(k)) {
      // 换了角色的模型：清理与新模型不兼容的旧推理强度（例如从 max 切到只支持 enabled 的 Orchestrator），
      // 在谷歌模型和 ZCode 模型之间切换时卡片结构不同，整页重绘
      const role = S.design.team[Number(k.split(".")[1])];
      if (role) {
        if (isAgyModel(role.model)) role.level = "";
        else if (role.level) {
          const m = S.models.find((x) => x.id === role.model);
          if (m && !m.levels.includes(role.level)) role.level = "";
        }
      }
      changed();
      return renderMain();
    }
    const after = el.dataset.after;
    if (after === "role-id") {
      renameRole(el.dataset.old, String(v).trim());
      el.dataset.old = String(v).trim();
    } else if (after === "phase-type") {
      replacePhaseType(Number(k.split(".")[1]), el.value);
      return;
    } else if (after === "field-type") {
      const f = getPath(S.design, el.dataset.field);
      if (el.value === "object-list" && !(f.fields && f.fields.length)) f.fields = [{ name: "name", type: "text", description: "" }];
      changed();
      renderMain();
      return;
    } else if (after === "source-phase") {
      setPath(S.design, k.replace(/\.phase$/, ".field"), "");
      changed();
      renderMain();
      return;
    } else if (after === "source-kind" || after === "rerender") {
      changed();
      renderMain();
      return;
    }
    changed();
  });

  // 换阶段类型：保留 id 和阶段名，其余字段换成该类型的默认值，避免残留旧类型的键
  function replacePhaseType(i, type) {
    const old = S.design.phases[i];
    if (!old || old.type === type) return;
    S.design.phases[i] = blankPhase(type, { id: old.id, title: old.title, ref: S.design.phases[i - 1] });
    S.dirty = true;
    const y = window.scrollY;
    renderAll();
    window.scrollTo(0, y);
  }

  document.addEventListener("change", (e) => {
    if (e.target.id === "designPick") {
      const name = e.target.value;
      if (name !== S.design.name && (!S.dirty || confirm("当前设计有未保存的改动，切换将丢失。继续？"))) openDesign(name).catch((err) => toast(err.message, "err"));
    }
  });
}

init();
