---
description: 打开工作流工作台 / 设计器（本地网页）
argument-hint: "[工作区目录]"
skills: workflow-studio
---

Use the `workflow-studio` skill for this request:

$ARGUMENTS

Start the studio web server for this workspace exactly as the skill's section 1 describes (run its `server.mjs` with `--project` set to the current workspace unless the arguments name another one), refresh `<workspace>/.zcode/workflow-studio/models.json` from `ListModels`, then hand the user the full URL including the `#token=` fragment — or open it in the built-in browser via the browser-use skill if they asked for that. If the server is already running, reuse it and say so. Report the workspace the studio is attached to, note any existing archived designs/queue items, and remind them they can enqueue runs from the page (输出 → 保存并排队运行) and say "执行工作流队列" to have them executed.
