// 测试用的设计
const Z = (id, name, model = "0d37cd5e-d26e-4d51-9087-d961e97e76ed/glm-5.4") => ({ id, name, system: `你是${name}。`, model, level: "", tools: ["Read"], color: "", description: "" });
const G = (id, name, model, extra = {}) => ({ id, name, system: `你是${name}。`, model: `agy:${model}`, level: "", tools: [], color: "", description: "", ...extra });
const text = (name, description = "") => ({ name, type: "text", description });
const list = (name, description = "") => ({ name, type: "string-list", description });
const base = (name, extra = {}) => ({
  name,
  title: name,
  description: `测试 ${name}`,
  whenToUse: "",
  scope: "project",
  args: [{ name: "requirement", type: "string", description: "", required: false, default: "" }],
  ...extra,
});

// A：谷歌模型当审查者 + 一个只读预研角色；其余是 ZCode 角色
export const designA = base("agy-critic", {
  team: [
    Z("architect", "架构师", "0d37cd5e-d26e-4d51-9087-d961e97e76ed/k3.1-pro"),
    Z("coder", "编码"),
    G("auditor", "独立审查", "gemini-4-hydrogen-high"),
    G("scout", "预研", "claude-sonnet-5-5-high", { fallbackModels: ["gemini-4-carbon-high"] }),
  ],
  phases: [
    { id: "scout", type: "task", title: "预研风险", agent: "scout", task: "预研 {{args.requirement}} 的风险", output: { fields: [list("risks", "主要风险"), text("note", "留言")] } },
    { id: "design", type: "task", title: "设计实施方案", agent: "architect", task: "需求 {{args.requirement}}；已知风险 {{scout.risks}}", output: { fields: [text("summary"), list("files")] } },
    { id: "impl", type: "fanout", title: "逐文件实现", agent: "coder", source: { kind: "field", phase: "design", field: "files" }, task: "只改 {{item}}（第 {{index}} 项）", output: { fields: [text("path"), text("summary")] } },
    { id: "polish", type: "loop", title: "自查并修正", worker: "coder", critic: "auditor", rounds: 3, workerTask: "按意见修正：{{feedback}}（第 {{round}} 轮）", criticTask: "审查：{{args.requirement}}", criticTitle: "独立复核", output: { fields: [text("summary")] } },
    { id: "test", type: "gate", title: "跑测试", command: "npm", commandArgs: ["test"], timeoutMs: 300000, onFail: "stop", outputMode: "tail", tailBytes: 65536 },
  ],
});

// B：外部角色遍布各阶段，外加两个外部模型阶段（检查它们共用的顶层变量名会不会重复声明）
export const designB = base("all-agy", {
  team: [
    Z("coder", "编码"),
    G("writer", "写手", "claude-opus-5-5-high", { agyMode: "auto", agyOnFail: "continue", agyTimeoutMin: 5 }),
    G("checker", "检查员", "gemini-4-neon-high", { fallbackModels: ["gemini-4-carbon-low"] }),
    G("fixer", "修复者", "gemini-4-hydrogen-medium"),
  ],
  phases: [
    { id: "brief", type: "external", title: "需求澄清", model: "gemini-4-hydrogen-high", mode: "plan", timeoutMin: 20, bin: "", task: "澄清 {{args.requirement}}", output: { fields: [] } },
    { id: "notes", type: "task", title: "写说明", agent: "writer", task: "给 {{brief}} 写说明", output: { fields: [] } },
    { id: "review", type: "fanout", title: "逐个检查", agent: "checker", source: { kind: "glob", pattern: "src/**/*.ts" }, task: "检查 {{item}}（第 {{index}} 个）", output: { fields: [text("path", "路径"), list("problems", "问题"), { name: "verdict", type: "boolean", description: "是否通过" }] } },
    { id: "plan2", type: "external", title: "再澄清", model: "gemini-4-carbon-high", mode: "plan", timeoutMin: 20, bin: "", task: "再看 {{review}}", output: { fields: [text("note", "留言")] } },
    { id: "fix", type: "loop", title: "修复直到通过", worker: "fixer", critic: "coder", rounds: 2, workerTask: "修：{{feedback}}", criticTask: "审查：{{draft}}", criticTitle: "", output: { fields: [text("summary"), list("changed")] } },
  ],
});

// D：两个带字段、失败后继续的外部阶段 + 一个外部角色，专查顶层变量重名
export const designD = base("two-soft-external", {
  team: [G("a", "甲", "gemini-4-neon-low")],
  phases: [
    { id: "e1", type: "external", title: "澄清一", model: "gemini-4-hydrogen-high", mode: "plan", timeoutMin: 20, bin: "", task: "澄清 {{args.requirement}}", onFail: "continue", output: { fields: [text("note", "留言"), list("risks")] } },
    { id: "t1", type: "task", title: "甲说说", agent: "a", task: "说说 {{e1}}", output: { fields: [] } },
    { id: "e2", type: "external", title: "澄清二", model: "gemini-4-carbon-high", mode: "auto", timeoutMin: 30, bin: "", task: "再看 {{e1.risks}}", onFail: "continue", fallbackModels: ["claude-sonnet-5-5-high"], output: { fields: [text("note", "留言")] } },
  ],
});

// C：自由文本的外部角色，继续往下走的失败策略，验证占位值
export const designC = base("soft-text", {
  team: [G("a", "甲", "gemini-4-neon-low", { agyOnFail: "continue" }), G("b", "乙", "claude-sonnet-5-5-low", { agyOnFail: "continue" })],
  phases: [
    { id: "p1", type: "task", title: "甲列要点", agent: "a", task: "说说 {{args.requirement}}", output: { fields: [list("points", "要点")] } },
    { id: "p2", type: "fanout", title: "乙逐项说", agent: "b", source: { kind: "field", phase: "p1", field: "points" }, task: "说 {{item}}（第 {{index}} 个）", output: { fields: [] } },
    { id: "p3", type: "task", title: "甲总结", agent: "a", task: "总结 {{p2}}", output: { fields: [] } },
  ],
});

// E：上游产出很长，外部角色的提示词超过命令行上限
export const designE = base("long-prompt", {
  team: [G("a", "甲", "gemini-4-neon-low"), G("b", "乙", "claude-sonnet-5-5-low")],
  phases: [
    { id: "p1", type: "task", title: "甲长篇大论", agent: "a", task: "说说 {{args.requirement}}", output: { fields: [] } },
    { id: "p2", type: "task", title: "乙总结", agent: "b", task: "总结：{{p1}}", output: { fields: [] } },
  ],
});
