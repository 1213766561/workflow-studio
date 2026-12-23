# Workflow Studio

ZCode 动态工作流的可视化设计器与队列执行器。本地网页里给 agent 团队逐个角色指定模型、用表单编排阶段流程，排队交给会话 agent 逐个执行，带实时进度卡片和取消。

> English: a visual designer + queue runner for ZCode dynamic workflows — compose agent teams and staged flows in a local web page, hand queued runs to the session agent via MCP, with live progress cards and cancellation.

## 功能

- **可视化工作台**：本地网页（自动起在固定端口），表单编排角色/模型/阶段，保存为 ZCode 工作流脚本
- **队列执行**：排队的运行通过 MCP 工具（`studio_queue_next` / `studio_queue_patch` / `studio_queue_status`）交由会话 agent 领取执行，状态回写设计器
- **实时进度**：运行中的阶段来自实时进度文件，网页上直接看
- **取消**：阶段边界优雅收尾
- **自测**：`selftest/run.mjs` 覆盖服务、MCP、运行时、类型检查

## 安装

把本目录整个拷进 ZCode 的插件目录（如 `~/.zcode/.agent/plugins/workflow-studio`），重启会话即可。要求 Node 18+。

## 用法

对 agent 说：

- 「打开工作流工作台 / 启动工作台 / 打开工作流设计器」→ 启动本地设计器网页
- 「执行工作流队列 / 运行排队的任务」→ 领取并执行队列里的请求

## 安全

- 服务只监听 `127.0.0.1`
- `/api/*` 必须带 token（每个工作区一个，存放在工作区的 `workflow-studio/token`，不入库）
- 文件写入限定在几个固定目录内

## 目录结构

```
server.mjs        MCP 服务器入口（stdio）
studio.mjs        工作台 web 服务
lib/              服务端逻辑（agents/models/generate/queue-file/agy…）
public/           设计器前端（原生 JS）
commands/         斜杠命令（/workflow-studio）
skills/           agent 技能说明
selftest/         自测套件（node selftest/run.mjs）
```

## 相关插件

[antigravity2zcode](https://github.com/1213766561/antigravity2zcode) —— 把 Google Antigravity CLI 的模型接进 ZCode，工作台里可以直接给角色选 agy 的模型。

## 安装（ZCode 手机版 / 插件市场）

插件市场 → 添加 → 粘贴这个地址：

```
https://raw.githubusercontent.com/1213766561/workflow-studio/main/marketplace.json
```

添加市场后刷新，即可安装 / 更新 workflow-studio（zip 与 sha256 随每次发版更新）。
