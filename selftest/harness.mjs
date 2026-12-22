// 测试台：用 VS Code 自带的 TypeScript 在 strict 下给生成的脚本做真正的类型检查，
// 再把脚本转成 JS、配上假的 world / agent 跑一遍，看成功和失败路径走得对不对。
import { createRequire } from "node:module";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { generate } from "../lib/generate.mjs";
const require = createRequire(import.meta.url);

// 用 VS Code（或 CodeBuddy）自带的 TypeScript：本机没有全局安装，也不该为测试联网装包
function loadTypeScript() {
  const local = process.env.LOCALAPPDATA || "";
  const roots = [join(local, "Programs", "Microsoft VS Code"), join(local, "Programs", "CodeBuddy CN")];
  for (const root of roots) {
    let dirs = [];
    try {
      dirs = readdirSync(root);
    } catch {
      continue;
    }
    for (const d of dirs) {
      const lib = join(root, d, "resources", "app", "extensions", "node_modules", "typescript", "lib", "typescript.js");
      try {
        return require(lib);
      } catch {
        /* 这个目录里没有 */
      }
    }
  }
  throw new Error("没找到 TypeScript：需要本机装有 VS Code 或 CodeBuddy");
}
const ts = loadTypeScript();
const dir = join(tmpdir(), "workflow-studio-selftest") + "/";

export function typecheck(name, script) {
  mkdirSync(dir, { recursive: true });
  copyFileSync(new URL("./facade.d.ts", import.meta.url), `${dir}facade.d.ts`);
  const file = `${dir}${name}.ts`;
  fs.writeFileSync(file, `async function __workflow(): Promise<unknown> {\n${script}\n}\n`);
  const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true };
  const program = ts.createProgram([file, `${dir}facade.d.ts`], options);
  const diags = ts.getPreEmitDiagnostics(program).filter((d) => d.file?.fileName !== `${dir}facade.d.ts`);
  return diags.slice(0, 12).map((d) => {
    const pos = d.file ? d.file.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
    const text = d.file ? d.file.text.split("\n")[pos.line].trim().slice(0, 110) : "";
    return `${d.file?.fileName.split("/").pop()}:${pos.line + 1} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}  |  ${text}`;
  });
}

// JSON Schema → 字段声明（和生成器的 fieldSchema 相反）
export function fieldsOf(schema) {
  return Object.entries(schema.properties || {}).map(([name, p]) => ({
    name,
    description: p.description || "",
    type: p.type === "number" ? "number" : p.type === "boolean" ? "boolean" : p.type === "array" ? (p.items?.type === "object" ? "object-list" : "string-list") : "text",
    ...(p.items?.type === "object" ? { fields: fieldsOf(p.items) } : {}),
  }));
}

// 按字段声明造一份合法产出
export function sampleOf(fields, bag) {
  const o = {};
  for (const f of fields) {
    if (f.type === "number") o[f.name] = 7;
    else if (f.type === "boolean") o[f.name] = f.name === "approved" ? bag.approved.shift() ?? true : true;
    else if (f.type === "string-list") o[f.name] = [`${f.name}-1`, `${f.name}-2`];
    else if (f.type === "object-list") o[f.name] = [sampleOf(f.fields, bag)];
    else o[f.name] = `${f.name} of ${bag.tag}`;
  }
  return o;
}

export async function runScript(script, scenario = {}) {
  const js = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const rec = { phases: [], runs: [], logs: [], artifacts: [], asks: [], approvals: [], progress: [] };
  const bag = { tag: scenario.tag || "stub", approved: scenario.approved ? [...scenario.approved] : [] };
  const world = {
    async run(cmd, args = [], opts = {}) {
      rec.runs.push({ cmd, args, opts });
      const custom = scenario.onRun?.({ cmd, args, opts, rec, bag });
      if (custom) return custom;
      if (cmd === "agy") {
        const model = args[args.indexOf("--model") + 1];
        if (scenario.downModels?.includes(model)) throw new Error(`spawn agy ENOENT (stub) for ${model}`);
        const schemaAt = args.indexOf("--json-schema");
        const out = { conversation_id: "c1", status: "SUCCESS", response: `reply of ${model}`, duration_seconds: 3, usage: { total_tokens: 100 } };
        if (schemaAt >= 0) out.structured_output = scenario.shape ? scenario.shape(JSON.parse(args[schemaAt + 1]), args, bag) : sampleOf(fieldsOf(JSON.parse(args[schemaAt + 1])), bag);
        return { exitCode: 0, stdout: JSON.stringify(out), stderr: "" };
      }
      if (cmd === "node" && args[0] === "-e" && args[1].startsWith("/*studio-runtime*/")) {
        // 进度写入器（3 个实参：queueId、事件 JSON）记下事件；取消轮询器（1 个实参）按场景回 go / cancel
        if (args.length > 3) {
          rec.progress.push(JSON.parse(args[3]));
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }
        return { exitCode: 0, stdout: scenario.cancel ? "cancel" : "go", stderr: "" };
      }
      return { exitCode: scenario.gateExit ?? 0, stdout: "gate ok", stderr: "" };
    },
  };
  const agent = (name) => ({ ask: async (prompt) => { rec.asks.push({ name, prompt }); const af = scenario.agentFields?.(name); return af?.length ? sampleOf(af, bag) : "agent reply"; } });
  const fn = new Function("phase", "world", "log", "artifact", "agent", "files", "git", "args", "run", "report", "model", `return (async () => {\n${js}\n})()`);
  let result;
  try {
    result = await fn((n) => rec.phases.push(n), world, (m) => rec.logs.push(m), { markdown: async (id, content, o) => { rec.artifacts.push({ id, content, primary: o?.primary }); return { id, version: 1 }; } }, agent, { glob: async (p) => scenario.glob || [], read: async () => scenario.progressText ?? "" }, { changedFiles: async () => scenario.glob || [], status: async () => ({ clean: true, staged: [], unstaged: [], untracked: [] }) }, scenario.args || { requirement: "R" }, { id: "r1", ...(scenario.resumedFrom ? { resumedFrom: scenario.resumedFrom } : {}) }, () => {}, (id) => ({ modelRef: id }));
  } catch (e) {
    result = { __threw: String(e?.message || e) };
  }
  return { rec, result };
}

export function gen(design) {
  const r = generate(design);
  return { ...r, scriptOnly: r.script, savedOnly: r.saved };
}
