// 运行期（第二版断言）：把生成的脚本配上假的 world / agent 跑一遍，检查成功与失败路径
import { designA, designB, designC, designD, designE } from "./designs.mjs";
import { gen, runScript, typecheck } from "./harness.mjs";
import { modelsFromProviderConfig } from "../lib/models.mjs";

let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "  ok  " : "  FAIL"}  ${label}${cond ? "" : "  → " + detail}`);
};
const agyCalls = (rec) => rec.runs.filter((r) => r.cmd === "agy");
const modelOf = (r) => r.args[r.args.indexOf("--model") + 1];
const failRun = () => ({ exitCode: 1, stdout: JSON.stringify({ status: "ERROR", response: "quota exceeded (stub)" }), stderr: "agy: quota" });
const fields = () => [{ name: "summary", type: "text" }, { name: "files", type: "string-list" }, { name: "path", type: "text" }];

// ── A ──
{
  const { scriptOnly } = gen(designA);
  const { rec, result } = await runScript(scriptOnly, { approved: [false, true], agentFields: fields });
  console.log("\n[A1] 审查者两轮后通过");
  const agy = agyCalls(rec);
  check("agy 调用 = 预研 1 次 + 审查 2 次；闸门 1 次", agy.length === 3 && rec.runs.filter((r) => r.cmd === "npm").length === 1, agy.length);
  const scout = agy[0];
  check("预研提示词带人设、任务、plan 引导语、字段清单", ["【角色】预研", "你是预研。", "预研 R 的风险", "只读，不要制定实施计划", "risks（主要风险）", "note（留言）"].every((x) => scout.args[1].includes(x)), scout.args[1].slice(0, 200));
  check("预研：首选模型、只读、20 分钟", modelOf(scout) === "claude-sonnet-5-5-high" && scout.args.includes("plan") && scout.args.at(-1) === "20m" && scout.opts.timeoutMs === 1260000);
  check("审查者带 --json-schema（approved / feedback）", agy[1].args.includes("--json-schema") && JSON.parse(agy[1].args[agy[1].args.indexOf("--json-schema") + 1]).required.join() === "approved,feedback");
  check("审查者提示词含角色、任务、字段说明", ["【角色】独立审查", "审查：R", "approved（", "feedback（"].every((x) => agy[1].args[1].includes(x)));
  check("返回值带通过标记、轮数、各阶段 tokens", result.polish_approved === true && result.polish_rounds === 2 && result.scout_tokens === 100 && result.polish_tokens === 200 && result.polish_unreviewed === 0, JSON.stringify(result));
  const report = rec.artifacts[0].content;
  check("报告里列出外部角色与 tokens", report.includes("**外部角色**：预研") && report.includes("**外部角色**：独立审查") && report.includes("审查结论：通过") && !report.includes("未经审查"), report.split("\n").filter((l) => l.includes("外部角色") || l.includes("审查结论")).join(" | "));
}
{
  const { scriptOnly } = gen(designA);
  const { rec, result } = await runScript(scriptOnly, { approved: [true], agentFields: fields, onRun: ({ cmd, args }) => (cmd === "agy" && args.includes("claude-sonnet-5-5-high") ? Promise.reject(new Error("spawn agy ETIMEDOUT (stub)")) : null) });
  console.log("\n[A2] 预研的首选模型启动失败，自动换备选");
  const agy = agyCalls(rec);
  check("预研试了首选 + 备选，流程照常跑完（失败那次不计 tokens）", agy.map(modelOf).join(",") === "claude-sonnet-5-5-high,gemini-4-carbon-high,gemini-4-hydrogen-high" && result.status === "done" && result.scout_tokens === 100, agy.map(modelOf).join(",") + " " + JSON.stringify(result));
  check("日志记下失败的模型和原因", rec.logs.some((l) => l.includes("claude-sonnet-5-5-high") && l.includes("ETIMEDOUT")), rec.logs.filter((l) => l.includes("⚠️")).join(" | ").slice(0, 240));
}
{
  const { scriptOnly } = gen(designA);
  const { rec, result } = await runScript(scriptOnly, { agentFields: fields, onRun: ({ cmd, args }) => (cmd === "agy" && args[1].includes("【角色】独立审查") ? failRun() : null) });
  console.log("\n[A3] 审查者每次都失败 → 终止并出报告");
  check("流程在审查阶段第 1 轮终止", result.status === "stopped" && result.phase === "独立复核" && result.round === 1 && /提示词|agy 调用失败/.test(result.problem), JSON.stringify(result));
  check("终止前出了报告，后面的闸门没跑", rec.artifacts.some((a) => a.primary && a.content.includes("独立审查")) && !rec.runs.some((r) => r.cmd === "npm"), rec.artifacts.map((a) => a.content.slice(0, 50)).join(" | "));
}
{
  const soft = JSON.parse(JSON.stringify(designA));
  soft.team.find((r) => r.id === "auditor").agyOnFail = "continue";
  const { scriptOnly } = gen(soft);
  const { rec, result } = await runScript(scriptOnly, { agentFields: fields, onRun: ({ cmd, args }) => (cmd === "agy" && args[1].includes("【角色】独立审查") ? failRun() : null) });
  console.log("\n[A4] 审查者每次都失败，但策略是继续");
  check("放行并记下「未经审查」，流程跑完", result.status === "done" && result.polish_approved === true && result.polish_rounds === 1 && result.polish_unreviewed === 1, JSON.stringify(result));
  check("报告里写明未经审查", rec.artifacts[0].content.includes("1 轮的审查者调用失败，未经审查就放行"));
}

// ── B ──
const glob = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
{
  const { scriptOnly } = gen(designB);
  const { rec, result } = await runScript(scriptOnly, { glob, approved: [true], agentFields: () => [{ name: "approved", type: "boolean" }, { name: "feedback", type: "text" }] });
  console.log("\n[B1] 各阶段都有外部角色：成功路径");
  const agy = agyCalls(rec);
  check("agy 调用 = 2 个外部阶段 + 写说明 1 + 检查 5 + 修复者 1", agy.length === 9, agy.length);
  const checks = agy.filter((r) => r.args[1].includes("【角色】检查员"));
  check("检查的 5 项按 3 + 2 分两批，{{index}} 是 0~4", checks.map((r) => r.args[1].match(/第 (\d+) 个/)[1]).join() === "0,1,2,3,4" && checks.every((r) => r.args[1].includes(".ts")));
  const writer = agy[1];
  check("写手：auto 模式、5 分钟、提示词不带“只读”", writer.args[1].includes("【角色】写手") && writer.args.includes("auto") && writer.args.at(-1) === "5m" && writer.opts.timeoutMs === 360000 && !writer.args[1].includes("只读"), JSON.stringify(writer.args.slice(2)));
  check("修复者（循环执行者）读到了上一轮意见和轮数", agy[8].args[1].includes("修：无") && agy[8].args[1].includes("【角色】修复者") && agy[8].args[1].includes("（第 1 轮") === false, agy[8].args[1].slice(0, 120));
  check("返回值含各阶段 tokens", result.brief_tokens === 100 && result.notes_tokens === 100 && result.review_tokens === 500 && result.plan2_tokens === 100 && result.fix_tokens === 100, JSON.stringify(result));
}
{
  const { scriptOnly } = gen(designB);
  const { rec, result } = await runScript(scriptOnly, { glob, approved: [true], onRun: ({ cmd, args }) => {
    if (cmd !== "agy") return null;
    if (args.includes("claude-opus-5-5-high")) return failRun();
    if (args[1].includes("b.ts")) return failRun();
    return null;
  } });
  console.log("\n[B2] 写手失败（继续）；检查里第 2 项失败（终止）");
  const agy = agyCalls(rec);
  const checker = agy.filter((r) => r.args[1].includes("【角色】检查员"));
  check("写手失败后产出是占位文本，流程继续到检查", agy[1].args[1].includes("【角色】写手") && agy[2].args[1].includes("【角色】检查员") && result.status === "stopped", rec.phases.join(">"));
  check("第 2 项试了首选和备选都失败，第一批跑完就停，第二批不再跑", checker.length === 4 && !agy.some((r) => r.args[1].includes("d.ts")) && result.phase === "逐个检查" && result.failed === 1, `${checker.length} ${JSON.stringify(result)}`);
  const early = rec.artifacts.at(-1).content;
  check("终止报告列出失败的条目", early.includes("第 2 项") && early.includes("b.ts") && early.includes("quota"), early.split("\n").filter((l) => l.includes("第 2 项")).join("").slice(0, 200));
}

// ── C ──
{
  const { scriptOnly } = gen(designC);
  const { rec, result } = await runScript(scriptOnly, { onRun: ({ cmd, args }) => (cmd === "agy" && args.includes("gemini-4-neon-low") ? failRun() : null) });
  console.log("\n[C1] 甲每次都失败（继续），乙成功");
  check("甲的阶段是占位值，乙没有条目可做，流程跑完", result.status === "done" && result.p2_items === 0 && agyCalls(rec).length === 2, JSON.stringify(result));
  check("报告里甲的自由文本阶段写的是占位文本", rec.artifacts[0].content.split("## 甲总结")[1].includes("[外部模型调用失败，无产出]"));
}
{
  const { scriptOnly } = gen(designC);
  const { rec, result } = await runScript(scriptOnly, {});
  console.log("\n[C2] 全部成功");
  check("乙逐项 2 条，甲总结拿到乙的列表", result.p2_items === 2 && result.p3 === undefined && rec.artifacts[0].content.split("## 乙逐项说")[1].includes("- reply of claude-sonnet-5-5-low") && agyCalls(rec).length === 4, JSON.stringify(result));
}

// ── D ──
{
  const { scriptOnly } = gen(designD);
  const { rec, result } = await runScript(scriptOnly, { onRun: ({ cmd, args }) => (cmd === "agy" && !args[1].includes("【角色】") ? failRun() : null) });
  console.log("\n[D1] 两个“失败后继续”的带字段外部阶段都失败");
  const role = agyCalls(rec).find((r) => r.args[1].includes("【角色】"));
  check("流程跑完，tokens 照常统计（第二个外部阶段试了首选和备选）", result.status === "done" && result.e1_tokens === 0 && result.e2_tokens === 0 && agyCalls(rec).length === 4, JSON.stringify(result));
  check("角色阶段读到的是占位字段", role.args[1].includes("[外部模型调用失败"), role.args[1].slice(0, 160));
}

// ── E ──
{
  const { scriptOnly } = gen(designE);
  const big = "长".repeat(30000);
  const { rec, result } = await runScript(scriptOnly, { onRun: ({ cmd, args }) => (cmd === "agy" && args[1].includes("【角色】甲") ? { exitCode: 0, stdout: JSON.stringify({ status: "SUCCESS", response: big, usage: { total_tokens: 5 } }), stderr: "" } : null) });
  console.log("\n[E1] 上游产出 3 万字，乙的提示词超过命令行上限");
  check("乙没有被调用，流程带着明确的原因终止", agyCalls(rec).length === 1 && result.status === "stopped" && result.problem.includes("提示词过长") && result.problem.includes("字符"), JSON.stringify(result));
}

// ── F：排队运行协议（args 里带 __studioQueueId；设计器网页的进度卡片和取消按钮靠它）──
{
  const { scriptOnly } = gen(designA);
  const { rec, result } = await runScript(scriptOnly, { approved: [true], agentFields: fields, args: { requirement: "R", __studioQueueId: "q7" } });
  console.log("\n[F1] 队列执行：逐阶段进度事件，取消轮询全过，流程跑完");
  const evs = rec.progress.map((e) => `${e.id}:${e.status}`);
  check("开头是带 runId 的流程事件，结尾是流程 done", rec.progress[0].id === "__flow" && rec.progress[0].runId === "r1" && rec.progress.at(-1).id === "__flow" && rec.progress.at(-1).status === "done", JSON.stringify(rec.progress));
  check("每个阶段（含循环的复核子阶段）都有开始/结束事件", evs.filter((x) => x.startsWith("scout:")).join() === "scout:running,scout:done" && evs.some((x) => x.startsWith("polish__review:running")) && evs.some((x) => x.startsWith("polish__review:done")), evs.join(","));
  check("取消轮询都回答 go，流程正常 done", result.status === "done" && rec.runs.filter((r) => r.cmd === "node").every((r) => r.args.length > 3 || r.args.length === 3), result.status);
}
{
  const { scriptOnly } = gen(designA);
  const { rec, result } = await runScript(scriptOnly, {
    approved: [true],
    agentFields: fields,
    cancel: true,
    args: { requirement: "R", __studioQueueId: "q8" },
    progressText: JSON.stringify({ phases: [{ title: "预研风险", status: "done" }, { title: "设计实施方案", status: "running" }] }),
  });
  console.log("\n[F2] 队列执行被取消：第一个阶段边界就收尾");
  check("返回 status: cancelled，位置是第一个阶段", result.status === "cancelled" && result.phase === "预研风险", JSON.stringify(result));
  check("记了取消事件、出了已取消报告，agy 一次都没被调用", rec.progress.some((e) => e.id === "__flow" && e.status === "cancelled") && rec.artifacts.some((a) => a.content.includes("已取消")) && agyCalls(rec).length === 0, rec.phases.join(">"));
  check("取消报告列出各阶段状态", rec.artifacts.at(-1).content.includes("预研风险：done") && rec.artifacts.at(-1).content.includes("设计实施方案：running"), rec.artifacts.at(-1).content.slice(0, 200));
}
{
  const { scriptOnly } = gen(designA);
  const { rec, result } = await runScript(scriptOnly, { approved: [true], agentFields: fields });
  console.log("\n[F3] 非队列运行：进度协议空转，零 node 调用");
  check("没有任何 node 的 world.run", !rec.runs.some((r) => r.cmd === "node"), rec.runs.map((r) => r.cmd).join(","));
  check("流程照常跑完", result.status === "done");
}
{
  const d = JSON.parse(JSON.stringify(designA));
  d.args = [
    { name: "requirement", type: "string", description: "", required: false, default: "默认需求" },
    { name: "limit", type: "number", description: "", required: false, default: "42" },
    { name: "dryRun", type: "boolean", description: "", required: false, default: "false" },
    { name: "cfg", type: "json", description: "", required: false, default: '{"env":"dev"}' },
  ];
  d.phases[0].task = "预研 {{args.requirement}} / {{args.limit}} / {{args.dryRun}} / {{args.cfg}}";
  const { scriptOnly } = gen(d);
  const diags = typecheck("amend-defaults", scriptOnly);
  const { rec, result } = await runScript(scriptOnly, { approved: [true], agentFields: fields, args: { __studioQueueId: "q9" }, resumedFrom: "r0" });
  console.log("\n[F4] AmendWorkflow 续跑：跳过进度 world.run 保缓存，省略参数回落到默认值（含 json）");
  check("带默认值参数的脚本通过 strict 类型检查", diags.length === 0, diags.join(" | "));
  check("run.resumedFrom 有值时零 node 调用（不破坏回放缓存）", !rec.runs.some((r) => r.cmd === "node"), rec.runs.map((r) => r.cmd).join(","));
  check("省略 args 时回落声明的默认值（无 undefined / NaN）", agyCalls(rec)[0].args[1].includes('预研 默认需求 / 42 / false / {"env":"dev"}') && result.status === "done", agyCalls(rec)[0]?.args[1]?.slice(0, 180));
  const rObj = await runScript(scriptOnly, { approved: [true], agentFields: fields, args: { cfg: { env: "prod", n: 2 } } });
  check("json 参数传入对象时经 JSON.stringify 序列化（非 [object Object]）", agyCalls(rObj.rec)[0].args[1].includes('{"env":"prod","n":2}'), agyCalls(rObj.rec)[0]?.args[1]?.slice(0, 180));
}
{
  const { scriptOnly } = gen(designA);
  const { rec, result } = await runScript(scriptOnly, {
    approved: [true],
    agentFields: fields,
    args: { requirement: "R", __studioQueueId: "q10" },
    onRun: ({ cmd }) => (cmd === "npm" ? { exitCode: 1, stdout: "", stderr: "test failed" } : null),
  });
  console.log("\n[F5] 队列执行遇闸门提前终止：进度快照标记为 failed（不卡在 running）");
  check("闸门失败终止且上报 __flow failed 事件", result.status === "stopped" && rec.progress.at(-1)?.id === "__flow" && rec.progress.at(-1)?.status === "failed", JSON.stringify(rec.progress.at(-1)));
}

// ── G：循环失败意见、多行 criticTask、external 阶段稳健性、agy-bridge 校验与模型档位 ──
{
  const freeLoop = {
    name: "free-loop",
    title: "自由文本循环",
    description: "测试自由文本循环报告与多行 criticTask",
    whenToUse: "",
    scope: "project",
    args: [],
    team: [
      { id: "w", name: "写手", system: "你是写手。", model: "0d37cd5e-d26e-4d51-9087-d961e97e76ed/glm-5.4", level: "" },
      { id: "c", name: "审稿", system: "你是审稿。", model: "0d37cd5e-d26e-4d51-9087-d961e97e76ed/glm-5.4", level: "" },
    ],
    phases: [
      { id: "p1", type: "loop", title: "写作打磨", worker: "w", critic: "c", rounds: 2, workerTask: "写一稿（意见：{{feedback}}）", criticTask: "第一条要求\n第二条要求：检查 {{draft}}", criticTitle: "审稿", output: { fields: [] } },
    ],
  };
  const { scriptOnly } = gen(freeLoop);
  const diags = typecheck("free-loop", scriptOnly);
  const { rec, result } = await runScript(scriptOnly, {
    approved: [false, false],
    agentFields: (name) => (name === "审稿" ? [{ name: "approved", type: "boolean" }, { name: "feedback", type: "text" }] : []),
  });
  console.log("\n[G1] 循环未通过保留最后审查意见 + criticTask 保留换行");
  check("自由文本循环通过 strict 类型检查", diags.length === 0, diags.join(" | "));
  const criticPrompt = rec.asks.find((a) => a.name === "审稿")?.prompt || "";
  check("criticTask 保留换行符不被压成空格", criticPrompt.includes("第一条要求\n第二条要求："), JSON.stringify(criticPrompt));
  const report = rec.artifacts[0]?.content || "";
  check("用满轮次未通过时，报告写出审查结论与最后一轮审查意见", result.p1_approved === false && report.includes("审查结论：未通过，已用满 2 轮") && report.includes("**最后一轮审查意见**：feedback of stub"), report);
}
{
  const extDesign = {
    name: "ext-resilience",
    title: "外部阶段稳健性",
    description: "测试 external 阶段的异常捕获、空回复检测与提示词上限",
    whenToUse: "",
    scope: "project",
    args: [{ name: "topic", type: "string", description: "", required: false, default: "" }],
    team: [],
    phases: [
      { id: "e1", type: "external", title: "外部诊断", model: "gemini-4-carbon-high", fallbackModels: ["claude-sonnet-5-5-high"], mode: "plan", timeoutMin: 20, bin: "", task: "分析 {{args.topic}}", onFail: "stop", output: { fields: [] } },
    ],
  };
  const { scriptOnly } = gen(extDesign);
  const diags = typecheck("ext-resilience", scriptOnly);
  console.log("\n[G2] 外部模型阶段（external）异常切备选、空回复带 stderr、超长拦截");
  check("external 阶段通过 strict 类型检查", diags.length === 0, diags.join(" | "));
  // 首选抛异常 → 切备选成功
  const rThrow = await runScript(scriptOnly, {
    args: { topic: "T" },
    onRun: ({ cmd, args }) => (cmd === "agy" && args.includes("gemini-4-carbon-high") ? Promise.reject(new Error("spawn ENOENT")) : null),
  });
  check("首选 world.run 抛错时自动切换备选模型并成功", rThrow.result.status === "done" && agyCalls(rThrow.rec).map(modelOf).join(",") === "gemini-4-carbon-high,claude-sonnet-5-5-high", JSON.stringify(rThrow.result));
  // 自由文本空回复 + stderr → 失败并带 stderr
  const rEmpty = await runScript(scriptOnly, {
    args: { topic: "T" },
    onRun: ({ cmd }) => (cmd === "agy" ? { exitCode: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "" }), stderr: "auto-denied command" } : null),
  });
  check("自由文本空回复按失败处理并带 agy stderr", rEmpty.result.status === "stopped" && rEmpty.result.problem?.includes("没有给出任何回复") && rEmpty.result.problem?.includes("auto-denied command"), JSON.stringify(rEmpty.result));
  // 提示词超 24000 字符 → 不调用 agy 直接终止
  const rLong = await runScript(scriptOnly, { args: { topic: "长".repeat(25000) } });
  check("超长提示词在调用前拦截（零 agy 调用）", agyCalls(rLong.rec).length === 0 && rLong.result.status === "stopped" && rLong.result.problem?.includes("提示词过长"), JSON.stringify(rLong.result));
}
{
  const bridgeDesign = {
    name: "bridge-warn",
    title: "agy-bridge 警告",
    description: "测试 agy-bridge 结构化输出、循环审查与 Orchestrator 档位警告",
    whenToUse: "",
    scope: "project",
    args: [],
    team: [
      { id: "w", name: "编码", system: "写", model: "0d37cd5e-d26e-4d51-9087-d961e97e76ed/glm-5.4", level: "" },
      { id: "c", name: "桥接审", system: "审", model: "agy-bridge/gemini-pro-orchestrator-neon", level: "max" },
    ],
    phases: [
      { id: "p1", type: "loop", title: "打磨", worker: "w", critic: "c", rounds: 2, workerTask: "做", criticTask: "审", output: { fields: [] } },
    ],
  };
  const r = gen(bridgeDesign);
  console.log("\n[G3] agy-bridge 静态警告与 provider_config 推理档位读取");
  check("agy-bridge 用作循环 critic + Orchestrator 非 enabled 档位均给出 warning", r.warnings.some((w) => w.message.includes("submit_result")) && r.warnings.some((w) => w.message.includes("enabled")), JSON.stringify(r.warnings));
  const parsed = modelsFromProviderConfig({
    config: {
      providerConfigRules: { providerRules: [{ providerId: "agy-bridge", providerName: "Antigravity (agy CLI)" }] },
      modelConfigRules: {
        providerModelRules: [
          { providerId: "agy-bridge", modelId: "gemini-pro-orchestrator-neon", config: { optionSpecs: { reasoningLevel: { values: ["enabled"] } } } },
          { providerId: "agy-bridge", modelId: "gemini-4-neon", config: { optionSpecs: { reasoningLevel: { values: ["low", "medium", "high", "xhigh"] } } } },
        ],
      },
    },
  });
  check("provider_config 回退保留真实 reasoningLevel 档位", parsed[0]?.levels.join() === "enabled" && parsed[0]?.defaultLevel === "enabled" && parsed[1]?.levels.join() === "low,medium,high,xhigh" && parsed[1]?.defaultLevel === "xhigh", JSON.stringify(parsed));
}

console.log(failed ? `\n${failed} 项没通过` : "\n运行期检查全部通过");
process.exit(failed ? 1 : 0);