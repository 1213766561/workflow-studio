---
name: workflow-studio
description: 可视化工作流工作台 / 设计器——本地网页，用来给 agent 团队逐个角色指定模型、用表单编排阶段流程、生成并保存 ZCode 工作流脚本、排队运行。当用户说“打开工作流工作台”“启动工作台”“工作流控制台”“打开工作流设计器”“工作流界面”“可视化工作流”“workflow studio”“管理 agent 团队”“给团队指定模型”“刷新模型列表”时启动它；当用户说“执行工作流队列”“运行排队的任务”“处理队列”时代为启动队列里的运行。
---

# 工作流工作台 / 设计器（workflow-studio）

本地网页 + 零依赖 Node 服务（Node 18+）。用户在网页里完成：定义团队角色（每个角色固定模型和推理强度）→ 编排阶段 → 生成 `.dwf.ts` 工作流脚本并保存 → 把“运行”请求排进队列。

**启动工作流的接口只存在于会话内部**，网页调不到，所以队列要由你来执行。这是本技能存在的两个理由：把界面开起来，把队列跑起来。本插件的 MCP 服务器（studio）提供了三个队列工具：`studio_queue_next`（领取）、`studio_queue_patch`（回写/取消）、`studio_queue_status`（概览）——见第 2 节。

注意分寸：用户只是让你做单文件小修且未提工作台/工作流时，即使本技能已加载，也直接完成任务，不要强行起工作台或预制设计。

## 1. 启动 / 打开界面（标准四步）

用户说“启动工作台 / 打开工作流控制台 / 打开工作流设计器”时，完整执行下面四步（不要只起服务就交回空页面）：

1. **启动服务**：
   ```bash
   node "${ZCODE_PLUGIN_ROOT}/server.mjs" --project "<工作区目录>"
   ```
   （`${ZCODE_PLUGIN_ROOT}` 是本插件的安装目录；如果路径未替换，在插件的 `skills/workflow-studio/` 上层目录找 `server.mjs`。）
   - 命令只是启动代理，把真正的服务拉到后台（Windows 上经 WMI 在作业对象之外创建，**不会随工具调用或会话收尾退出**），就绪后打印一行 JSON：`{"url": "http://127.0.0.1:端口/#token=…", "port", "token", "pid", "reused", "detached"}`。
   - 已在运行时：版本不旧于当前插件则直接复用（`reused: true`）；若检测到更旧版本的服务在跑，会自动停掉旧进程并在同端口、同 token 上拉起新版（输出带 `upgradedFrom`，不打断正在跑的工作流）。
   - 每个工作区独立一个服务，端口和 token 按工作区固定（token 存 `.zcode/workflow-studio/token`），重启后地址不变，旧浏览器页签刷新即可恢复。
   - 同一信息写入 `<工作区>/.zcode/workflow-studio/server.json`；后续调 HTTP 接口把 token 放请求头 `X-Studio-Token`。
   - `detached: false` 把随附 `warning` 告诉用户；打印 `error` 读随附 `log`（`workflow-studio/server.out.log` 末尾），不要反复重启。
   ```bash
   node "${ZCODE_PLUGIN_ROOT}/server.mjs" --project "<目录>" --status   # 是否在跑
   node "${ZCODE_PLUGIN_ROOT}/server.mjs" --project "<目录>" --stop     # 停止
   ```
2. **全量刷新 `models.json`**（启动后必做，别省）：
   没有 `models.json` 时界面退回去读 `~/.zcode/v2/provider_config.json`，**那份是不全的**——账号套餐里的模型（`account:…`）和部分动态渠道不在里面。调一次 `ListModels`，把**全部**结果写成 `<工作区>/.zcode/workflow-studio/models.json`（无需重启服务，刷新页面即生效）：
   ```json
   {
     "updatedAt": "2026-12-02T08:00:00Z",
     "models": [
       { "id": "providerId/modelId", "provider": "providerId", "providerName": "提供方名称", "label": "modelId",
         "levels": ["low", "high", "max"], "defaultLevel": "max", "current": true }
     ]
   }
   ```
   `id` 原样用 `ListModels` 返回的 `providerId/modelId`（带冒号照写）；`levels` / `defaultLevel` 照它的值；只给**当前会话模型**标 `current: true`（不要沿用旧文件里过期的 `current`）。用户说“刷新模型列表”或“选不到账号里的模型”时重做这一步。
3. **盘点旧存档并告知用户**：
   看一眼 `designs/` 和 `queue.json`；工作区的设计存档与运行记录跨任务保留，若里面是上一个任务的旧设计/历史记录，主动向用户说明，免得误以为串任务。
