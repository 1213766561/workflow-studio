// agy “成功”却什么都不给（Windows 10 上 auto 模式的真实表现）：要按失败处理，并带上 agy 的说明
import { designE } from "./designs.mjs";
import { gen, runScript } from "./harness.mjs";
const d = JSON.parse(JSON.stringify(designE));
d.team[0].agyMode = "auto";
const { scriptOnly } = gen(designE);
const silent = () => ({ exitCode: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "", duration_seconds: 6, denied_actions: [{ action: "command" }] }), stderr: "warning: --mode auto is not available: sandboxing on Windows requires Windows 11 24H2 or later; continuing in the default mode." });
const { rec, result } = await runScript(scriptOnly, { onRun: ({ cmd, args }) => (cmd === "agy" && args[1].includes("【角色】甲") ? silent() : null) });
const ok = result.status === "stopped" && result.phase === "甲长篇大论" && result.problem.includes("没有给出任何回复") && result.problem.includes("Windows 11 24H2");
console.log(ok ? "  ok  " : "  FAIL", "自由文本：空回复按失败处理并带 agy 说明", "", JSON.stringify(result).slice(0, 260));
process.exit(ok ? 0 : 1);
