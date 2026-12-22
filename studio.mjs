#!/usr/bin/env node
/**
 * Workflow Studio 的 MCP 服务器：把排队的工作流运行交给会话里的 agent。
 *
 *   studio_queue_next    领取待运行的队列项（原子；两个会话不会领到同一项）
 *   studio_queue_patch   回写状态 / 运行编号，或给运行中的项写取消标志
 *   studio_queue_status  队列与各运行进度的概览
 *
 * 执行本身仍由 agent 调 CreateWorkflow 完成——那个接口只存在于会话内部，
 * 这个服务器够不到它；这里负责的是队列的取、写、看，以及取消的传达。
 * 队列文件与设计器网页共用（lib/queue-file.mjs），读写都在锁内。
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { claimQueueItems, patchQueueItem, progressDirOf, queueFileOf, readProgressSnapshots, readQueue } from './lib/queue-file.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('./.zcode-plugin/plugin.json', import.meta.url), 'utf8')).version;
const SERVER_NAME = 'workflow-studio-mcp';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// ZCode 启动插件 MCP 服务器时会把会话的工作目录放进环境（加载器行为）；手工启动时退回当前目录
const project = process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd();

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
process.stdout.on('error', () => {}); // 管道关闭不能带走服务器
const succeed = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const text = (value) => ({ type: 'text', text: String(value) });
const ok = (body) => ({ content: [text(body)] });
const problem = (body) => ({ content: [text(body)], isError: true });
const j = (value) => JSON.stringify(value, null, 1);

const argsOf = (args) => (args && typeof args === 'object' && Object.keys(args).length > 0 ? JSON.stringify(args) : '（无参数）');

const NO_QUEUE = (why) =>
  problem(
    `这个工作区还没有工作流队列${why ? `（${why}）` : `：${queueFileOf(project)} 不存在`}。\n` +
      '先让用户打开工作流设计器排队（/studio 或「打开工作流设计器」），或者确认这个会话的工作目录就是排队的那个工作区。',
  );

// ───────────────────────── 三个工具 ─────────────────────────

async function queueNext(args) {
  let limit = args?.limit ?? 1;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5) throw new Error('limit 必须是 1~5 的整数。');
  if (!fs.existsSync(queueFileOf(project))) return NO_QUEUE();
  const claimed = await claimQueueItems(project, limit);
  if (claimed.length === 0) return ok('队列里没有待运行的请求。可以用 studio_queue_status 看一眼全貌，或告诉用户队列已清空。');
  const lines = [];
  for (const item of claimed) {
    lines.push(
      `• ${item.id} · ${item.name}（${item.scope === 'global' ? '全局' : '项目'}作用域）${item.cancelRequested ? ' · ⚠️ 用户已请求取消' : ''}`,
      `  参数：${argsOf(item.args)}`,
      `  执行：CreateWorkflow({ saved: { name: ${JSON.stringify(item.name)}, args: { ...${JSON.stringify(item.args)}, __studioQueueId: ${JSON.stringify(item.id)} } } })`,
      '  （args 原样带上，再附加 __studioQueueId——生成脚本靠它上报进度、感知取消。工作流需要用户确认时照常确认。）',
    );
  }
  lines.push(
    '',
    '运行是后台的：CreateWorkflow 返回后不要轮询，等完成通知，然后用 studio_queue_patch 回写每项的终态（done / failed / cancelled）和 runId；',
    '用户拒绝确认窗口时回写 cancelled。运行中的脚本会向 .zcode/workflow-studio/runs/<队列项>.progress.json 写进度（设计器网页实时显示），',
    '用户在网页点「取消」后，脚本会在下一个阶段边界优雅收尾并返回 status: "cancelled"——把这个状态回写即可。',
    '如果一项卡在很长的子任务里，用户也可能要求直接停止：在会话里停止那个运行后，回写 cancelled。',
  );
  return ok(lines.join('\n'));
}

async function queuePatch(args) {
  if (typeof args?.id !== 'string' || args.id.trim() === '') throw new Error('id 必填：要回写的队列项编号。');
  if (!fs.existsSync(queueFileOf(project))) return NO_QUEUE();
  const patch = { id: args.id.trim() };
  if (args.cancel === true) patch.cancel = true;
  if (args.status !== undefined) patch.status = args.status;
  if (args.runId !== undefined) patch.runId = args.runId;
  if (args.note !== undefined) patch.note = args.note;
  const result = await patchQueueItem(project, patch);
  if (result.status !== 200) return problem(result.error);
  if (patch.cancel === true) {
    return ok(
      `已给 ${args.id} 写入取消标志（.zcode/workflow-studio/runs/${args.id}.cancel）。运行中的脚本会在下一个阶段边界优雅收尾并返回 status: "cancelled"，` +
        '到时把该项回写为 cancelled。它若长时间停在某个子任务里，用户也可以在会话里直接停止那个运行。',
    );
  }
  const item = result.item;
  return ok(
    `${item.id} → ${item.status}${item.runId ? `（runId ${item.runId}）` : ''}${item.note ? ` · 备注：${item.note}` : ''}` +
      (item.runId ? '；运行记录已同步到 runs.json，设计器网页可见。' : ''),
  );
}

async function queueStatus() {
  if (!fs.existsSync(queueFileOf(project))) return NO_QUEUE();
  const qd = await readQueue(project);
  const items = qd.items || [];
  const counts = {};
  for (const item of items) counts[item.status] = (counts[item.status] || 0) + 1;
  const snapshots = await readProgressSnapshots(project);
  const byId = new Map(snapshots.map((s) => [s.queueId, s]));
  const lines = [`队列：${items.length} 项（${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('，') || '空'}）`];
  const phaseOf = (snap) => {
    const running = (snap.phases ?? []).filter((p) => p.status === 'running');
    const last = running.at(-1) ?? (snap.phases ?? []).at(-1);
    return last ? `${last.title}${last.round ? `（第 ${last.round} 轮）` : ''}${last.batch != null ? `（批次 @${last.batch + 1}）` : ''}` : '尚未开始';
  };
  for (const item of [...items].reverse()) {
    const snap = byId.get(item.id);
    lines.push(
      `• ${item.id} · ${item.status}${item.status === 'running' && item.cancelRequested ? '（取消中…）' : ''} · ${item.name}${item.runId ? ` · ${item.runId}` : ''}${snap ? ` · 当前：${phaseOf(snap)}` : ''}`,
    );
  }
  const itemIds = new Set(items.map((x) => x.id));
  const orphan = snapshots.filter((s) => !itemIds.has(s.queueId) && s.status === 'running');
  for (const snap of orphan) lines.push(`• ${snap.queueId} · 进度文件显示仍在运行，但队列里没有这一项（可能是手工清理过队列）：${phaseOf(snap)}`);
  return ok(lines.join('\n'));
}

// ───────────────────────── JSON-RPC 主循环 ─────────────────────────

const TOOLS = [
  {
    name: 'studio_queue_next',
    description:
      '从工作流设计器的队列里领取待运行的请求（最多 limit 个），并把每个请求标为 running。原子操作：两个会话同时领取也各得各的。' +
      '对领到的每一项：调 CreateWorkflow（saved: name + args，args 里附加 __studioQueueId），等完成通知后用 studio_queue_patch 回写终态。' +
      '只在用户要求执行工作流队列时调用。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 5, description: '一次领取几项，默认 1。' } },
    },
  },
  {
    name: 'studio_queue_patch',
    description:
      '回写队列项：终态（done / failed / cancelled）加 runId 和备注；也可省略 status 仅更新 runId/note（例如 AmendWorkflow 换 runId）；或 cancel: true 给运行中的项传达取消（脚本会在阶段边界优雅收尾，之后你再把该项回写为 cancelled）。' +
      '状态回写会同步进设计器网页的运行记录。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '队列项编号（studio_queue_next 返回的，如 "q3"）。' },
        status: { type: 'string', enum: ['pending', 'running', 'done', 'failed', 'cancelled'], description: '新的状态。' },
        runId: { type: 'string', description: 'CreateWorkflow 返回的运行编号。' },
        note: { type: 'string', description: '一句话备注（失败原因、用户取消等），显示在设计器网页里。' },
        cancel: { type: 'boolean', description: 'true 表示请求取消这一项的运行。' },
      },
      required: ['id'],
    },
  },
  {
    name: 'studio_queue_status',
    description: '工作流队列的概览：各项状态、运行编号、当前阶段（来自实时进度文件），以及取消中的项。执行前后、用户问进度时都可以调用。',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function callTool(name, args) {
  try {
    if (name === 'studio_queue_next') return await queueNext(args);
    if (name === 'studio_queue_patch') return await queuePatch(args);
    return await queueStatus(args);
  } catch (error) {
    if (error?.status === 423) return problem(`${error.message}。稍等几秒重试即可。`);
    return problem(`${SERVER_NAME} 内部错误：${error?.message ?? error}`);
  }
}

const inFlight = new Set();
async function handle(message) {
  const { id, method, params } = message;
  if (id === undefined) return; // notifications/cancelled 等：无操作需要中断（所有调用都是短平快的文件操作）
  if (method === 'initialize') {
    succeed(id, {
      protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: VERSION },
      instructions:
        `这是 Workflow Studio（工作流设计器）的队列服务器，工作区：${project}。` +
        '执行队列：studio_queue_next 领取 → CreateWorkflow 逐项运行（args 附加 __studioQueueId）→ 完成通知后 studio_queue_patch 回写。' +
        '不要在没有排队运行时主动调用这些工具。',
    });
    return;
  }
  if (method === 'ping') return succeed(id, {});
  if (method === 'tools/list') return succeed(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params?.name;
    if (!TOOLS.some((tool) => tool.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
    inFlight.add(id);
    try {
      const result = await callTool(name, params?.arguments ?? {});
      if (inFlight.has(id)) succeed(id, result);
    } finally {
      inFlight.delete(id);
    }
    return;
  }
  fail(id, -32601, `Method not found: ${method}`);
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message?.jsonrpc !== '2.0') return;
  handle(message).catch((error) => {
    if (message.id !== undefined && !inFlight.has(message.id)) fail(message.id, -32603, `Internal error: ${error?.message ?? error}`);
  });
});
lines.on('close', () => {
  // 让 stdout 排空再退：process.exit() 压在还在关闭的句柄上会在 Windows 上断言崩掉
  setTimeout(() => process.exit(0), inFlight.size > 0 ? 1_500 : 30).unref();
});
process.on('unhandledRejection', () => {});

console.error(`[${SERVER_NAME}] v${VERSION} ready (workspace: ${project}, queue: ${queueFileOf(project)}, progress: ${progressDirOf(project)})`);
