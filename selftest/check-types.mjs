import { designA, designB, designC, designD, designE } from "./designs.mjs";
import { gen, typecheck, runScript } from "./harness.mjs";
let bad = 0;
for (const [name, d] of [["A", designA], ["B", designB], ["C", designC], ["D", designD], ["E", designE]]) {
  const r = gen(d);
  console.log(`\n===== design ${name} (${d.name}): ok=${r.ok} errors=${JSON.stringify(r.errors)} blockers=${JSON.stringify(r.saveBlockers)} warnings=${r.warnings.map((w) => w.message).join(" | ")}`);
  if (!r.ok) {
    bad++;
    continue;
  }
  const diags = typecheck(d.name, r.scriptOnly);
  console.log(`typecheck: ${diags.length ? diags.length + " diagnostics" : "clean (strict)"}`);
  for (const x of diags.slice(0, 10)) console.log("   " + x);
  bad += diags.length;
}
// 诊断以前只打出来、不影响退出码：生成脚本带着类型错误，自检照样“全部通过”。现在有诊断就算没通过
console.log(bad ? `\n${bad} 项没通过` : "\n类型检查全部通过");
process.exit(bad ? 1 : 0);