4. **预制/更新当前任务的设计并交付地址**：
   - 若当前会话已有明确任务或方案，直接拆分角色与阶段、写好 `description` / `whenToUse` / 团队 / 阶段并通过 `PUT /api/designs/file` 落盘，再向用户汇报结构差异，不要让用户面对空界面从零搭。
   - **更新已有设计前先 `GET /api/designs/file` 读出当前内容**，只改需要变动的字段，避免整份覆盖冲掉用户在网页里刚调过的团队模型或角色配置。
   - 把**完整 url（含 `#token=`）**给用户，或按需在浏览器打开。界面支持哈希直达指定设计与页签：`http://127.0.0.1:<端口>/#token=<token>&design=<设计名>&tab=flow`（`tab` 可选 `team`/`flow`/`output`/`run`）；在已打开的页签里切换设计时，用下拉框（`getByRole("combobox", { name: "打开已保存的设计" }).selectOption("<设计名>")`）最稳。
   - 写完设计提醒用户：顶栏「已自动保存」只存设计 JSON，**要点「输出 → 保存并排队运行」**才会生成 `.dwf.ts` 并加入队列。

### 预制设计与 HTTP 接口要点

- `POST /api/preview` 请求体为 `{ "design": { … } }`，返回 `{ ok, errors, saveBlockers, warnings, script, saved }`。**落盘 `.dwf.ts` 必须用 `saved` 字段**（带 `/* zcode-workflow */` 元数据头）；`script` 不带头，`CreateWorkflow({ saved })` 会拒收。
- `PUT /api/designs/file` 请求体为 `{ "name": "<名>", "design": { … } }`（`name` 在顶层）；`PUT /api/workflows/file` 为 `{ "scope", "name", "source", "overwrite": true }`。
- **Git Bash 中文编码坑**：在 Windows Git Bash 里给 `curl -d` 或 `node -e` 内联中文字面量会被按 GBK 转坏成乱码。含中文的请求体先用文件工具写成 UTF-8 文件，再 `curl --data-binary @文件` 或由脚本读取提交。
- **设计 JSON 里的 Windows 路径**：反斜杠需正确转义（JSON 字符串里写双反斜杠 `\\`），或直接用正斜杠 `/`；带参数开关的命令闸门排队前建议本地试跑一次渲染后的完整命令。
- **闸门命令保持简短**：流程条节点会展示完整命令行，几百字符的内联命令会撑爆流程图；复杂命令收进短名脚本，闸门只调脚本入口，并按真实耗时设置 `timeoutMs`。长流程里把关键编译/验证闸门尽量提前或与用户确认资源窗口，避免跑数小时后在末尾撞环境占用。
- **阶段与角色语义**：
  - 同一个角色 `id` 被多个阶段引用时对应同一个子 agent、**共享上下文**；希望某阶段干净启动就另立角色。
  - 循环打磨第 1 轮执行者先跑，此时 `{{feedback}}` 为 `"无"`，任务说明里写清第 1 轮如何自查；循环用满轮次仍未通过时，报告会自动附带最后一轮审查意见。
  - 角色的 `tools` 仅用于「同步到 agents 目录」，不会写入工作流脚本的 `PERSONA`。
  - 预制设计时不要擅自跨供应商挑模型，默认用当前会话模型，由用户在团队页调整。

## 2. 执行队列

用户说“执行工作流队列”，或在界面点了“保存并排队运行”后回来，优先用插件的三个 MCP 工具（仅在插件未加载时退回手工读写 `queue.json`）：

1. **领取**：调 `studio_queue_next`（默认领 1 项，最多 5）。原子操作——两个会话同时领取也各得各的。
   - **领到后先核对**：① 确认 `name`（用户可能在界面另存/改名，照队列项的名字启动，不要硬改回）；② 读对应的 `.dwf.ts` 核对 `MODELS` / `AGY_ROLES` 是否符合预期（避免界面自动保存或未刷新模型列表带来偏差）；③ 队列为空时如实告诉用户先在界面点排队，不要私自替用户排队（除非用户明确说“保存并排队运行”等直接授权）。
