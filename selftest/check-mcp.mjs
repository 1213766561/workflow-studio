// studio.mjs（MCP 服务器）的行为：真进程、真队列文件，只对着一个临时工作区。
// 改了 studio.mjs 或 lib/queue-file.mjs 之后跑一次：node selftest/check-mcp.mjs
import { spawn } from "node:child_process";
import { rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const project = join(tmpdir(), `studio-mcp-selftest-${process.pid}`);
const studioDir = join(project, ".zcode", "workflow-studio");
mkdirSync(studioDir, { recursive: true });
const writeQueue = (items) => writeFileSync(join(studioDir, "queue.json"), `${JSON.stringify({ seq: items.length, items }, null, 2)}\n`);

const child = spawn(process.execPath, [join(HERE, "..", "studio.mjs")], {
  env: { ...process.env, ZCODE_PROJECT_DIR: project },
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
let stderr = "";
child.stderr.on("data", (c) => (stderr += c));
const pending = new Map();
let nextId = 0;
createInterface({ input: child.stdout }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  const settle = pending.get(m.id);
  if (settle) {
    pending.delete(m.id);
    settle(m);
  }
});
const rpc = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
const call = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  return { text: r.result?.content?.[0]?.text ?? JSON.stringify(r), isError: r.result?.isError === true };
};
const exited = new Promise((resolve) => child.once("exit", resolve));

let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "  ok  " : "  FAIL"}  ${label}${cond ? "" : "  → " + detail}`);
};
try {
  for (const deadline = Date.now() + 10_000; !stderr.includes("ready") && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
  check("服务器就绪并报出工作区", stderr.includes("ready") && stderr.includes("workspace:"), stderr.slice(0, 120));

  const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "selftest", version: "0" } });
  const manifest = JSON.parse(readFileSync(join(HERE, "..", ".zcode-plugin", "plugin.json"), "utf8"));
  check("握手且版本号与 plugin.json 一致", init.result?.serverInfo?.name === "workflow-studio-mcp" && init.result?.serverInfo?.version === manifest.version, JSON.stringify(init.result?.serverInfo));
  const marketPath = join(HERE, "..", "..", "marketplace.json");
  if (existsSync(marketPath)) {
    const market = JSON.parse(readFileSync(marketPath, "utf8"));
    const entry = market.plugins?.find((p) => p.name === manifest.name);
    check("marketplace.json 版本号一致", entry?.version === manifest.version, JSON.stringify(entry?.version));
  }
  const snapPath = join(HERE, "..", "..", "plugin-manifests", manifest.name, "plugin.json");
  if (existsSync(snapPath)) {
    const snap = JSON.parse(readFileSync(snapPath, "utf8"));
    check("plugin-manifests 快照与 plugin.json 一致", JSON.stringify(snap) === JSON.stringify(manifest), `${snap.version} vs ${manifest.version}`);
  }
  const tools = (await rpc("tools/list")).result.tools.map((t) => t.name);
  check("三个工具", tools.join() === "studio_queue_next,studio_queue_patch,studio_queue_status", tools.join());

  // 没有队列文件时：可读的提示，不是内部错误
  const empty = await call("studio_queue_next", {});
  check("没有队列文件时给出指引", empty.isError && empty.text.includes("还没有工作流队列"), empty.text.slice(0, 120));

  // 排队两项，领取第一项
  writeQueue([
    { id: "q1", ts: 1, action: "run", scope: "project", name: "alpha", args: { requirement: "R" }, status: "pending", runId: null, note: null, updatedAt: 1 },
    { id: "q2", ts: 2, action: "run", scope: "global", name: "beta", args: {}, status: "pending", runId: null, note: null, updatedAt: 2 },
  ]);
  const claim = await call("studio_queue_next", {});
  check("领取 q1 并给出 CreateWorkflow 指引（含 __studioQueueId）", !claim.isError && claim.text.includes("q1") && claim.text.includes("__studioQueueId") && !claim.text.includes("q2 ·"), claim.text.slice(0, 160));
  const qd1 = JSON.parse(readFileSync(join(studioDir, "queue.json"), "utf8"));
  check("q1 在文件里已标 running，q2 仍待运行", qd1.items.find((x) => x.id === "q1").status === "running" && qd1.items.find((x) => x.id === "q2").status === "pending", JSON.stringify(qd1.items.map((x) => x.status)));

  // 两路并发领取：剩下的 pending 只有一项，恰好一方领到，另一方空手
  writeQueue([
    { id: "q1", ts: 1, action: "run", scope: "project", name: "alpha", args: {}, status: "running", runId: null, note: null, updatedAt: 1 },
    { id: "q2", ts: 2, action: "run", scope: "global", name: "beta", args: {}, status: "pending", runId: null, note: null, updatedAt: 2 },
  ]);
  const [a, b] = await Promise.all([call("studio_queue_next", {}), call("studio_queue_next", {})]);
  const got = [a.text, b.text].filter((t) => t.includes("q2"));
  check("两路并发只领取到一次 q2，另一方空手而归", got.length === 1 && (a.text.includes("没有待运行") || b.text.includes("没有待运行")), a.text.slice(0, 60) + " ‖ " + b.text.slice(0, 60));

  // 回写：running → done + runId，runs.json 同步
  const patch = await call("studio_queue_patch", { id: "q2", status: "done", runId: "run-9", note: "顺利" });
  check("回写 done + runId", !patch.isError && patch.text.includes("run-9"), patch.text);
  const runs = JSON.parse(readFileSync(join(studioDir, "runs.json"), "utf8"));
  check("runs.json 记了一条", runs[0].runId === "run-9" && runs[0].status === "done", JSON.stringify(runs));

  // 取消：运行中的项写标志文件，UI/脚本读它
  await call("studio_queue_patch", { id: "q2", status: "running" });
  const cancel = await call("studio_queue_patch", { id: "q2", cancel: true });
  check("取消写入标志文件", !cancel.isError && existsSync(join(studioDir, "runs", "q2.cancel")), cancel.text.slice(0, 120));
  const qd2 = JSON.parse(readFileSync(join(studioDir, "queue.json"), "utf8"));
  check("队列项带上取消中标记", qd2.items.find((x) => x.id === "q2").cancelRequested === true, JSON.stringify(qd2.items[1]));
  const after = await call("studio_queue_patch", { id: "q2", status: "cancelled", note: "用户在网页取消" });
  check("回写 cancelled 清掉标志和取消中标记", !after.isError && !existsSync(join(studioDir, "runs", "q2.cancel")) && JSON.parse(readFileSync(join(studioDir, "queue.json"), "utf8")).items.find((x) => x.id === "q2").cancelRequested === undefined, after.text);

  // 仅更新 runId + note（省略 status，常见于 AmendWorkflow 换运行号）：保持原状态并同步 runs.json
  await call("studio_queue_patch", { id: "q2", status: "running", runId: "run-9" });
  const amendPatch = await call("studio_queue_patch", { id: "q2", runId: "run-10", note: "Amend 续跑" });
  const qdAmend = JSON.parse(readFileSync(join(studioDir, "queue.json"), "utf8")).items.find((x) => x.id === "q2");
  const runsAmend = JSON.parse(readFileSync(join(studioDir, "runs.json"), "utf8"));
  check("省略 status 仅更新 runId/note 保持原状态并写 runs.json", !amendPatch.isError && qdAmend.status === "running" && qdAmend.runId === "run-10" && runsAmend[0].runId === "run-10", amendPatch.text + " | " + JSON.stringify(qdAmend));

  // 非法回写被拒绝
  const bad = await call("studio_queue_patch", { id: "q2", status: "finished" });
  check("不认识的状态被拒绝", bad.isError && bad.text.includes("状态不合法"), bad.text.slice(0, 80));

  // 孤儿运行进度检测：队列里没有该项但进度快照显示仍在运行
  mkdirSync(join(studioDir, "runs"), { recursive: true });
  writeFileSync(join(studioDir, "runs", "q99.progress.json"), JSON.stringify({ queueId: "q99", status: "running", updatedAt: Date.now(), phases: [{ id: "p1", title: "孤儿阶段", status: "running" }] }));

  // 状态总览
  const status = await call("studio_queue_status", {});
  check("状态总览带计数、当前阶段与孤儿运行进度提示", !status.isError && status.text.includes("队列：") && status.text.includes("q99") && status.text.includes("孤儿阶段"), status.text.slice(0, 300));

  // 领空
  const dry = await call("studio_queue_next", {});
  check("队列清空后说明没有待运行", !dry.isError && dry.text.includes("没有待运行"), dry.text.slice(0, 80));

  // 参数校验
  const badLimit = await call("studio_queue_next", { limit: 99 });
  check("limit 越界被拒绝", badLimit.isError && badLimit.text.includes("limit"), badLimit.text.slice(0, 80));
} catch (e) {
  failed++;
  console.log("  FAIL  自检自身抛错 → " + (e?.stack || e));
} finally {
  child.stdin.end();
  await exited;
  rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(failed ? `\n${failed} 项没通过` : "\nMCP 服务器检查全部通过");
process.exit(failed ? 1 : 0);
