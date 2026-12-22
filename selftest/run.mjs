// 改了 lib/、studio.mjs 或 server.mjs 之后跑一次：node selftest/run.mjs
// 五步：生成脚本的严格类型检查 → 假 world/agent 跑成功与失败路径 → agy“成功却空回复”的分支 →
//       MCP 服务器（真进程 + 临时工作区）→ 设计器服务的队列路由（真 HTTP + 临时工作区）。
// 用的是 VS Code / CodeBuddy 自带的 TypeScript，不需要联网装包，也不会调用任何模型。
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

let bad = 0;
for (const name of ["check-types.mjs", "check-runtime.mjs", "check-empty-reply.mjs", "check-mcp.mjs", "check-server.mjs"]) {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL(name, import.meta.url))], { stdio: "inherit" });
  if (r.status !== 0) bad++;
}
console.log(bad ? `\nselftest：${bad} 项没通过` : "\nselftest：全部通过");
process.exit(bad ? 1 : 0);
