// server.mjs 的队列路由行为：真进程、真 HTTP（前台模式），对着一个临时工作区。
// 改了 server.mjs 或 lib/queue-file.mjs 之后跑一次：node selftest/check-server.mjs
import { spawn } from "node:child_process";
import { rmSync, mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const project = join(tmpdir(), `studio-server-selftest-${process.pid}`);
mkdirSync(join(project, ".zcode", "workflows"), { recursive: true });
// POST /api/queue 先验证工作流文件存在：放一个最小的 .dwf.ts
writeFileSync(join(project, ".zcode", "workflows", "alpha.dwf.ts"), '/* zcode-workflow\ndescription: probe\n*/\nreturn { status: "done" };\n');

const child = spawn(process.execPath, [SERVER, "--project", project, "--foreground"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
let stderr = "";
child.stderr.on("data", (c) => (stderr += c));
const exited = new Promise((resolve) => child.once("exit", resolve));

let failed = 0;
const check = (label, cond, detail = "") => {
  if (!cond) failed++;
  console.log(`${cond ? "  ok  " : "  FAIL"}  ${label}${cond ? "" : "  → " + detail}`);
};
try {
  const { port, token, version: serverVersion } = await (async () => {
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        return JSON.parse(readFileSync(join(project, ".zcode", "workflow-studio", "server.json"), "utf8"));
      } catch {}
    }
    throw new Error(`server did not start: ${stderr.slice(-400)}`);
  })();
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../.zcode-plugin/plugin.json", import.meta.url)), "utf8"));
  const api = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "x-studio-token": token, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  const ctx = await api("GET", "/api/context");
  check("server.json 与 /api/context 报出与 plugin.json 一致的版本号", serverVersion === manifest.version && ctx.status === 200 && ctx.body?.version === manifest.version, `${serverVersion} / ${ctx.body?.version} vs ${manifest.version}`);

  const post = await api("POST", "/api/queue", { scope: "project", name: "alpha", args: { requirement: "R" } });
  check("排队一项", post.status === 200 && post.body.status === "pending", JSON.stringify(post.body));

  const rush = await api("PATCH", "/api/queue", { id: post.body.id, rush: true });
  check("插队", rush.status === 200 && rush.body.rush === true, JSON.stringify(rush.body));

  const run = await api("PATCH", "/api/queue", { id: post.body.id, status: "running" });
  const runUpdate = await api("PATCH", "/api/queue", { id: post.body.id, runId: "dwfrun-new", note: "Amend 换号" });
  check("省略 status 仅更新 runId/note 保持原状态", runUpdate.status === 200 && runUpdate.body.status === "running" && runUpdate.body.runId === "dwfrun-new", JSON.stringify(runUpdate.body));
  const emptyPatch = await api("PATCH", "/api/queue", { id: post.body.id });
  check("空 patch 被拒绝（400）", emptyPatch.status === 400, JSON.stringify(emptyPatch.body));
  const cancel = await api("PATCH", "/api/queue", { id: post.body.id, cancel: true });
  const flag = join(project, ".zcode", "workflow-studio", "runs", `${post.body.id}.cancel`);
  check("运行中的项写取消标志和取消中标记", cancel.status === 200 && existsSync(flag) && cancel.body.cancelRequested === true, JSON.stringify(cancel.body));

  const bad = await api("PATCH", "/api/queue", { id: "nope", status: "done" });
  check("不存在的队列项 404", bad.status === 404);

  const progress = await api("GET", "/api/progress");
  check("进度接口返回快照列表", progress.status === 200 && Array.isArray(progress.body.snapshots), JSON.stringify(progress.body).slice(0, 120));

  // 设计清单：每个设计带 hasWf（对应的工作流文件还在不在），下拉框标注“僵尸设计”靠它
  const putDesign = await api("PUT", "/api/designs/file", { name: "alpha-design", design: { name: "alpha-design", scope: "project" } });
  check("保存一个设计", putDesign.status === 200, JSON.stringify(putDesign.body));
  const noWf = await api("GET", "/api/designs");
  check("清单标注无工作流的设计（hasWf=false，names 照旧返回）", noWf.status === 200 && noWf.body.designs?.[0]?.file === "alpha-design" && noWf.body.designs?.[0]?.hasWf === false && noWf.body.names?.length === 1, JSON.stringify(noWf.body).slice(0, 200));
  writeFileSync(join(project, ".zcode", "workflows", "alpha-design.dwf.ts"), "/* zcode-workflow\ndescription: probe\n*/\n");
  const withWf = await api("GET", "/api/designs");
  check("工作流建好后 hasWf 变 true", withWf.body.designs?.[0]?.hasWf === true, JSON.stringify(withWf.body).slice(0, 200));
  const delDesign = await api("DELETE", "/api/designs/file?name=alpha-design");
  check("删除设计", delDesign.status === 200);

  const writeBack = await api("PATCH", "/api/queue", { id: post.body.id, status: "cancelled", note: "用户在网页取消" });
  const qd = JSON.parse(readFileSync(join(project, ".zcode", "workflow-studio", "queue.json"), "utf8"));
  check("回写 cancelled 清掉标志和取消中标记", writeBack.status === 200 && qd.items[0].status === "cancelled" && !existsSync(flag), JSON.stringify(qd.items[0]));

  const lock = join(project, ".zcode", "workflow-studio", "queue.json.lock");
  writeFileSync(lock, "fresh");
  const during = await api("PATCH", "/api/queue", { id: post.body.id, status: "failed" });
  check("新写的锁挡住并发写（423），过期后才被接管", during.status === 423, `status=${during.status} ${JSON.stringify(during.body)}`);

  const noToken = await fetch(`http://127.0.0.1:${port}/api/queue`);
  check("API 要 token", noToken.status === 401);
} catch (e) {
  failed++;
  console.log(`  FAIL  自检自身抛错 → ${e?.stack || e}`);
} finally {
  child.kill();
  await exited;
  rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(failed ? `\n${failed} 项没通过` : "\n服务器路由检查全部通过");
process.exit(failed ? 1 : 0);