2. **启动**：按指引逐项调 `CreateWorkflow({ saved: { name, args: { ...args, __studioQueueId: "<id>" } } })`。**`args` 原样带上并附加 `__studioQueueId`**——生成脚本靠它上报进度、感知取消（生成器已在元数据头自动声明 `__studioQueueId`）。两个作用域有同名工作流时改用 `path` 传绝对路径（`.zcode/workflows/<name>.dwf.ts` 或 `~/.zcode/workflows/<name>.dwf.ts`）加 `args`，用 `path` 前先加载 `dynamic-workflows` 技能。
3. **回写**：
   - 启动后即可用 `studio_queue_patch` 回写 `status: "running"` 与 `runId`；中途因 `AmendWorkflow` 换 `runId` 时，可直接调用 `studio_queue_patch({ id, runId, note })`（可省略 `status` 保持当前状态）。
   - 完成通知到达后，回写终态（`done` / `failed` / `cancelled`）、`runId` 和一句话 `note`。**关键闸门未通过按 `failed` 回写并说明原因**，不要标 `done`；参数控制的演练单（如 `apply=false`）若按设计正常结束且退出码 0，可回写 `done`。用户拒绝确认窗口回写 `cancelled`。
   - 若队列项在运行中被手工删除导致 `studio_queue_patch` 报“队列项不存在”，不要重建队列项（有双跑风险），直接汇报终态或按需补录 `.zcode/workflow-studio/runs.json`。
4. **进度与跨会话查询**：脚本逐阶段写入 `<工作区>/.zcode/workflow-studio/runs/<id>.progress.json`，界面每 5 秒刷新。用户问进度调 `studio_queue_status`。注意 `CreateWorkflow` 完成通知只发给发起运行的会话，跨会话询问结果时主动调 `ListWorkflowRuns` / `GetWorkflowRun` 核查。
5. **取消与卡顿判断**：
   - 用户在界面点「取消运行」→ 写取消标志 → 脚本在**下一个阶段边界**优雅收尾并返 `status: "cancelled"` → 回写 `cancelled`。卡在长子任务时按用户要求硬停再回写 `cancelled`。
   - 收到 `workflow-stall`（`server_error` 退避）只是提示，运行会自动重试，先用 `GetWorkflowRun` 看健康状态再决定是否换模型；用户手动停掉的运行（`stop_reason: user`）不要私自 `Resume` 或 `Amend`。

### 编译诊断与 `AmendWorkflow` 续跑要点

- **编译诊断**：`CreateWorkflow` 返回诊断时什么都没运行。按 `dynamic-workflows` 规则改它指出的脚本文件，再用 `path` 重交。改完告诉用户改了什么——界面再次保存设计会覆盖手改，长期修复要同步改设计。
- **`AmendWorkflow` 续跑与换模型**：
  - 续跑应改运行草稿副本（`.zcode/workflow-drafts/<名>.dwf.ts`），不要改 `.zcode/workflows/` 后盲提交；若换了角色模型，同步改设计 JSON 与已存 `.dwf.ts`（防下次界面重生成打回）。
  - **`AmendWorkflow` 不会转发原 `CreateWorkflow` 的 `args`**：生成器已对声明了默认值的参数生成兜底值，但**无默认值的必填参数**续跑前需在草稿里补定实值，否则续跑会拿到空串或 `NaN`。
  - 生成器在 `run.resumedFrom !== undefined` 时会自动关闭进度/取消 `world.run`，避免续跑开头带新 `run.id` 的活调用冲掉历史缓存；手改草稿时不要在回放阶段强行插入活的 `world.run`。
  - 换模型或接替前先看 `GetWorkflowRun`：进度快照里显示 `done` 不代表子 agent 的 `ask` 已落定（可能仍为 `unfinished`），等落定或到阶段边界再动手。换完用 `studio_queue_patch` 把 `runId` 更新成新运行号。

## 3. 界面与文件的对应

| 界面上的东西 | 磁盘位置 |
|---|---|
| 设计（可继续编辑的源） | `<工作区>/.zcode/workflow-studio/designs/<名字>.json` |
| 工作流脚本 | `<工作区>/.zcode/workflows/<名字>.dwf.ts`（本项目）或 `~/.zcode/workflows/<名字>.dwf.ts`（全局） |
| Agent 定义（团队页下半部分） | `~/.zcode/agents/<标识>.md` |
| 运行请求队列 | `<工作区>/.zcode/workflow-studio/queue.json` |
| 运行进度快照 | `<工作区>/.zcode/workflow-studio/runs/<队列项>.progress.json`（脚本写入，取消标志也在这一目录） |
| 运行历史回写 | `<工作区>/.zcode/workflow-studio/runs.json` |

