// 设计 JSON → ZCode 动态工作流脚本（.dwf.ts）。
// 产物必须是能通过 CreateWorkflow 严格类型检查的纯 TS：无 import/export/declare，
// 每个 phase() 都在块首；用户文本一律经 JSON.stringify 进入字符串字面量，
// 绝不拼进模板字符串或标识符。

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(
  "break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with as implements interface let package private protected public static yield any boolean never number object string symbol undefined".split(
    " ",
  ),
);
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FIELD_TYPES = ["text", "number", "boolean", "string-list", "object-list"];
const FIELD_LABEL = { text: "文本", number: "数字", boolean: "是/否" };
const SCALAR = ["text", "number", "boolean"];
const ARG_TYPES = ["string", "number", "boolean", "json"];
const REF = /\{\{([^}]*)\}\}/g;
const MAX_ROUNDS = 20;
const DEFAULT_TIMEOUT = 300000;
// 外部模型阶段：把任务交给谷歌 Antigravity 命令行（agy）跑，工作流通过 world.run 调它
const AGY_MODEL = /^[a-z0-9][a-z0-9.-]*$/;
const AGY_MODES = ["plan", "auto", "accept-edits"];
const AGY_BIN = /^(?:[A-Za-z]:[\\/][^\r\n"*?|<>]*|[A-Za-z0-9_.-]+)$/;
// 谷歌模型角色：团队角色的 model 写成 "agy:<模型标识>" 时，它不是 ZCode 子 agent（ZCode 没有谷歌模型源），
// 而是由工作流经 Antigravity 命令行调用。用到它的阶段照常写任务、声明字段，只是产出换成 agy 的回复。
const AGY_PREFIX = "agy:";
const agySlug = (r) => (typeof r?.model === "string" && r.model.startsWith(AGY_PREFIX) ? r.model.slice(AGY_PREFIX.length) : "");
const AGY_LANE_WIDTH = 3; // 逐项处理时每批最多同时跑几个 agy（每个进程启动要 10 秒左右）
const AGY_PROMPT_MAX = 24000; // 任务经命令行参数传给 agy，Windows 命令行上限约 32K 字符，留出转义余量
// 排队运行协议：生成的脚本不能写文件，与设计器通信只有 world.run 这一条通道（cwd 是工作区根）。
// 队列执行时 agent 把 __studioQueueId 混进 args；脚本据此把逐阶段进度写给 <工作区>/.zcode/workflow-studio/runs/
// 下的快照文件，并在阶段边界轮询取消标志。字面量以 /*studio-runtime*/ 开头，自检假件靠它识别。
// 进度写入器：node -e <字面量> <queueId> <JSON 事件>——合并进 runs/<queueId>.progress.json 快照
const STUDIO_WRITER =
  '/*studio-runtime*/const fs=require("fs");const q=process.argv[1];let ev=null;try{ev=JSON.parse(process.argv[2])}catch{process.exit(0)}const d=".zcode/workflow-studio/runs",f=d+"/"+q+".progress.json";fs.mkdirSync(d,{recursive:true});let s={queueId:q,runId:null,title:"",status:"running",startedAt:0,updatedAt:0,phases:[]};try{s=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}const now=Date.now();if(!s.startedAt)s.startedAt=now;s.updatedAt=now;if(ev.runId)s.runId=ev.runId;if(ev.id==="__flow"){if(ev.title)s.title=ev.title;s.status=ev.status;for(const p of s.phases)if(p.status==="running"&&ev.status!=="running"){p.status=ev.status==="cancelled"?"cancelled":ev.status==="failed"?"failed":"done";p.endedAt=now}}else{let e=s.phases.find(x=>x.id===ev.id);if(!e){e={id:ev.id,title:ev.title,status:ev.status,round:null,batch:null,startedAt:now,endedAt:null};s.phases.push(e)}e.title=ev.title||e.title;if(ev.round!=null)e.round=ev.round;if(ev.batch!=null)e.batch=ev.batch;if(ev.status==="running"){e.startedAt=now;e.endedAt=null}else{e.status=ev.status;e.endedAt=now}}try{fs.writeFileSync(f,JSON.stringify(s))}catch{}';
// 取消轮询器：node -e <字面量> <queueId>——取消标志存在则输出 cancel
const STUDIO_POLLER =
  '/*studio-runtime*/const fs=require("fs");try{fs.statSync(".zcode/workflow-studio/runs/"+process.argv[1]+".cancel");console.log("cancel")}catch{console.log("go")}';
const REVIEW_FIELDS = [
  { name: "approved", type: "boolean", description: "只有确实找不出会导致失败的问题时才为 true" },
  { name: "feedback", type: "text", description: "不通过时给出具体、可执行的修改意见；通过时为空字符串" },
];

const isIdent = (s) => typeof s === "string" && IDENT.test(s) && !RESERVED.has(s);
const esc = (s) => JSON.stringify(String(s)).slice(1, -1);
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const cleanDoc = (s) => oneLine(s).replace(/\*\//g, "* /");

/**
 * 把 "方案：{{p1.summary}}\n下一步" 这样的模板编译成字符串拼接表达式。
 * resolve(name) 返回一段 JS 表达式（必须是字符串），不认识时返回 null。
 */
export function promptExpr(template, resolve, indent, label) {
  const lines = [];
  let cur = indent + '"';
  const atoms = String(template ?? "").split(REF); // 偶数下标是文本，奇数下标是占位符名
  for (let k = 0; k < atoms.length; k++) {
    if (k % 2 === 1) {
      const name = atoms[k].trim();
      const code = resolve(name);
      if (code === null) throw new Error(`${label}：无法解析占位符 {{${name}}}`);
      cur += '" + ' + code + ' + "';
    } else {
      const parts = atoms[k].split("\n");
      parts.forEach((seg, i) => {
        cur += esc(seg);
        if (i < parts.length - 1) {
          lines.push(cur + '\\n" +');
          cur = indent + '"';
        }
      });
    }
  }
  lines.push(cur + '"');
  // 美化：去掉结尾多余的 + ""（开头的 "" + 保留，它保证第一个操作数是字符串）
  return lines.join("\n").replace(/ \+ ""$/, "");
}

export function generate(design) {
  return new Gen(design).run();
}

class Gen {
  constructor(design) {
    this.d = design || {};
    this.errors = [];
    this.saveBlockers = [];
    this.warnings = [];
    this.phaseById = new Map();
    this.roleIds = new Set();
  }
  err(message, phaseId = null) {
    this.errors.push({ message, phaseId });
  }
  block(message) {
    this.saveBlockers.push({ message, phaseId: null });
  }
  warn(message, phaseId = null) {
    this.warnings.push({ message, phaseId });
  }

  run() {
    try {
      this.validate();
      if (this.errors.length) return this.result(null);
      return this.result(this.emit());
    } catch (e) {
      this.err("生成失败：" + (e && e.message ? e.message : String(e)));
      return this.result(null);
    }
  }

  result(script) {
    const ok = script !== null;
    const saved = ok && this.saveBlockers.length === 0 ? `/* zcode-workflow\n${this.metaYaml()}*/\n${script}\n` : null;
    return { ok, errors: this.errors, saveBlockers: this.saveBlockers, warnings: this.warnings, script: ok ? script : null, saved };
  }

  // ───────────────────────── 校验 ─────────────────────────

  validate() {
    const d = this.d;
    if (!d.name || !FILE_NAME.test(d.name)) this.block("工作流名字只能用字母、数字、点、横线和下划线，且以字母或数字开头");
    if (!oneLine(d.description)) this.block("请填写工作流描述（保存时必填）");
    if (!["project", "global"].includes(d.scope)) this.block("作用域必须是 project 或 global");

    for (const [i, r] of (d.team || []).entries()) {
      const where = `团队第 ${i + 1} 个角色`;
      if (!isIdent(r.id)) this.err(`${where}：标识只能用字母、数字、下划线，且不能是保留字（当前「${r.id}」）`);
      else if (this.roleIds.has(r.id)) this.err(`${where}：标识「${r.id}」重复`);
      else this.roleIds.add(r.id);
      if (!oneLine(r.name)) this.err(`${where}：显示名不能为空`);
      if (r.model && !/^[A-Za-z0-9_.:/-]+$/.test(r.model)) this.err(`${where}：模型标识「${r.model}」含非法字符`);
      if (r.model && r.level && !/^[A-Za-z-]+$/.test(r.level)) this.err(`${where}：推理强度只能用字母和横线`);
      const slug = agySlug(r);
      if (slug && !AGY_MODEL.test(slug)) this.err(`${where}：谷歌模型标识「${slug}」不合法`);
      if (slug && r.agyMode !== undefined && !AGY_MODES.includes(r.agyMode)) this.err(`${where}：agy 模式必须是 ${AGY_MODES.join(" / ")}`);
      const minutes = Number(r.agyTimeoutMin);
      if (slug && r.agyTimeoutMin !== undefined && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 120)) this.err(`${where}：超时必须是 1~120 分钟的整数`);
      if (slug && r.agyOnFail !== undefined && !["stop", "continue"].includes(r.agyOnFail)) this.err(`${where}：失败策略必须是 stop 或 continue`);
      if (slug && r.agyBin && !AGY_BIN.test(r.agyBin)) this.err(`${where}：agy 可执行文件路径不合法`);
    }

    for (const [i, a] of (d.args || []).entries()) {
      const where = `参数第 ${i + 1} 项`;
      if (a.name === "__studioQueueId") this.err(`${where}：__studioQueueId 是排队运行保留的参数名，请换个名字`);
      if (!isIdent(a.name)) this.err(`${where}：名字「${a.name}」不是合法标识符`);
      if (!ARG_TYPES.includes(a.type)) this.err(`${where}：类型必须是 ${ARG_TYPES.join(" / ")}`);
      if (a.type === "json" && oneLine(a.default)) {
        try {
          JSON.parse(a.default);
        } catch {
          this.block(`${where}：json 类型的默认值不是合法 JSON`);
        }
      }
    }

    if (!(d.phases || []).length) this.err("至少需要一个阶段");
    for (const [i, p] of (d.phases || []).entries()) {
      const where = `阶段 ${i + 1}「${p.title || p.type}」`;
      if (!isIdent(p.id)) this.err(`${where}：id「${p.id}」不合法`);
      else if (this.phaseById.has(p.id)) this.err(`${where}：id「${p.id}」重复`);
      else this.phaseById.set(p.id, p);
      if (!oneLine(p.title)) this.err(`${where}：阶段名不能为空`);
      if (!["task", "fanout", "loop", "gate", "external"].includes(p.type)) this.err(`${where}：未知阶段类型 ${p.type}`);
    }
    for (const p of d.phases || []) {
      const where = `阶段「${p.title || p.id}」`;
      if (p.type === "task") {
        this.checkRole(p.agent, where);
        if (!oneLine(p.task)) this.err(`${where}：任务说明不能为空`, p.id);
        this.checkFields(p.output, where, p.id);
        this.checkTemplate(p.task, p, "worker", where);
        if (agySlug(this.roleById(p.agent))) this.checkAgyTemplate(p.task, p, "worker", where);
      } else if (p.type === "fanout") {
        this.checkRole(p.agent, where);
        if (!oneLine(p.task)) this.err(`${where}：任务说明不能为空`, p.id);
        this.checkFields(p.output, where, p.id);
        this.checkSource(p, where);
        this.checkTemplate(p.task, p, "item", where);
        if (agySlug(this.roleById(p.agent))) this.checkAgyTemplate(p.task, p, "item", where);
      } else if (p.type === "loop") {
        this.checkRole(p.worker, `${where}的执行者`);
        this.checkRole(p.critic, `${where}的审查者`);
        if (p.worker && p.worker === p.critic) this.err(`${where}：执行者和审查者必须是不同角色`, p.id);
        if (!oneLine(p.workerTask)) this.err(`${where}：执行者的任务说明不能为空`, p.id);
        this.checkFields(p.output, where, p.id);
        const rounds = Number(p.rounds);
        if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS) this.err(`${where}：轮数必须是 1~${MAX_ROUNDS} 的整数`, p.id);
        this.checkTemplate(p.workerTask, p, "worker", `${where}（执行者任务）`);
        this.checkTemplate(p.criticTask, p, "critic", `${where}（审查者任务）`);
        if (agySlug(this.roleById(p.worker))) this.checkAgyTemplate(p.workerTask, p, "worker", `${where}（执行者任务）`);
        if (agySlug(this.roleById(p.critic))) this.checkAgyTemplate(p.criticTask, p, "critic", `${where}（审查者任务）`);
      } else if (p.type === "gate") {
        if (!/^[A-Za-z0-9_.:\\/-]+$/.test(p.command || "")) this.err(`${where}：命令只填一个可执行程序名（不含空格），参数填到参数列表`, p.id);
        for (const a of p.commandArgs || []) {
          if (String(a).includes("\n")) this.err(`${where}：命令参数不能换行`, p.id);
          this.checkTemplate(String(a), p, "args", `${where}（命令参数）`);
        }
        if (!Number.isFinite(Number(p.timeoutMs)) || Number(p.timeoutMs) <= 0) this.err(`${where}：超时必须是正整数（毫秒）`, p.id);
        if (!["stop", "continue"].includes(p.onFail)) this.err(`${where}：失败策略必须是 stop 或 continue`, p.id);
        if (!["full", "discard", "tail"].includes(p.outputMode)) this.err(`${where}：输出模式必须是 full / discard / tail`, p.id);
      } else if (p.type === "external") {
        if (!AGY_MODEL.test(p.model || "")) this.err(`${where}：请选择外部模型（agy 的模型标识）`, p.id);
        if (!oneLine(p.task)) this.err(`${where}：任务说明不能为空`, p.id);
        if (!AGY_MODES.includes(p.mode)) this.err(`${where}：模式必须是 ${AGY_MODES.join(" / ")}`, p.id);
        const minutes = Number(p.timeoutMin);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) this.err(`${where}：超时必须是 1~120 分钟的整数`, p.id);
        if (p.bin && !AGY_BIN.test(p.bin)) this.err(`${where}：agy 可执行文件路径不合法`, p.id);
        if (p.onFail !== undefined && !["stop", "continue"].includes(p.onFail)) this.err(`${where}：失败策略必须是 stop 或 continue`, p.id);
        // 外部模型的任务走命令行参数（Windows 上限约 32KB）。引用闸门的 stdout/stderr 会把整段日志塞进去，
        // 运行时 spawn ENAMETOOLONG。在这里拒绝，并提示改为让模型读落盘的日志文件。
        for (const m of String(p.task || "").matchAll(/\{\{\s*([A-Za-z0-9_]+)\.(stdout|stderr)\s*\}\}/g)) {
          this.err(`${where}：外部模型阶段的任务不能引用 {{${m[1]}.${m[2]}}}（命令行有 32KB 上限，运行时会 ENAMETOOLONG）。把日志写到文件，在任务里写文件路径让模型自己读。`, p.id);
        }
        this.checkFields(p.output, where, p.id);
        this.checkTemplate(p.task, p, "worker", where);
      }
    }
    this.warnAgy();
  }

  // 外部角色与 agy-bridge 模型的提醒：逐项处理很慢；审查整份产出时提示词可能过长；非只读模式不受 ZCode 的确认机制约束；
  // 走模型选择器（agy-bridge/*）的角色不执行 ZCode 工具调用（submit_result），结构化输出或循环审查会在运行期失败
  warnAgy() {
    const d = this.d;
    const isBridge = (r) => typeof r?.model === "string" && r.model.startsWith("agy-bridge/");
    for (const p of d.phases || []) {
      if (p.type === "fanout" && agySlug(this.roleById(p.agent))) this.warn(`「${p.title}」由谷歌模型逐项处理：每一项都是一次 agy 调用（每批最多 ${AGY_LANE_WIDTH} 个同时跑），项数多时较慢`, p.id);
      if (p.type === "loop" && agySlug(this.roleById(p.critic)) && String(p.criticTask || "").includes("{{draft}}")) this.warn(`「${p.title}」的审查者是谷歌模型：{{draft}} 很长时提示词会超过命令行上限（约 ${AGY_PROMPT_MAX} 字符），运行时会报「提示词过长」`, p.id);
      const typed = (p.output?.fields || []).length > 0;
      if (p.type === "loop") {
        const critic = this.roleById(p.critic);
        if (isBridge(critic)) this.warn(`「${p.title}」的审查者用了 ${critic.model}：agy-bridge 模型不执行 ZCode 工具调用（submit_result），结构化循环审查会在运行期失败；请改选谷歌模型（agy:…）或 ZCode 原生模型`, p.id);
        const worker = this.roleById(p.worker);
        if (typed && isBridge(worker)) this.warn(`「${p.title}」的执行者用了 ${worker.model} 并声明了产出字段：agy-bridge 模型不调 submit_result，运行期会失败；请改选谷歌模型（agy:…）、改回自由文本，或换 ZCode 原生模型`, p.id);
      } else if ((p.type === "task" || p.type === "fanout") && typed) {
        const ag = this.roleById(p.agent);
        if (isBridge(ag)) this.warn(`「${p.title}」的角色用了 ${ag.model} 并声明了产出字段：agy-bridge 模型不调 submit_result，运行期会失败；请改选谷歌模型（agy:…）、改回自由文本，或换 ZCode 原生模型`, p.id);
      }
    }
    for (const r of d.team || []) {
      if (agySlug(r) && (r.agyMode || "plan") !== "plan") this.warn(`角色「${r.name}」以 ${r.agyMode} 模式调用 agy：它能改工作区文件、执行命令，且不受 ZCode 确认机制约束`);
      if (typeof r.model === "string" && r.model.startsWith("agy-bridge/gemini-pro-orchestrator") && r.level && r.level !== "enabled") {
        this.warn(`角色「${r.name}」的 Orchestrator 模型在 ZCode 注册表里只支持 enabled 推理强度（当前为「${r.level}」），提交时会被拒；请清空推理强度或改为 enabled`);
      }
    }
  }

  roleById(id) {
    return (this.d.team || []).find((r) => r.id === id);
  }

  // 这个阶段用到的外部角色（谷歌模型）
  phaseAgyRoles(p) {
    const ids = p.type === "task" || p.type === "fanout" ? [p.agent] : p.type === "loop" ? [p.worker, p.critic] : [];
    return ids.filter((id) => agySlug(this.roleById(id)));
  }

  // 外部模型的任务走命令行参数（Windows 上限约 32KB），不能把闸门的整段日志塞进去
  checkAgyTemplate(template, p, kind, where) {
    for (const m of String(template || "").matchAll(REF)) {
      const ref = m[1].trim();
      if (/\.(stdout|stderr)$/.test(ref) && this.resolveRef(ref, p, kind) !== null) this.err(`${where}：这个阶段的角色是谷歌模型（agy），任务里不能引用 {{${ref}}}（命令行有 32KB 上限，运行时会失败）。把日志写到文件，在任务里写文件路径让模型自己读。`, p.id);
    }
  }

  checkRole(id, where) {
    if (!id) return this.err(`${where}：没有指定角色`);
    if (!this.roleIds.has(id)) this.err(`${where}：角色「${id}」不在团队里`);
  }

  checkFields(output, where, phaseId) {
    const seen = new Set();
    for (const f of output?.fields || []) {
      if (!isIdent(f.name)) return this.err(`${where}：字段名「${f.name}」不合法（字母/数字/下划线，不能是保留字）`, phaseId);
      if (seen.has(f.name)) this.err(`${where}：字段名「${f.name}」重复`, phaseId);
      seen.add(f.name);
      if (!FIELD_TYPES.includes(f.type)) this.err(`${where}：字段「${f.name}」类型未知`, phaseId);
      if (f.type === "object-list") {
        if (!(f.fields || []).length) this.err(`${where}：对象列表「${f.name}」至少要有一个子字段`, phaseId);
        this.checkFields({ fields: f.fields }, `${where}的「${f.name}」`, phaseId);
      }
    }
  }

  // 阶段产出的形态：string（自由文本）| typed（有字段）| strlist / objlist（扇出）| gate（命令）
  outputKind(p) {
    if (p.type === "gate") return "gate";
    const typed = (p.output?.fields || []).length > 0;
    if (p.type === "fanout") return typed ? "objlist" : "strlist";
    return typed ? "typed" : "string";
  }

  findField(p, name) {
    return (p.output?.fields || []).find((f) => f.name === name);
  }

  // 扇出阶段每个条目的类型：string 或 object
  sourceItemKind(p) {
    const s = p.source || {};
    if (s.kind !== "field") return "string";
    if (!s.field) return "string";
    const f = this.findField(this.phaseById.get(s.phase), s.field);
    return f && f.type === "object-list" ? "object" : "string";
  }

  /** 占位符名 → 表达式；不认识返回 null。kind: worker | critic | item | args */
  resolveRef(ref, p, kind) {
    let m;
    if (ref === "index") return kind === "item" ? `String(i_${p.id})` : null;
    // {{notes}}：上游所有 agent 留言的通知渠道。每个产出阶段如果声明了 note 字段，会自动汇入，
    // 后面的 agent 在任务开头就能看到上游给他人的提醒（发现的问题、改错过的文件、没做的事）。
    if (ref === "notes") {
      const notes = this.d.phases.filter((x) => this.d.phases.indexOf(x) < this.d.phases.indexOf(p) && this.outputKind(x) === "typed" && this.findField(x, "note"));
      if (!notes.length) return JSON.stringify("（上游暂无留言）");
      return `[${notes.map((x) => `${JSON.stringify(`【${x.title} 留言】`)} + String(out_${x.id}.note)`).join(', "\\n", ')}].join("")`;
    }
    if (ref === "item") {
      if (kind !== "item") return null;
      return this.sourceItemKind(p) === "object" ? `JSON.stringify(item_${p.id})` : `item_${p.id}`;
    }
    if (ref === "round") return kind === "worker" || kind === "critic" ? `String(round_${p.id})` : null;
    if (ref === "feedback") return kind === "worker" ? `feedback_${p.id}` : null;
    if (ref === "draft") return kind === "critic" ? `JSON.stringify(out_${p.id})` : null;
    if ((m = /^args\.([A-Za-z0-9_]+)$/.exec(ref))) {
      const a = (this.d.args || []).find((x) => x.name === m[1]);
      if (!a) return null;
      return a.type === "number" ? `String(arg_${a.name})` : `arg_${a.name}`;
    }
    if ((m = /^([A-Za-z0-9_]+)(?:\.([A-Za-z0-9_]+))?$/.exec(ref))) {
      const target = this.phaseById.get(m[1]);
      if (!target) return null;
      if (this.d.phases.indexOf(target) >= this.d.phases.indexOf(p)) return null; // 只能引用更早的阶段
      const k = this.outputKind(target);
      const v = `out_${target.id}`;
      if (!m[2]) return k === "string" ? v : `JSON.stringify(${v})`;
      if (k === "gate") {
        if (m[2] === "exitCode") return `String(${v}.exitCode)`;
        return m[2] === "stdout" || m[2] === "stderr" ? `${v}.${m[2]}` : null;
      }
      if (k !== "typed") return null; // 列表产出只能整体引用
      const f = this.findField(target, m[2]);
      if (!f) return null;
      return f.type === "text" ? `${v}.${f.name}` : `JSON.stringify(${v}.${f.name})`;
    }
    return null;
  }

  checkTemplate(template, p, kind, where) {
    for (const m of String(template || "").matchAll(REF)) {
      const ref = m[1].trim();
      if (this.resolveRef(ref, p, kind) === null) this.err(`${where}：占位符 {{${ref}}} 用不了（检查名字，以及是不是引用了后面的阶段）`, p.id);
    }
  }

  checkSource(p, where) {
    const s = p.source || {};
    if (s.kind === "field") {
      const target = this.phaseById.get(s.phase);
      if (!target) return this.err(`${where}：列表来源的阶段不存在`, p.id);
      if (this.d.phases.indexOf(target) >= this.d.phases.indexOf(p)) return this.err(`${where}：列表来源必须是更早的阶段`, p.id);
      const k = this.outputKind(target);
      if (!s.field) {
        if (k !== "strlist") return this.err(`${where}：阶段「${target.title}」的产出不是字符串列表，请改选它的某个列表字段`, p.id);
      } else {
        const f = this.findField(target, s.field);
        if (!f) return this.err(`${where}：阶段「${target.title}」没有字段「${s.field}」`, p.id);
        if (!["string-list", "object-list"].includes(f.type)) return this.err(`${where}：字段「${s.field}」不是列表`, p.id);
      }
    } else if (s.kind === "glob") {
      if (!oneLine(s.pattern)) this.err(`${where}：文件匹配模式不能为空`, p.id);
      this.checkTemplate(s.pattern, p, "args", `${where}（文件模式）`);
    } else if (s.kind === "gitChanged") {
      this.checkTemplate(s.base, p, "args", `${where}（对比基线）`);
    } else this.err(`${where}：未知的列表来源 ${s.kind}`, p.id);
  }

  // ───────────────────────── 元数据 ─────────────────────────

  metaYaml() {
    const d = this.d;
    const L = [`description: ${JSON.stringify(oneLine(d.description))}`];
    if (oneLine(d.whenToUse)) L.push(`whenToUse: ${JSON.stringify(oneLine(d.whenToUse))}`);
    // 队列支持块（脚本正文）恒定读 args.__studioQueueId，头里必须一并声明；
    // 否则 CreateWorkflow 的 saved 参数校验会把排队附加的 __studioQueueId 当未知参数拒掉。
    // 设计本身不允许声明这个保留名（validate 里会报错），这里由生成器固定追加。
    const args = [
      ...(d.args || []),
      { name: "__studioQueueId", type: "string", description: "队列执行内部字段：进度上报与取消感知用，排队运行时由会话附加", required: false, default: "" },
    ];
    L.push("args:");
    for (const a of args) {
      L.push(`  ${a.name}:`, `    type: ${a.type}`);
      if (oneLine(a.description)) L.push(`    description: ${JSON.stringify(oneLine(a.description))}`);
      if (a.required) L.push("    required: true");
      const def = String(a.default ?? "");
      if (def.trim()) {
        const v =
          a.type === "number" ? String(Number(def)) : a.type === "boolean" ? (def === "true" ? "true" : "false") : a.type === "json" ? JSON.stringify(JSON.parse(def)) : JSON.stringify(def);
        L.push(`    default: ${v}`);
      }
    }
    return L.join("\n") + "\n";
  }

  // ───────────────────────── 类型 ─────────────────────────

  itemName(path) {
    return "Item_" + path.join("_");
  }
  fieldTsType(f, path) {
    switch (f.type) {
      case "number":
        return "number";
      case "boolean":
        return "boolean";
      case "string-list":
        return "string[]";
      case "object-list":
        return `${this.itemName(path)}[]`;
      default:
        return "string";
    }
  }
  emitInterface(name, doc, fields, path, L) {
    L.push(`/** ${cleanDoc(doc)} */`, `interface ${name} {`);
    for (const f of fields) {
      if (oneLine(f.description)) L.push(`  /** ${cleanDoc(f.description)} */`);
      L.push(`  ${f.name}: ${this.fieldTsType(f, [...path, f.name])};`);
    }
    L.push("}", "");
    for (const f of fields) if (f.type === "object-list") this.emitInterface(this.itemName([...path, f.name]), `${doc} · ${f.name}`, f.fields, [...path, f.name], L);
  }

  // ───────────────────────── 生成 ─────────────────────────

  emit() {
    const d = this.d;
    const L = [];
    const singles = new Set();
    const fanRoles = new Set();
    for (const p of d.phases) {
      if (p.type === "task") singles.add(p.agent);
      else if (p.type === "fanout") fanRoles.add(p.agent);
      else if (p.type === "loop") {
        singles.add(p.worker);
        singles.add(p.critic);
      }
    }
    const role = (id) => d.team.find((r) => r.id === id);
    const allRoles = [...new Set([...singles, ...fanRoles])].filter((id) => role(id));

    L.push(`// 工作流：${d.title || d.name}`);
    L.push("// 由 workflow-studio 生成。改模型只动 MODELS 表，改职责只动 PERSONA 表，改步骤动对应阶段的段落。", "");

    for (const p of d.phases) {
      if ((p.output?.fields || []).length) this.emitInterface(`Out_${p.id}`, `「${p.title}」的产出`, p.output.fields, [p.id], L);
      if (p.type === "loop") {
        L.push(`/** 「${p.criticTitle || `${p.title}（复核）`}」的裁定 */`, `interface Review_${p.id} {`);
        L.push("  /** 只有确实找不出会导致失败的问题时才为 true */", "  approved: boolean;");
        L.push("  /** 不通过时给出具体、可执行的修改意见；通过时为空字符串 */", "  feedback: string;", "}", "");
      }
    }

    const zcodeRoles = allRoles.filter((id) => !agySlug(role(id)));
    const agyRoles = allRoles.filter((id) => agySlug(role(id)));

    // 外部模型共用的解析函数（外部阶段和外部角色都用它），以及各阶段自己的产出检查函数
    if (d.phases.some((p) => p.type === "external" || this.phaseAgyRoles(p).length)) {
      L.push("/** 外部模型（agy --output-format json）一次调用的结果 */", "interface AgyResult {");
      L.push("  status: string;", "  response: string;", "  structured_output?: unknown;", "  usage?: { total_tokens?: number };", "}", "");
      L.push("/** agy 的 stdout 里第一个 { 到最后一个 } 之间是结果 JSON */", "function parseAgy(stdout: string): AgyResult {");
      L.push('  const start = stdout.indexOf("{");', '  const end = stdout.lastIndexOf("}");');
      L.push('  if (start < 0 || end < start) throw new Error("agy 没有输出 JSON");');
      L.push("  return JSON.parse(stdout.slice(start, end + 1)) as AgyResult;", "}", "");
      for (const p of d.phases) {
        if (p.type === "external") {
          if ((p.output?.fields || []).length) this.emitCheck(p, L);
        } else if (this.phaseAgyRoles(p).length) {
          // 产出由外部角色给出时才有运行期检查；循环阶段只有执行者是外部角色时才检查它的产出
          const producer = this.phaseAgyRoles(p).some((id) => p.type !== "loop" || id === p.worker);
          if (producer && (p.output?.fields || []).length) this.emitCheck(p, L);
          if (p.type === "loop" && this.phaseAgyRoles(p).includes(p.critic)) this.emitReviewCheck(p, L);
        }
      }
    }

    L.push("// ── 团队：角色 → 模型与职责 ─────────────────────────────");
    const modeled = zcodeRoles.filter((id) => role(id).model);
    if (modeled.length) {
      L.push("const MODELS = {");
      for (const id of modeled) {
        const r = role(id);
        L.push(`  ${id}: model(${JSON.stringify(r.model + (r.level ? "$" + r.level : ""))}),`);
      }
      L.push("};");
    }
    if (zcodeRoles.length) {
      // 通用升级授权：拼在每个角色人设之后。子 agent 默认不知道可以向主 agent 发询问，
      // 遇到需要用户取舍的决策时会闷头纠结或擅自决定；明确告诉它什么时候该问。
      const ESCALATION = "\n\n【何时必须发询问而不是自己猜】遇到以下任一种情况，立即向主 agent 发询问（主 agent 会转问用户并把答复带回给你），不要自己闷头纠结、也不要擅自决定：① 需要用户做取舍的决策——比如「可以缺某个资源吗」「要不要排除某个目录」「改动会不会影响别人的功能」；② 两种修法都说得通、但后果不同；③ 你被卡住超过 10 分钟没有进展；④ 指令之间有矛盾，或任务在当前条件下不可能完成。发询问时把问题说清楚：现在发现了什么、有哪几个选项、每个选项的后果、你建议哪个。纯技术判断（比如哪个文件哪一行导致编译错误）不需要问，自己查日志定。\n\n【和其他 agent 的留言渠道】你的产出里如果有 note 字段，它是写给下游 agent 和主 agent 看的留言，会自动出现在后面每个阶段的任务开头。不要只写「做完了」——把你发现的、别人需要知道的事写进去：① 你改了哪些文件、哪些没改；② 你发现上游做错或漏做的（比如改错了文件、路径不对、排除规则没生效）；③ 你没做或没法做的、需要别人接手的；④ 需要用户拍板的事。写得具体（文件路径、行号、证据），下游能直接用。任务开头的「来自上游的留言」要先读，里面可能有给你的提醒。";
      L.push("const PERSONA = {");
      for (const id of zcodeRoles) {
        const r = role(id);
        const parts = [];
        if (oneLine(r.system)) parts.push(`system: ${JSON.stringify(r.system + ESCALATION)}`);
        if (r.model) parts.push(`model: MODELS.${id}`);
        L.push(`  ${id}: { ${parts.join(", ")} },`);
      }
      L.push("};");
    }
    for (const a of d.args || []) {
      // AmendWorkflow 续跑时不转发原 CreateWorkflow 的 args：对声明了默认值的参数兜底，避免变成 "undefined" 或 NaN
      const def = String(a.default ?? "").trim();
      if (a.type === "number") {
        L.push(
          def !== "" && Number.isFinite(Number(def))
            ? `const arg_${a.name} = args.${a.name} === undefined || args.${a.name} === "" ? ${Number(def)} : Number(args.${a.name});`
            : `const arg_${a.name} = Number(args.${a.name});`,
        );
      } else if (a.type === "json") {
        let fallback = "";
        if (def !== "") {
          try {
            fallback = JSON.stringify(JSON.parse(def));
          } catch {
            fallback = String(a.default);
          }
        }
        L.push(`const arg_${a.name} = args.${a.name} === undefined ? ${JSON.stringify(fallback)} : typeof args.${a.name} === "string" ? args.${a.name} : JSON.stringify(args.${a.name});`);
      } else {
        const fallback = def !== "" ? (a.type === "boolean" ? (def === "true" ? "true" : "false") : String(a.default)) : "";
        L.push(`const arg_${a.name} = args.${a.name} === undefined ? ${JSON.stringify(fallback)} : String(args.${a.name});`);
      }
    }
    for (const id of singles) if (!agySlug(role(id))) L.push(`const ag_${id} = agent(${JSON.stringify(role(id).name)}, PERSONA.${id});`);
    if (agyRoles.length) this.emitAgyRoles(agyRoles, L);
    this.emitStudioRuntime(L);
    L.push("");

    for (const p of d.phases) this.emitPhase(p, L);
    this.emitReport(L);
    return L.join("\n");
  }

  pushAsk(L, indent, head, p, task, kind) {
    const T = (p.output?.fields || []).length ? `<Out_${p.id}>` : "";
    // 自动注入上游留言：后面所有 agent 在任务开头都能看到上游给他人留的提醒，不用手动写 {{notes}}
    const upstreamNotes = this.d.phases.filter((x) => this.d.phases.indexOf(x) < this.d.phases.indexOf(p) && this.outputKind(x) === "typed" && this.findField(x, "note"));
    // 留言必须走 {{notes}} 占位符由 promptExpr 拼接成代码；此前直接内联 `" + expr + "` 文本，
    // 引号被 esc 成字面量，agent 收到的是 JS 源码而不是留言内容。
    const notesPrefix = upstreamNotes.length
      ? `【来自上游 agent 的留言——开始前先读，可能有给你的提醒】\n{{notes}}\n\n【你的任务】\n`
      : "";
    L.push(`${indent}${head}.ask${T}(`);
    L.push(promptExpr(notesPrefix + task, (ref) => this.resolveRef(ref, p, kind), `${indent}  `, `阶段「${p.title}」`));
    L.push(`${indent});`);
  }

  // ── 外部模型（agy）相关 ──

  // 字段声明 → JSON Schema，交给 agy 的 --json-schema 强制结构化输出
  jsonSchema(fields) {
    const properties = {};
    for (const f of fields) properties[f.name] = this.fieldSchema(f);
    return { type: "object", properties, required: fields.map((f) => f.name) };
  }
  fieldSchema(f) {
    const base = oneLine(f.description) ? { description: oneLine(f.description) } : {};
    switch (f.type) {
      case "number":
        return { type: "number", ...base };
      case "boolean":
        return { type: "boolean", ...base };
      case "string-list":
        return { type: "array", items: { type: "string" }, ...base };
      case "object-list":
        return { type: "array", items: this.jsonSchema(f.fields), ...base };
      default:
        return { type: "string", ...base };
    }
  }

  // 给模型看的字段清单："note（一句话说明）、items（要点；每项含 title、score）"
  fieldList(fields) {
    return fields
      .map((f) => {
        const desc = oneLine(f.description);
        if (f.type === "object-list") return `${f.name}（${desc ? desc + "；" : ""}每项含 ${f.fields.map((sf) => sf.name).join("、")}）`;
        return desc ? `${f.name}（${desc}）` : f.name;
      })
      .join("、");
  }

  // 外部模型的产出不在编译期受检，生成一个运行期检查函数
  emitCheck(p, L) {
    L.push(`/** 检查外部模型的产出是否符合 Out_${p.id}；不符合时返回第一条问题 */`);
    L.push(`function check_${p.id}(v: unknown): string | null {`);
    L.push('  if (typeof v !== "object" || v === null) return "产出不是对象";');
    L.push("  const o = v as Record<string, unknown>;");
    this.emitFieldChecks(p.output.fields, "o", [p.id], L, "  ");
    L.push("  return null;", "}", "");
  }
  emitFieldChecks(fields, obj, path, L, indent) {
    for (const f of fields) {
      const expr = `${obj}.${f.name}`;
      const label = [...path.slice(1), f.name].join(".");
      if (SCALAR.includes(f.type)) {
        L.push(`${indent}if (typeof ${expr} !== "${this.fieldTsType(f, path)}") return ${JSON.stringify(`${label} 应为${FIELD_LABEL[f.type]}`)};`);
      } else if (f.type === "string-list") {
        L.push(`${indent}if (!Array.isArray(${expr}) || ${expr}.some((x) => typeof x !== "string")) return ${JSON.stringify(`${label} 应为文本列表`)};`);
      } else {
        const it = `it_${path.join("_")}_${f.name}`;
        const io = `io_${path.join("_")}_${f.name}`;
        L.push(`${indent}if (!Array.isArray(${expr})) return ${JSON.stringify(`${label} 应为列表`)};`);
        L.push(`${indent}for (const ${it} of ${expr}) {`);
        L.push(`${indent}  if (typeof ${it} !== "object" || ${it} === null) return ${JSON.stringify(`${label} 的条目应为对象`)};`);
        L.push(`${indent}  const ${io} = ${it} as Record<string, unknown>;`);
        this.emitFieldChecks(f.fields, io, [...path, f.name], L, `${indent}  `);
        L.push(`${indent}}`);
      }
    }
  }

  // 提前终止：出一份带上下文的报告，然后 return
  emitEarlyStop(L, title, intro, sections, ind = "  ") {
    L.push(`${ind}const early = [`);
    L.push(`${ind}  ${JSON.stringify("# " + title)},`, `${ind}"",`);
    for (const line of intro) L.push(`${ind}  ${line},`, `${ind}"",`);
    for (const [head, expr] of sections) L.push(`${ind}  ${JSON.stringify(`## ${head}`)},`, `${ind}"\`\`\`",`, `${ind}  ${expr},`, `${ind}"\`\`\`",`);
    L.push(`${ind}].join("\\n");`);
    L.push(`${ind}await artifact.markdown("report", early, { title: ${JSON.stringify(title)}, primary: true });`);
    L.push(`${ind}await __studio_progress({ id: "__flow", title: __studio_title, status: "failed" });`);
  }

  // ── 排队运行支持：进度上报与取消 ──
  // 队列执行时 agent 把 __studioQueueId 混进 args；脚本靠它向设计器的进度快照发事件，
  // 并在每个阶段边界轮询取消标志。手工直接运行同一工作流时这些函数全部空转（不产生任何 world.run）。

  emitStudioRuntime(L) {
    L.push("// ── 排队运行支持：进度上报与取消。只有 args 带了 __studioQueueId（且非 Amend 续跑回放）才真正发调用 ──");
    L.push(`const __studio_q = run.resumedFrom === undefined && typeof args.__studioQueueId === "string" ? args.__studioQueueId : "";`);
    L.push(`const __studio_title = ${JSON.stringify(this.d.title || this.d.name)};`);
    L.push(`const __studio_writer = ${JSON.stringify(STUDIO_WRITER)};`);
    L.push(`const __studio_poller = ${JSON.stringify(STUDIO_POLLER)};`);
    L.push("interface __studio_Ev { id: string; title: string; status: string; round?: number; batch?: number; runId?: string }");
    L.push("/** 进度事件 → <工作区>/.zcode/workflow-studio/runs/<队列项>.progress.json；失败不影响流程 */");
    L.push("async function __studio_progress(ev: __studio_Ev): Promise<void> {");
    L.push('  if (__studio_q === "") return;');
    L.push("  try {");
    L.push('    await world.run("node", ["-e", __studio_writer, __studio_q, JSON.stringify(ev)]);');
    L.push("  } catch {}");
    L.push("}");
    L.push("/** 用户在设计器网页点了取消：读取消标志。只在阶段边界调用。 */");
    L.push("async function __studio_cancelled(): Promise<boolean> {");
    L.push('  if (__studio_q === "") return false;');
    L.push("  try {");
    L.push('    const r = await world.run("node", ["-e", __studio_poller, __studio_q]);');
    L.push('    return r.stdout.trim() === "cancel";');
    L.push("  } catch {}");
    L.push("  return false;");
    L.push("}");
    L.push("/** 取消收尾：记取消事件、把各阶段状态写进一份报告。调用方随后 return。 */");
    L.push("async function __studio_cancelReport(phase: string): Promise<void> {");
    L.push('  await __studio_progress({ id: "__flow", title: phase, status: "cancelled" });');
    L.push('  let phases = "（进度不可读）";');
    L.push("  try {");
    L.push('    const snap = JSON.parse(await files.read(".zcode/workflow-studio/runs/" + __studio_q + ".progress.json")) as { phases?: Array<{ id?: string; title?: string; status?: string }> };');
    L.push('    phases = (snap.phases ?? []).map((x) => "- " + (x.title ?? x.id) + "：" + (x.status ?? "?")).join("\\n");');
    L.push("  } catch {}");
    L.push('  const md = ["# " + __studio_title + "：已取消", "", "用户在运行过程中取消了这次执行，取消位置：「" + phase + "」。", "", "## 各阶段状态", "", phases].join("\\n");');
    L.push('  await artifact.markdown("report", md, { title: __studio_title + "：已取消", primary: true });');
    L.push("}");
    L.push(`await __studio_progress({ id: "__flow", title: __studio_title, status: "running", runId: run.id });`);
    L.push("");
  }

  /** 阶段边界的取消检查：命中就出取消报告并结束这次运行。 */
  studioCancelCheck(L, ind, phaseTitle, extra = "") {
    L.push(`${ind}if (await __studio_cancelled()) {`);
    L.push(`${ind}  await __studio_cancelReport(${JSON.stringify(phaseTitle)});`);
    L.push(`${ind}  return { status: "cancelled", phase: ${JSON.stringify(phaseTitle)}${extra ? `, ${extra}` : ""} };`);
    L.push(`${ind}}`);
  }

  /** 一个阶段（或批次）的进度事件。 */
  studioEvent(L, ind, phaseId, phaseTitle, status, fields = "") {
    const extra = fields ? `, ${fields}` : "";
    L.push(`${ind}await __studio_progress({ id: ${JSON.stringify(phaseId)}, title: ${JSON.stringify(phaseTitle)}, status: ${JSON.stringify(status)}${extra} });`);
  }

  // ── 外部角色：团队里选了谷歌模型的角色，经 Antigravity 命令行（agy）调用 ──

  // 某个外部角色依次尝试的模型：首选在前，fallbackModels 依次在后
  agyCandidates(r) {
    const slug = agySlug(r);
    const rest = (Array.isArray(r.fallbackModels) ? r.fallbackModels : []).map((m) => String(m || "").replace(/^agy:/, "")).filter((m) => m && m !== slug && AGY_MODEL.test(m));
    return [slug, ...rest];
  }

  // AGY_ROLES 表：改模型、模式、职责都只动这里
  emitAgyRoles(agyRoles, L) {
    L.push("// ── 外部角色：谷歌模型，经 Antigravity 命令行（agy）调用，不是 ZCode 子 agent ──");
    L.push("// 改模型只动 models（第一个是首选，调用失败时依次换后面的）；改权限只动 mode；改职责只动 system。", "");
    L.push("const AGY_ROLES = {");
    for (const id of agyRoles) {
      const r = this.roleById(id);
      L.push(`  /** ${cleanDoc(r.name)} */`, `  ${id}: {`);
      L.push("    /** 依次尝试的模型标识（agy models 列出的名字） */");
      L.push(`    models: ${JSON.stringify(this.agyCandidates(r))},`);
      L.push("    /** plan 只读；auto 能改文件、执行命令 */");
      L.push(`    mode: ${JSON.stringify(r.agyMode || "plan")},`);
      L.push("    /** 单次调用最多等多少分钟 */");
      L.push(`    timeoutMin: ${Number(r.agyTimeoutMin) || 20},`);
      L.push("    /** 这个角色的职责、判断标准和禁区 */");
      L.push(`    system: ${JSON.stringify(r.system || "")},`);
      L.push("  },");
    }
    L.push("};");
    L.push("// plan 模式下 agy 默认会把任务当成「要规划的事」，先说清楚要的是结果");
    L.push(`const AGY_PLAN_PREFIX = ${JSON.stringify("直接完成下面的任务并给出结果：只读，不要制定实施计划，也不要创建或修改任何文件。\n\n")};`);
    L.push(`const AGY_DO_PREFIX = ${JSON.stringify("直接完成下面的任务并给出结果，不要先制定实施计划。\n\n")};`, "");
  }

  // --json-schema 的实参：字段声明 → JSON 文本 → 字符串字面量
  schemaArg(fields) {
    return JSON.stringify(JSON.stringify(this.jsonSchema(fields)));
  }

  // 外部审查者的裁定不在编译期受检：生成一个运行期检查函数
  emitReviewCheck(p, L) {
    L.push(`/** 检查外部审查者的裁定是否符合 Review_${p.id}；不符合时返回第一条问题 */`);
    L.push(`function checkReview_${p.id}(v: unknown): string | null {`);
    L.push('  if (typeof v !== "object" || v === null) return "产出不是对象";');
    L.push("  const o = v as Record<string, unknown>;");
    this.emitFieldChecks(REVIEW_FIELDS, "o", [p.id], L, "  ");
    L.push("  return null;", "}", "");
  }

  // 外部角色一次调用的提示词：【角色】人设 + 模式引导语 + 上游留言 + 任务 + 字段清单
  agyPromptExpr(r, p, kind, task, fields, indent) {
    const head = oneLine(r.system) ? `【角色】${r.name}\n${r.system}\n\n` : `【角色】${r.name}\n\n`;
    const notes = this.d.phases.filter((x) => this.d.phases.indexOf(x) < this.d.phases.indexOf(p) && this.outputKind(x) === "typed" && this.findField(x, "note"));
    const suffix = fields?.length ? `\n\n把结果整理成 JSON 对象，只包含这些字段：${this.fieldList(fields)}。JSON 之外不要再写别的内容。` : "";
    const template = "{{__agy_head__}}【任务】\n{{__agy_prefix__}}" + (notes.length ? "【来自上游的留言——开始前先读，可能有给你的提醒】\n{{notes}}\n\n" : "") + String(task ?? "") + suffix;
    return promptExpr(
      template,
      (ref) => {
        if (ref === "__agy_head__") return JSON.stringify(head);
        if (ref === "__agy_prefix__") return `(AGY_ROLES.${r.id}.mode === "plan" ? AGY_PLAN_PREFIX : AGY_DO_PREFIX)`;
        if (ref === "index" && kind === "item") return `String(start_${p.id} + j_${p.id})`;
        return this.resolveRef(ref, p, kind);
      },
      indent,
      `阶段「${p.title}」`,
    );
  }

  // 在当前阶段块里内联一次 agy 调用：依次试 AGY_ROLES.<角色>.models 里的模型，成功即停。
  // 调用之后：agy_<v> 是最后一次的结果；problem_<v> 为 null 表示成功，否则是第一条问题。
  // schema 是 --json-schema 的实参（null 表示要自由文本），checkFn 是对应的运行期检查函数。
  pushAgyCall(L, ind, v, r, prompt, schema, checkFn, tokens, what) {
    const R = `AGY_ROLES.${r.id}`;
    L.push(`${ind}let problem_${v}: string | null = ${prompt}.length > ${AGY_PROMPT_MAX} ? ${JSON.stringify(`提示词过长（上限约 ${AGY_PROMPT_MAX} 字符）：命令行放不下。让这个角色改为读取落盘的文件，或缩短上游产出。`)} + "（当前 " + ${prompt}.length + " 字符）" : null;`);
    L.push(`${ind}let raw_${v}: WorldRunResult = { exitCode: -1, stdout: "", stderr: "" };`);
    L.push(`${ind}let agy_${v}: AgyResult = { status: "NOT_RUN", response: "" };`);
    L.push(`${ind}for (const m_${v} of ${R}.models) {`);
    L.push(`${ind}  if (problem_${v} !== null) break;`);
    L.push(`${ind}  try {`);
    L.push(`${ind}    raw_${v} = await world.run(${JSON.stringify(r.agyBin || "agy")}, [`);
    L.push(`${ind}      "--print",`);
    L.push(`${ind}      ${prompt},`);
    L.push(`${ind}      "--model", m_${v},`);
    L.push(`${ind}      "--mode", ${R}.mode,`);
    L.push(`${ind}      "--output-format", "json",`);
    if (schema) L.push(`${ind}      "--json-schema", ${schema},`);
    L.push(`${ind}      "--print-timeout", ${R}.timeoutMin + "m",`);
    L.push(`${ind}    ], { timeoutMs: (${R}.timeoutMin + 1) * 60 * 1000 });`);
    L.push(`${ind}  } catch (e) {`);
    L.push(`${ind}    // agy 没装、找不到、超时：world.run 会直接抛出。接住它，走下面的失败策略`);
    L.push(`${ind}    raw_${v} = { exitCode: -1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };`);
    L.push(`${ind}  }`);
    L.push(`${ind}  try {`);
    L.push(`${ind}    agy_${v} = parseAgy(raw_${v}.stdout);`);
    L.push(`${ind}  } catch {`);
    L.push(`${ind}    agy_${v} = { status: "NO_JSON", response: raw_${v}.stdout.slice(0, 4000) };`);
    L.push(`${ind}  }`);
    L.push(`${ind}  ${tokens} += agy_${v}.usage?.total_tokens ?? 0;`);
    L.push(`${ind}  if (raw_${v}.exitCode === 0 && agy_${v}.status === "SUCCESS"${schema ? ` && typeof agy_${v}.structured_output === "object" && agy_${v}.structured_output !== null` : ""}) break;`);
    L.push(`${ind}  log(${JSON.stringify(`⚠️ ${what}：模型 `)} + m_${v} + ${JSON.stringify(" 调用失败（退出码 ")} + raw_${v}.exitCode + ${JSON.stringify("，状态 ")} + agy_${v}.status + ${JSON.stringify("）；agy 回复摘要：")} + String(agy_${v}.response).slice(0, 200) + (raw_${v}.stderr === "" ? "" : ${JSON.stringify("；stderr：")} + raw_${v}.stderr.slice(0, 200)));`);
    L.push(`${ind}}`);
    L.push(`${ind}if (problem_${v} === null) {`);
    L.push(`${ind}  if (raw_${v}.exitCode !== 0 || agy_${v}.status !== "SUCCESS") problem_${v} = "agy 调用失败（退出码 " + raw_${v}.exitCode + "，状态 " + agy_${v}.status + "）：" + raw_${v}.stderr.slice(0, 400);`);
    // agy 说自己成功却什么都没给：多半是无头模式下它要用的权限被自动拒绝（比如 Windows 10 上 auto 模式不可用）。把 agy 的说明带上
    const why = `(raw_${v}.stderr === "" ? "" : "。agy 的说明：" + raw_${v}.stderr.slice(0, 300))`;
    if (schema) {
      L.push(`${ind}  else if (typeof agy_${v}.structured_output !== "object" || agy_${v}.structured_output === null) problem_${v} = "模型没有按 JSON schema 给出产出" + ${why};`);
      L.push(`${ind}  else problem_${v} = ${checkFn}(agy_${v}.structured_output);`);
    } else {
      L.push(`${ind}  else if (agy_${v}.response.trim() === "") problem_${v} = "agy 没有给出任何回复（模式 " + ${R}.mode + "）" + ${why};`);
    }
    L.push(`${ind}}`);
  }

  // 扇出阶段“列表来源”那一行
  itemsLine(p, res) {
    const s = p.source || {};
    if (s.kind === "field") return `const items_${p.id} = out_${s.phase}${s.field ? "." + s.field : ""};`;
    if (s.kind === "glob") return `const items_${p.id} = await files.glob(${promptExpr(s.pattern, res, "", "文件模式").trim()});`;
    return `const items_${p.id} = await git.changedFiles(${s.base ? promptExpr(s.base, res, "", "对比基线").trim() : ""});`;
  }

  // 用到外部角色的单任务 / 并行扇出 / 循环打磨阶段：结构和不带外部角色时一样，只是该角色的那次调用换成 agy
  emitAgyPhase(p, L) {
    const d = this.d;
    const title = `${d.title || d.name}：提前终止`;
    const typed = (p.output?.fields || []).length > 0;
    const schema = typed ? this.schemaArg(p.output.fields) : null;
    const tokens = `tokens_${p.id}`;
    const failText = JSON.stringify("[外部模型调用失败，无产出]");
    const failValue = typed ? this.placeholderFor(p) : failText;
    const head = (r) => `// 外部角色 ${r.name}：${this.agyCandidates(r).join(" → ")}（模式 ${r.agyMode || "plan"}）。如果运行时提示找不到 agy，把下面的 ${JSON.stringify(r.agyBin || "agy")} 换成它的完整路径`;

    if (p.type === "task") {
      const r = this.roleById(p.agent);
      const v = p.id;
      const what = `「${p.title}」的${r.name}`;
      const soft = r.agyOnFail === "continue";
      L.push(`phase(${JSON.stringify(p.title)});`, head(r));
      this.studioCancelCheck(L, "", p.title);
      this.studioEvent(L, "", p.id, p.title, "running");
      L.push(`let ${tokens} = 0;`);
      L.push(`const prompt_${v} = ${this.agyPromptExpr(r, p, "worker", p.task, typed ? p.output.fields : null, "  ")};`);
      this.pushAgyCall(L, "", v, r, `prompt_${v}`, schema, typed ? `check_${p.id}` : null, tokens, what);
      L.push(`if (problem_${v} !== null) {`);
      if (soft) L.push(`  log(${JSON.stringify(`${what}调用失败；失败策略为继续往下走，产出置为占位值：`)} + problem_${v});`);
      else {
        L.push(`  log(${JSON.stringify(`${what}调用失败，流程在此终止。`)} + problem_${v});`);
        this.emitEarlyStop(L, title, [`${JSON.stringify(`阶段「${p.title}」交给外部角色「${r.name}」执行时失败：`)} + problem_${v}`], [["agy 的回复", `agy_${v}.response`], ["stderr", `raw_${v}.stderr`]]);
        L.push(`  return { status: "stopped", phase: ${JSON.stringify(p.title)}, problem: problem_${v} };`);
      }
      L.push("}");
      L.push(
        typed
          ? `const out_${p.id}: Out_${p.id} = problem_${v} === null ? (agy_${v}.structured_output as Out_${p.id}) : ${failValue};`
          : `const out_${p.id} = problem_${v} === null ? agy_${v}.response.trim() : ${failText};`,
      );
      this.studioEvent(L, "", p.id, p.title, "done");
      L.push("");
      return;
    }

    if (p.type === "fanout") {
      const r = this.roleById(p.agent);
      const soft = r.agyOnFail === "continue";
      const item = this.sourceItemKind(p) === "object" ? `JSON.stringify(item_${p.id})` : `item_${p.id}`;
      const res = (ref) => this.resolveRef(ref, p, "args");
      L.push(`phase(${JSON.stringify(p.title)});`, this.itemsLine(p, res));
      this.studioCancelCheck(L, "", p.title);
      this.studioEvent(L, "", p.id, p.title, "running");
      L.push(`log(${JSON.stringify(`${p.title}：共 `)} + items_${p.id}.length + ${JSON.stringify(" 项")});`);
      L.push(head(r));
      L.push(`let ${tokens} = 0;`);
      L.push(`const failed_${p.id}: string[] = [];`);
      L.push(`const out_${p.id}: ${typed ? `Out_${p.id}` : "string"}[] = [];`);
      L.push(`for (let start_${p.id} = 0; start_${p.id} < items_${p.id}.length; start_${p.id} += ${AGY_LANE_WIDTH}) {`);
      L.push(`  // 每批最多 ${AGY_LANE_WIDTH} 个 agy 同时跑`);
      this.studioCancelCheck(L, "  ", p.title, `batch: start_${p.id}`);
      this.studioEvent(L, "  ", p.id, p.title, "running", `batch: start_${p.id}`);
      L.push(`  const batch_${p.id} = await Promise.all(`);
      L.push(`    items_${p.id}.slice(start_${p.id}, start_${p.id} + ${AGY_LANE_WIDTH}).map(async (item_${p.id}, j_${p.id}) => {`);
      L.push(`      const prompt_${p.id}_i = ${this.agyPromptExpr(r, p, "item", p.task, typed ? p.output.fields : null, "      ")};`);
      this.pushAgyCall(L, "      ", `${p.id}_i`, r, `prompt_${p.id}_i`, schema, typed ? `check_${p.id}` : null, tokens, `「${p.title}」的${r.name}`);
      L.push(`      if (problem_${p.id}_i !== null) {`);
      L.push(
        `        failed_${p.id}.push("第 " + (start_${p.id} + j_${p.id} + 1) + " 项（" + ${item} + "）：" + problem_${p.id}_i + "。agy 回复摘要：" + String(agy_${p.id}_i.response).slice(0, 200));`,
      );
      L.push(`        return ${failValue};`, "      }");
      L.push(`      return ${typed ? `(agy_${p.id}_i.structured_output as Out_${p.id})` : `agy_${p.id}_i.response.trim()`};`);
      L.push("    }),", "  );");
      L.push(`  out_${p.id}.push(...batch_${p.id});`);
      if (!soft) L.push(`  if (failed_${p.id}.length > 0) break; // 有失败的条目就不再开新的一批`);
      L.push("}");
      if (soft) {
        L.push(`if (failed_${p.id}.length > 0) log(${JSON.stringify(`${p.title}：`)} + failed_${p.id}.length + ${JSON.stringify(" 项调用失败，已置为占位值。")} + failed_${p.id}.join("；"));`);
      } else {
        L.push(`if (failed_${p.id}.length > 0) {`);
        L.push(`  log(${JSON.stringify(`${p.title}：${r.name}处理部分条目时失败（`)} + failed_${p.id}.length + ${JSON.stringify(" 项），流程在此终止。")});`);
        this.emitEarlyStop(
          L,
          title,
          [`${JSON.stringify(`阶段「${p.title}」交给外部角色「${r.name}」逐项处理时，有 `)} + failed_${p.id}.length + " 项失败："`],
          [["失败的条目", `failed_${p.id}.join("\\n")`]],
        );
        L.push(`  return { status: "stopped", phase: ${JSON.stringify(p.title)}, failed: failed_${p.id}.length };`, "}");
      }
      this.studioEvent(L, "", p.id, p.title, "done");
      L.push("");
      return;
    }

    if (p.type === "loop") {
      const T = typed ? `Out_${p.id}` : "string";
      const criticTitle = p.criticTitle || `${p.title}（复核）`;
      const criticTask = oneLine(p.criticTask) ? String(p.criticTask) : "请严格审查这份产出：找出会让它失败、偏离要求或引入新问题的具体缺陷。只有确实找不出问题时才通过。";
      const worker = this.roleById(p.worker);
      const critic = this.roleById(p.critic);
      const value = (v) => (typed ? `(agy_${v}.structured_output as Out_${p.id})` : `agy_${v}.response.trim()`);
      L.push(`let feedback_${p.id} = "无";`);
      L.push(`let approved_${p.id} = false;`);
      L.push(`let rounds_${p.id} = 0;`);
      if (agySlug(critic)) L.push(`let unreviewed_${p.id} = 0;`);
      L.push(`let ${tokens} = 0;`);
      L.push(`let out_${p.id}: ${T} | undefined;`);
      L.push(`for (let round_${p.id} = 1; round_${p.id} <= ${Number(p.rounds)}; round_${p.id}++) {`);
      L.push(`  rounds_${p.id} = round_${p.id};`);
      L.push(`  phase(${JSON.stringify(p.title)});`);
      this.studioCancelCheck(L, "  ", p.title, `round: round_${p.id}`);
      this.studioEvent(L, "  ", p.id, p.title, "running", `round: round_${p.id}`);
      if (agySlug(worker)) {
        const v = `${p.id}_w`;
        const what = `「${p.title}」的执行者「${worker.name}」`;
        const soft = worker.agyOnFail === "continue";
        L.push("  " + head(worker));
        L.push(`  const prompt_${v} = ${this.agyPromptExpr(worker, p, "worker", p.workerTask, typed ? p.output.fields : null, "    ")};`);
        this.pushAgyCall(L, "  ", v, worker, `prompt_${v}`, schema, typed ? `check_${p.id}` : null, tokens, what);
        L.push(`  if (problem_${v} !== null) {`);
        if (soft) {
          L.push(`    log(${JSON.stringify(`${what}调用失败；失败策略为继续往下走，本轮产出置为占位值：`)} + problem_${v});`);
          L.push(`    out_${p.id} = ${failValue};`);
        } else {
          L.push(`    log(${JSON.stringify(`${what}调用失败，流程在此终止。`)} + problem_${v});`);
          this.emitEarlyStop(
            L,
            title,
            [`${JSON.stringify(`阶段「${p.title}」第 `)} + round_${p.id} + ${JSON.stringify(` 轮的执行者「${worker.name}」失败：`)} + problem_${v}`],
            [["agy 的回复", `agy_${v}.response`], ["stderr", `raw_${v}.stderr`]],
            "    ",
          );
          L.push(`    return { status: "stopped", phase: ${JSON.stringify(p.title)}, round: round_${p.id}, problem: problem_${v} };`);
        }
        L.push("  } else {", `    out_${p.id} = ${value(v)};`, "  }");
      } else this.pushAsk(L, "  ", `out_${p.id} = await ag_${p.worker}`, p, p.workerTask, "worker");
      this.studioEvent(L, "  ", p.id, p.title, "done", `round: round_${p.id}`);
      L.push(`  phase(${JSON.stringify(criticTitle)});`);
      this.studioCancelCheck(L, "  ", criticTitle, `round: round_${p.id}`);
      this.studioEvent(L, "  ", `${p.id}__review`, criticTitle, "running", `round: round_${p.id}`);
      if (agySlug(critic)) {
        const v = `${p.id}_c`;
        const what = `「${criticTitle}」的审查者「${critic.name}」`;
        const soft = critic.agyOnFail === "continue";
        L.push("  " + head(critic));
        L.push(`  const prompt_${v} = ${this.agyPromptExpr(critic, p, "critic", criticTask, REVIEW_FIELDS, "    ")};`);
        this.pushAgyCall(L, "  ", v, critic, `prompt_${v}`, this.schemaArg(REVIEW_FIELDS), `checkReview_${p.id}`, tokens, what);
        L.push(`  let review_${p.id}: Review_${p.id};`);
        L.push(`  if (problem_${v} === null) review_${p.id} = agy_${v}.structured_output as Review_${p.id};`);
        L.push("  else {");
        if (soft) {
          L.push(`    log(${JSON.stringify(`${what}调用失败；失败策略为继续往下走：这一轮未经审查就放行。原因：`)} + problem_${v});`);
          L.push(`    unreviewed_${p.id}++;`);
          L.push(`    review_${p.id} = { approved: true, feedback: "" };`);
        } else {
          L.push(`    log(${JSON.stringify(`${what}调用失败，流程在此终止。`)} + problem_${v});`);
          this.emitEarlyStop(
            L,
            title,
            [`${JSON.stringify("第 ")} + round_${p.id} + ${JSON.stringify(` 轮交给外部审查者「${critic.name}」复核时失败：`)} + problem_${v}`],
            [["当前产出", typed ? `JSON.stringify(out_${p.id})` : `String(out_${p.id})`], ["agy 的回复", `agy_${v}.response`], ["stderr", `raw_${v}.stderr`]],
            "    ",
          );
          L.push(`    return { status: "stopped", phase: ${JSON.stringify(criticTitle)}, round: round_${p.id}, problem: problem_${v} };`);
        }
        L.push("  }");
      } else {
        L.push(`  const review_${p.id} = await ag_${p.critic}.ask<Review_${p.id}>(${promptExpr(criticTask, (ref) => this.resolveRef(ref, p, "critic"), "", "审查任务").trim()});`);
      }
      this.studioEvent(L, "  ", `${p.id}__review`, criticTitle, "done", `round: round_${p.id}`);
      L.push(`  if (review_${p.id}.approved) {`);
      L.push(`    approved_${p.id} = true;`, "    break;", "  }");
      L.push(`  log(${JSON.stringify(`${p.title}：第 `)} + round_${p.id} + ${JSON.stringify(" 轮未通过，打回修改")});`);
      L.push(`  feedback_${p.id} = review_${p.id}.feedback;`, "}");
      L.push(`if (out_${p.id} === undefined) throw new Error(${JSON.stringify(`${p.title}：没有产出任何结果`)});`, "");
      return;
    }
  }

  emitExternal(p, L) {
    const d = this.d;
    const raw = `raw_${p.id}`;
    const agy = `agy_${p.id}`;
    const typed = (p.output?.fields || []).length > 0;
    const title = `${d.title || d.name}：提前终止`;
    const minutes = Number(p.timeoutMin);
    // 引导语：plan 模式下 agy 默认会把提问当成“要规划的任务”，明确要求直接给结果；
    // 声明了产出字段时把字段列出来，模型填得准得多
    const prefix = p.mode === "plan" ? "直接完成下面的任务并给出结果：只读，不要制定实施计划，也不要创建或修改任何文件。\n\n" : "";
    const suffix = typed ? `\n\n把结果整理成 JSON 对象，只包含这些字段：${this.fieldList(p.output.fields)}。JSON 之外不要再写别的内容。` : "";
    const schemaArg = typed ? JSON.stringify(JSON.stringify(this.jsonSchema(p.output.fields))) : null;
    // 候选模型列表：主模型在前，fallbackModels 依次在后。主模型失败自动换下一个重试（动态换模型）。
    const candidates = [p.model, ...(Array.isArray(p.fallbackModels) ? p.fallbackModels.filter((m) => m && m !== p.model) : [])];

    L.push(`phase(${JSON.stringify(p.title)});`);
    this.studioCancelCheck(L, "", p.title);
    this.studioEvent(L, "", p.id, p.title, "running");
    L.push(`// 外部模型：${p.model}（模式 ${p.mode}）${candidates.length > 1 ? `，备选：${candidates.slice(1).join("、")}` : ""}。如果提示找不到 agy，把下面的 ${JSON.stringify(p.bin || "agy")} 换成它的完整路径`);
    L.push(`const _models_${p.id} = ${JSON.stringify(candidates)};`);
    L.push(`const _prompt_${p.id} = ${promptExpr(prefix + p.task + suffix, (ref) => this.resolveRef(ref, p, "worker"), "  ", `阶段「${p.title}」`)};`);
    L.push(`let ${raw}: WorldRunResult = { exitCode: -1, stdout: "", stderr: "" };`);
    L.push(`let ${agy}: AgyResult = { status: "NOT_RUN", response: "" };`);
    L.push(`let _problem_${p.id}: string | null = _prompt_${p.id}.length > ${AGY_PROMPT_MAX} ? ${JSON.stringify(`提示词过长（上限约 ${AGY_PROMPT_MAX} 字符）：命令行放不下。让这个阶段改为读取落盘的文件，或缩短上游产出。`)} + "（当前 " + _prompt_${p.id}.length + " 字符）" : null;`);
    L.push(`for (let _mi = 0; _mi < _models_${p.id}.length; _mi++) {`);
    L.push(`  if (_mi === 0 && _problem_${p.id} !== null) break;`);
    L.push(`  const _m = _models_${p.id}[_mi];`);
    L.push(`  if (_mi > 0) log(${JSON.stringify(`🔄 ${p.title}：上一个模型失败，自动换用备选模型「`)} + _m + ${JSON.stringify("」（第 ")} + (_mi + 1) + " / " + _models_${p.id}.length + ${JSON.stringify(" 个候选）")});`);
    L.push(`  try {`);
    L.push(`    ${raw} = await world.run(${JSON.stringify(p.bin || "agy")}, [`);
    L.push(`      "--print",`);
    L.push(`      _prompt_${p.id},`);
    L.push(`      "--model", _m,`);
    L.push(`      "--mode", ${JSON.stringify(p.mode)},`);
    L.push(`      "--output-format", "json",`);
    if (typed) L.push(`      "--json-schema", ${schemaArg},`);
    L.push(`      "--print-timeout", ${JSON.stringify(`${minutes}m`)}`);
    L.push(`    ], { timeoutMs: ${(minutes * 60 + 60) * 1000} });`);
    L.push(`  } catch (e) {`);
    L.push(`    ${raw} = { exitCode: -1, stdout: "", stderr: e instanceof Error ? e.message : String(e) };`);
    L.push(`  }`);
    L.push(`  try {`);
    L.push(`    ${agy} = parseAgy(${raw}.stdout);`);
    L.push(`  } catch {`);
    L.push(`    ${agy} = { status: "NO_JSON", response: ${raw}.stdout.slice(0, 4000) };`);
    L.push(`  }`);
    L.push(`  _problem_${p.id} = null;`);
    L.push(`  const _why_${p.id} = ${raw}.stderr === "" ? "" : "。agy 的说明：" + ${raw}.stderr.slice(0, 300);`);
    L.push(`  if (${raw}.exitCode !== 0 || ${agy}.status !== "SUCCESS") {`);
    L.push(`    _problem_${p.id} = "agy 调用失败（退出码 " + ${raw}.exitCode + "，状态 " + ${agy}.status + "）" + _why_${p.id};`);
    if (typed) {
      L.push(`  } else if (typeof ${agy}.structured_output !== "object" || ${agy}.structured_output === null) {`);
      L.push(`    _problem_${p.id} = "产出不是对象（模型没有按 JSON schema 输出）" + _why_${p.id};`);
      L.push(`  } else {`);
      L.push(`    _problem_${p.id} = check_${p.id}(${agy}.structured_output);`);
      L.push(`  }`);
    } else {
      L.push(`  } else if (${agy}.response.trim() === "") {`);
      L.push(`    _problem_${p.id} = ${JSON.stringify(`agy 没有给出任何回复（模式 ${p.mode}）`)} + _why_${p.id};`);
      L.push(`  }`);
    }
    L.push(`  if (_problem_${p.id} !== null) {`);
    L.push(`    // ⚠️ 必提醒：每个失败的模型都打出来，让用户看到是哪个模型、什么原因`);
    L.push(`    log(${JSON.stringify(`⚠️ ${p.title}：外部模型 `)} + _m + ${JSON.stringify(` 调用失败 → `)} + _problem_${p.id} + ${JSON.stringify(`。agy 回复摘要：`)} + String(${agy}.response).slice(0, 200));`);
    L.push(`  } else { break; }`);
    L.push(`}`);
    const soft = p.onFail === "continue"; // 失败策略 continue：agy 挂了不终止，给占位产出让下游自己判断
    L.push(`if (_problem_${p.id} !== null) {`);
    if (!soft) {
      L.push(`  log(${JSON.stringify(`${p.title}：外部模型失败，流程在此终止。`)} + _problem_${p.id});`);
      this.emitEarlyStop(L, title, [`${JSON.stringify(`阶段「${p.title}」交给外部模型 ${p.model} 执行时失败：`)} + _problem_${p.id}`], [
        ["agy 的回复", `${agy}.response`],
        ["stderr", `${raw}.stderr`],
      ]);
      L.push(`  return { status: "stopped", phase: ${JSON.stringify(p.title)}, problem: _problem_${p.id}, exitCode: ${raw}.exitCode, agyStatus: ${agy}.status };`);
    } else {
      L.push(`  log(${JSON.stringify(`⚠️ ${p.title}：外部模型 ${p.model} 调用失败，产出置为占位值（下游阶段请自行判断）。原因：`)} + _problem_${p.id});`);
      L.push(`  log(${JSON.stringify(`⚠️ 建议到工作流设计器换一个模型试试（阶段「${p.title}」的模型下拉框），当前是 ${p.model}。agy 回复摘要：`)} + String(${agy}.response).slice(0, 300));`);
    }
    L.push("}");
    if (typed) {
      L.push(`const out_${p.id}: Out_${p.id} = _problem_${p.id} === null ? (${agy}.structured_output as Out_${p.id}) : ${this.placeholderFor(p)};`);
    } else {
      L.push(`const out_${p.id} = _problem_${p.id} === null ? ${agy}.response.trim() : ${JSON.stringify("[外部模型调用失败，无产出]")};`);
    }
    this.studioEvent(L, "", p.id, p.title, "done");
    L.push("");
  }

  /** 外部模型阶段失败时（onFail=continue）的占位产出：字段类型保持一致，值表明「外部模型不可用」 */
  placeholderFor(p) {
    const fields = p.output?.fields || [];
    if (!fields.length) return JSON.stringify("[外部模型调用失败，无产出]");
    const obj = {};
    for (const f of fields) {
      switch (f.type) {
        case "number": obj[f.name] = 0; break;
        case "boolean": obj[f.name] = false; break;
        case "string-list": obj[f.name] = []; break;
        case "object-list": obj[f.name] = []; break;
        default: obj[f.name] = "[外部模型调用失败，本字段为占位值。请忽略本诊断，自行分析日志后处理]";
      }
    }
    return JSON.stringify(obj);
  }

  emitPhase(p, L) {
    const d = this.d;
    const role = (id) => d.team.find((r) => r.id === id);

    if (p.type === "external") return this.emitExternal(p, L);
    if (this.phaseAgyRoles(p).length) return this.emitAgyPhase(p, L);

    if (p.type === "task") {
      L.push(`phase(${JSON.stringify(p.title)});`);
      this.studioCancelCheck(L, "", p.title);
      this.studioEvent(L, "", p.id, p.title, "running");
      this.pushAsk(L, "", `const out_${p.id} = await ag_${p.agent}`, p, p.task, "worker");
      this.studioEvent(L, "", p.id, p.title, "done");
      L.push("");
      return;
    }

    if (p.type === "fanout") {
      const s = p.source || {};
      const res = (ref) => this.resolveRef(ref, p, "args");
      L.push(`phase(${JSON.stringify(p.title)});`);
      this.studioCancelCheck(L, "", p.title);
      this.studioEvent(L, "", p.id, p.title, "running");
      if (s.kind === "field") L.push(`const items_${p.id} = out_${s.phase}${s.field ? "." + s.field : ""};`);
      else if (s.kind === "glob") L.push(`const items_${p.id} = await files.glob(${promptExpr(s.pattern, res, "", "文件模式").trim()});`);
      else L.push(`const items_${p.id} = await git.changedFiles(${s.base ? promptExpr(s.base, res, "", "对比基线").trim() : ""});`);
      L.push(`log(${JSON.stringify(`${p.title}：共 `)} + items_${p.id}.length + ${JSON.stringify(" 项")});`);
      const T = (p.output?.fields || []).length ? `<Out_${p.id}>` : "";
      L.push(`const out_${p.id} = await Promise.all(`);
      L.push(`  items_${p.id}.map((item_${p.id}, i_${p.id}) =>`);
      L.push(`    agent(${JSON.stringify(role(p.agent).name + "-")} + (i_${p.id} + 1), PERSONA.${p.agent}).ask${T}(`);
      L.push(promptExpr(p.task, (ref) => this.resolveRef(ref, p, "item"), "      ", `阶段「${p.title}」`));
      L.push("    ),", "  ),", ");");
      this.studioEvent(L, "", p.id, p.title, "done");
      L.push("");
      return;
    }

    if (p.type === "loop") {
      const T = (p.output?.fields || []).length ? `Out_${p.id}` : "string";
      const criticTitle = p.criticTitle || `${p.title}（复核）`;
      const criticTask = oneLine(p.criticTask) ? String(p.criticTask) : "请严格审查这份产出：找出会让它失败、偏离要求或引入新问题的具体缺陷。只有确实找不出问题时才通过。";
      L.push(`let feedback_${p.id} = "无";`);
      L.push(`let approved_${p.id} = false;`);
      L.push(`let rounds_${p.id} = 0;`);
      L.push(`let out_${p.id}: ${T} | undefined;`);
      L.push(`for (let round_${p.id} = 1; round_${p.id} <= ${Number(p.rounds)}; round_${p.id}++) {`);
      L.push(`  rounds_${p.id} = round_${p.id};`);
      L.push(`  phase(${JSON.stringify(p.title)});`);
      this.studioCancelCheck(L, "  ", p.title, `round: round_${p.id}`);
      this.studioEvent(L, "  ", p.id, p.title, "running", `round: round_${p.id}`);
      this.pushAsk(L, "  ", `out_${p.id} = await ag_${p.worker}`, p, p.workerTask, "worker");
      this.studioEvent(L, "  ", p.id, p.title, "done", `round: round_${p.id}`);
      L.push(`  phase(${JSON.stringify(criticTitle)});`);
      this.studioCancelCheck(L, "  ", criticTitle, `round: round_${p.id}`);
      this.studioEvent(L, "  ", `${p.id}__review`, criticTitle, "running", `round: round_${p.id}`);
      L.push(
        `  const review_${p.id} = await ag_${p.critic}.ask<Review_${p.id}>(${promptExpr(criticTask, (ref) => this.resolveRef(ref, p, "critic"), "", "审查任务").trim()});`,
      );
      this.studioEvent(L, "  ", `${p.id}__review`, criticTitle, "done", `round: round_${p.id}`);
      L.push(`  if (review_${p.id}.approved) {`);
      L.push(`    approved_${p.id} = true;`, "    break;", "  }");
      L.push(`  log(${JSON.stringify(`${p.title}：第 `)} + round_${p.id} + ${JSON.stringify(" 轮未通过，打回修改")});`);
      L.push(`  feedback_${p.id} = review_${p.id}.feedback;`);
      L.push("}");
      L.push(`if (out_${p.id} === undefined) throw new Error(${JSON.stringify(`${p.title}：没有产出任何结果`)});`, "");
      return;
    }

    if (p.type === "gate") {
      const opts = [];
      if (Number(p.timeoutMs) !== DEFAULT_TIMEOUT) opts.push(`timeoutMs: ${Number(p.timeoutMs)}`);
      if (p.outputMode === "discard") opts.push('output: "discard"');
      else if (p.outputMode === "tail") opts.push(`output: { tail: ${Number(p.tailBytes) || 65536} }`);
      const args = (p.commandArgs || []).map((a) => promptExpr(String(a), (ref) => this.resolveRef(ref, p, "args"), "", "命令参数").trim());
      L.push(`phase(${JSON.stringify(p.title)});`);
      this.studioCancelCheck(L, "", p.title);
      this.studioEvent(L, "", p.id, p.title, "running");
      L.push(`const out_${p.id} = await world.run(${JSON.stringify(p.command)}, [${args.join(", ")}]${opts.length ? `, { ${opts.join(", ")} }` : ""});`);
      if (p.onFail === "stop") {
        const v = `out_${p.id}`;
        const title = `${d.title || d.name}：提前终止`;
        const cmdline = `${p.command} ${(p.commandArgs || []).join(" ")}`.trim();
        L.push(`if (${v}.exitCode !== 0) {`);
        L.push(`  log(${JSON.stringify(`${p.title}未通过（退出码 `)} + ${v}.exitCode + ${JSON.stringify("），流程在此终止。")});`);
        L.push("  const early = [");
        L.push(`    ${JSON.stringify("# " + title)},`, '    "",');
        L.push(`    ${JSON.stringify(`阶段「${p.title}」的命令 \`${cmdline}\` 退出码为 `)} + ${v}.exitCode + "。",`);
        L.push('    "",', '    "## stdout",', '    "```",', `    ${v}.stdout,`, '    "```",', '    "## stderr",', '    "```",', `    ${v}.stderr,`, '    "```",');
        L.push('  ].join("\\n");');
        L.push(`  await artifact.markdown("report", early, { title: ${JSON.stringify(title)}, primary: true });`);
        L.push(`  await __studio_progress({ id: "__flow", title: __studio_title, status: "failed" });`);
        L.push(`  return { status: "stopped", phase: ${JSON.stringify(p.title)}, exitCode: ${v}.exitCode };`);
        L.push("}");
      }
      this.studioEvent(L, "", p.id, p.title, "done");
      L.push("");
    }
  }

  emitReport(L) {
    const d = this.d;
    const title = d.title || d.name;
    L.push("// ── 汇总：md 是给用户看的报告，return 是给主 agent 看的短结论 ──");
    L.push("const md: string[] = [];", `md.push(${JSON.stringify("# " + title)});`);
    const ret = ['status: "done"'];
    for (const p of d.phases) {
      const kind = this.outputKind(p);
      const v = `out_${p.id}`;
      L.push(`md.push(${JSON.stringify("")});`, `md.push(${JSON.stringify("## " + p.title)});`);
      if (p.type === "external") L.push(`md.push(${JSON.stringify(`**外部模型**：${p.model} · tokens `)} + (agy_${p.id}.usage?.total_tokens ?? 0));`);
      const agyHere = this.phaseAgyRoles(p);
      if (agyHere.length) {
        const who = agyHere.map((id) => `${this.roleById(id).name}（${this.agyCandidates(this.roleById(id)).join(" → ")}）`).join("、");
        L.push(`md.push(${JSON.stringify(`**外部角色**：${who} · tokens `)} + tokens_${p.id});`);
      }
      if (p.type === "loop") {
        L.push(
          `md.push(${JSON.stringify("审查结论：")} + (approved_${p.id} ? ${JSON.stringify("通过")} : ${JSON.stringify("未通过，已用满 ")} + rounds_${p.id} + ${JSON.stringify(" 轮")}));`,
        );
        L.push(`if (!approved_${p.id} && feedback_${p.id} !== "" && feedback_${p.id} !== "无") md.push(${JSON.stringify("**最后一轮审查意见**：")} + feedback_${p.id});`);
        if (this.phaseAgyRoles(p).includes(p.critic)) L.push(`if (unreviewed_${p.id} > 0) md.push(${JSON.stringify("其中 ")} + unreviewed_${p.id} + ${JSON.stringify(" 轮的审查者调用失败，未经审查就放行。")});`);
      }
      if (kind === "string") {
        L.push(`md.push(${v});`);
      } else if (kind === "typed") {
        for (const f of p.output.fields) this.emitValue(L, `${v}.${f.name}`, f, [p.id, f.name]);
      } else if (kind === "strlist") {
        L.push(`for (const li_${p.id} of ${v}) md.push("- " + li_${p.id});`);
      } else if (kind === "objlist") {
        L.push(`for (const row_${p.id} of ${v}) {`);
        this.emitRow(L, `row_${p.id}`, p.output.fields, [p.id], 0);
        L.push("}");
      } else {
        L.push(`md.push(${JSON.stringify("退出码：")} + ${v}.exitCode);`);
        for (const stream of ["stdout", "stderr"]) {
          L.push(`if (${v}.${stream} !== "") {`, '  md.push("");', `  md.push("### ${stream}");`, '  md.push("");', '  md.push("```");', `  md.push(${v}.${stream});`, '  md.push("```");', "}");
        }
      }
      if (kind === "objlist" || kind === "strlist") ret.push(`${p.id}_items: ${v}.length`);
      if (p.type === "loop") ret.push(`${p.id}_approved: approved_${p.id}`, `${p.id}_rounds: rounds_${p.id}`);
      if (kind === "gate") ret.push(`${p.id}_exitCode: ${v}.exitCode`);
      if (p.type === "external") ret.push(`${p.id}_tokens: agy_${p.id}.usage?.total_tokens ?? 0`);
      if (this.phaseAgyRoles(p).length) {
        ret.push(`${p.id}_tokens: tokens_${p.id}`);
        if (p.type === "loop" && this.phaseAgyRoles(p).includes(p.critic)) ret.push(`${p.id}_unreviewed: unreviewed_${p.id}`);
      }
    }
    L.push('const report = md.join("\\n");');
    L.push(`await artifact.markdown("report", report, { title: ${JSON.stringify(`${title}：报告`)}, primary: true });`);
    L.push('await __studio_progress({ id: "__flow", title: __studio_title, status: "done" });');
    L.push(`return { ${ret.join(", ")} };`);
  }

  // 报告里的一个顶层字段
  emitValue(L, expr, f, path) {
    const name = f.description ? `${f.name}（${oneLine(f.description)}）` : f.name;
    if (SCALAR.includes(f.type)) {
      L.push(`md.push(${JSON.stringify(`**${name}**：`)} + ${expr});`);
    } else if (f.type === "string-list") {
      const li = "li_" + path.join("_");
      L.push(`md.push(${JSON.stringify(`**${name}**：`)});`);
      L.push(`for (const ${li} of ${expr}) md.push("- " + ${li});`);
    } else {
      const row = "row_" + path.join("_");
      L.push(`md.push(${JSON.stringify(`**${name}**：`)});`);
      L.push(`for (const ${row} of ${expr}) {`);
      this.emitRow(L, row, f.fields, path, 1);
      L.push("}");
    }
  }

  // 报告里的一行对象：第一个文本字段当标题，其余字段缩进列出；两层以下压成 JSON
  emitRow(L, row, fields, path, depth) {
    const scalar = (f) => SCALAR.includes(f.type);
    const first = fields[0];
    const useFirst = first && scalar(first);
    L.push(`  md.push("- " + ${useFirst ? `${row}.${first.name}` : `JSON.stringify(${row})`});`);
    for (const f of fields.slice(useFirst ? 1 : 0)) {
      const sub = `${row}.${f.name}`;
      const name = f.description ? `${f.name}（${oneLine(f.description)}）` : f.name;
      if (scalar(f)) L.push(`  md.push(${JSON.stringify(`  - ${name}：`)} + ${sub});`);
      else if (f.type === "string-list") {
        const li = "li_" + [...path, f.name].join("_");
        L.push(`  for (const ${li} of ${sub}) md.push(${JSON.stringify(`    - ${f.name}：`)} + ${li});`);
      } else if (depth >= 2) {
        L.push(`  md.push("  - " + ${JSON.stringify(`${name}：`)} + JSON.stringify(${sub}));`);
      } else {
        const r2 = "row_" + [...path, f.name].join("_");
        L.push(`  for (const ${r2} of ${sub}) md.push("    - " + ${JSON.stringify(`${f.name}：`)} + JSON.stringify(${r2}));`);
      }
    }
  }
}
