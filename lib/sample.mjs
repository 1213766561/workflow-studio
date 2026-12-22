// 首次打开界面时载入的示例设计：四种阶段类型各一个，模型按本机可用列表尽量填上。
export function sampleDesign(models = []) {
  const pick = (hint, fallbackRank) => {
    const hit = models.find((m) => m.id.toLowerCase().includes(hint));
    if (hit) return hit.id;
    return models[Math.min(fallbackRank, models.length - 1)]?.id || "";
  };
  return {
    version: 1,
    name: "feature-pipeline",
    title: "功能实现流水线",
    description: "设计方案 → 按文件并行实现 → 执行者与审查者循环打磨 → 跑测试 → 汇总报告。",
    whenToUse: "需要把一个明确的需求落地成代码改动，并且希望每一步都有独立审查时。",
    scope: "project",
    args: [{ name: "requirement", type: "string", description: "要实现的需求", required: true, default: "" }],
    team: [
      {
        id: "architect",
        name: "架构师",
        system: "你是只读的架构师。先读代码再下结论，方案具体到文件和函数，不写空话。",
        model: pick("k3.1-pro", 0),
        level: "max",
        tools: ["Read", "Glob", "Grep"],
        color: "red",
      },
      {
        id: "coder",
        name: "编码",
        system: "你是实现工程师。严格按方案改动，改动尽量小，顺手补上必要的测试，不做方案之外的事。",
        model: pick("glm-5.4", 1),
        level: "high",
        tools: ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "TodoWrite"],
        color: "blue",
      },
      {
        id: "reviewer",
        name: "审查员",
        system: "你是只读的代码审查员，绝不修改文件。只报告能说清位置和理由的问题，说不准的标注“未证实”。",
        model: pick("glm-5.3", 2),
        level: "high",
        tools: ["Read", "Glob", "Grep", "Bash"],
        color: "orange",
      },
    ],
    phases: [
      {
        id: "design",
        type: "task",
        title: "设计实施方案",
        agent: "architect",
        task: "需求：{{args.requirement}}\n\n先阅读相关代码，再给出实施方案。文件路径必须是相对仓库根的真实路径，只列确实需要改动的文件。",
        output: {
          fields: [
            { name: "summary", type: "text", description: "一句话说明方案" },
            { name: "files", type: "string-list", description: "需要改动的文件路径，相对仓库根" },
          ],
        },
      },
      {
        id: "implement",
        type: "fanout",
        title: "逐文件实现",
        agent: "coder",
        task: "只修改这一个文件：{{item}}\n\n整体方案：{{design}}\n\n改完后说明你改了什么。",
        source: { kind: "field", phase: "design", field: "files" },
        output: {
          fields: [
            { name: "path", type: "text", description: "文件路径" },
            { name: "summary", type: "text", description: "改了什么" },
            { name: "ok", type: "boolean", description: "是否按方案改完" },
          ],
        },
      },
      {
        id: "polish",
        type: "loop",
        title: "自查并修正",
        criticTitle: "独立复核",
        worker: "coder",
        critic: "reviewer",
        rounds: 2,
        workerTask: "这是上一轮的审查意见：{{feedback}}\n\n请检查全部改动并修正问题（第 {{round}} 轮）。",
        criticTask: "请审查这些改动是否满足需求：{{args.requirement}}",
        output: { fields: [{ name: "summary", type: "text", description: "本轮修正了什么" }] },
      },
      {
        id: "test",
        type: "gate",
        title: "跑单元测试",
        command: "npm",
        commandArgs: ["test"],
        timeoutMs: 300000,
        onFail: "stop",
        outputMode: "tail",
        tailBytes: 65536,
      },
    ],
  };
}