- 手改 `.dwf.ts` 不会反向同步回设计；在界面里再保存会覆盖手改。要长期改，改设计。
- **设计（`designs/`）和工作流文件（`.dwf.ts`）是两回事**：删工作流不删设计，改设计名会留旧文件，下拉框会把没有对应工作流的僵尸设计标成 `· 无工作流`，顶栏 🧹（窄屏在 `⋯` 菜单里）可勾选批量清理；在运行页删工作流时也会问要不要连设计一起删。
- **团队角色和 Agent 定义是两样东西**：团队角色只属于当前工作流；Agent 定义是全局文件，所有会话都能用 Agent 工具按名字派发。覆盖/删除前旧版本备份在 `<工作区>/.zcode/workflow-studio/agent-backups/`（每个标识最多留 10 份）。
- **改了 `lib/` 后必跑自检**：`node "<本插件目录>/selftest/run.mjs"`（涵盖严格 TypeScript 类型检查、运行期、空回复、MCP、HTTP 路由；不联网、不耗配额）。
- **改动何时生效**：`public/` 下的页面文件每次请求都会重读，刷新页面即生效；`lib/`、`server.mjs`、`studio.mjs` 是启动时加载的——升级插件版本后再次运行 `node server.mjs --project <目录>` 会自动平滑替换旧版服务（端口/token 不变，不影响已在跑的 `CreateWorkflow`），同版本号调试改代码则需 `--stop` 再重启；`studio.mjs` MCP 改动在下次新开会话生效。页面按宽度自适应：宽 760px 以下切竖屏布局（页签移到底部、流程条纵向、阶段卡片可折叠）。

## 4. 界面能编排出什么

阶段有五种类型，按顺序执行：**单任务**（一个角色一次提问）、**并行扇出**（对列表的每一项各起一个角色实例）、**循环打磨**（执行者产出、审查者裁定，不通过带着意见重来，最多 N 轮）、**命令闸门**（跑一条命令，失败时终止或继续）、**外部模型**（把这一步交给谷歌 Antigravity 命令行 `agy` 跑，可选 Gemini 和 Claude）。每个阶段可声明结构化产出字段，后面用 `{{阶段id.字段}}` 引用；`{{args.名字}}` 引用参数；含 `note` 字段的上游产出会自动经 `{{notes}}` 汇总注入下游任务开头。最后自动生成一份 Markdown 报告。

**谷歌模型（Gemini / Claude）的两条路与边界**：

- **推荐路径（`agy:<模型标识>` 外部角色 / 外部模型阶段）**：写进脚本的 `AGY_ROLES` 表，通过 `world.run("agy", ["--print", …, "--output-format", "json", "--json-schema", …])` 调用，支持单任务 / 扇出 / 循环审查与结构化产出校验，失败可自动切换备选模型或按策略置占位值继续。它不是 ZCode 子 agent，不能同步到 agents 目录。
- **慎用路径（模型选择器里的 `agy-bridge/*`）**：`agy-bridge/*` 桥接不执行 ZCode 工具调用（不会调 `submit_result`），因此**不能用于声明了产出字段的阶段或循环打磨的审查者（`critic`）**——运行期会失败，预览也会给出提示；三个 `agy-bridge/gemini-pro-orchestrator*` 模型在注册表里只有 `enabled` 思考档位，不要配 `high`/`max`。
- **无头模式要点**：
  - 默认 `plan` 只读；生成器会自动加只读引导语。提示词里建议写明无头运行环境约束（优先用自带文件工具，命令行只用单行最简只读命令，被拦标「未证实」不重试）。
  - **Windows 10 上 `auto` 模式不可用**（agy 沙箱需 Windows 11 24H2+）：调用会“成功”却空回复，脚本会按失败处理并附带 agy 说明。支持系统上 `auto` 不受 ZCode 确认机制约束，提交前提醒用户，绝不私自加 `--dangerously-skip-permissions`。
  - 命令行传参受 Windows ~32KB 限制，提示词超过约 **24,000 字符**会被拦下报“提示词过长”——大载荷应先落盘成文件，在任务里写路径让模型用 `read_file` 读。
  - 超时默认 20 分钟，大型仓库深度方案/终审可调到 30–40 分钟（上限 120）；逐项扇出每批最多 3 个并发。
  - 需要 `agy` 已安装并登录；运行时找不到 `agy` 可勾选“把完整路径写进脚本”。每次调用约 10 秒启动开销，消耗 Antigravity 账号额度（Gemini 与 Claude 独立池）。

用户要的东西超出这五种（通道流、并行分支、模型路由、按发现结果生长的流程）时，让界面出基础脚本，再按 `dynamic-workflows` 技能手改。

## 5. 分寸

- **功能归属**：凡是工作流工作台相关的通用功能、生成器/界面修复或排查工具，都直接沉淀到本插件本体（不要散落到各业务项目目录或临时目录），保持与单项目路径解耦；升版本号时同步更新插件清单、市场目录与 `plugin-manifests` 快照，并跑通 `node selftest/run.mjs`。
- 队列是用户明确排的，只跑 `pending` 的项；未经用户授权（如未说“保存并排队运行”）不要私自排队。
- 保存到全局作用域、覆盖别人的 agent 文件、修改未归属自己的工作区文件，操作前先确认。
- 界面地址带 token，别写进会共享的文档。
