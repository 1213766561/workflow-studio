// queue.json 是工作流设计器网页和会话两侧（MCP 服务器、agent 手工操作）共用的契约文件。
// 这里把它的所有改动收拢到一个带锁的读-改-写里：O_EXCL 锁文件保证两个 ZCode 会话
// 不会领到同一个队列项，原子重命名保证读者看到的永远是完整文件。
// 文件本身仍是契约：锁丢失（手工编辑、锁文件残留超时）只影响并发安全，不影响格式。

import { open, readFile, readdir, rename, unlink, writeFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

const STALE_MS = 15_000; // 锁文件超过这个时长视为残留，直接接管
const LOCK_WAIT_MS = 5_000;
export const QUEUE_STATUSES = ["pending", "running", "done", "failed", "cancelled"];
const RUNS_CAP = 200;

export const studioDir = (project) => join(project, ".zcode", "workflow-studio");
export const queueFileOf = (project) => join(studioDir(project), "queue.json");
export const runsFileOf = (project) => join(studioDir(project), "runs.json");
export const progressDirOf = (project) => join(studioDir(project), "runs");
const cancelFlagOf = (project, id) => join(progressDirOf(project), `${id}.cancel`);

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJsonFile(file, value) {
  await mkdir(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  try {
    await rename(tmp, file);
  } catch {
    await writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8"); // 目标被别的程序占着时退回直接写
    await unlink(tmp).catch(() => {});
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 锁内的读-改-写。fn(qd) 就地修改队列并可以返回一个值，作为 mutateQueue 的返回值。 */
export async function mutateQueue(project, fn) {
  const lock = queueFileOf(project) + ".lock";
  await mkdir(studioDir(project), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let handle = null;
  for (;;) {
    try {
      handle = await open(lock, "wx");
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const mtime = await stat(lock)
        .then((s) => s.mtimeMs)
        .catch(() => 0);
      if (Date.now() - mtime > STALE_MS) {
        await unlink(lock).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw Object.assign(new Error("queue.json 正被其他进程修改，稍后重试"), { status: 423 });
      await sleep(100);
    }
  }
  try {
    await handle.writeFile(String(process.pid));
    const qd = await readJsonFile(queueFileOf(project), { seq: 0, items: [] });
    const result = await fn(qd);
    await writeJsonFile(queueFileOf(project), qd);
    return result;
  } finally {
    await handle.close().catch(() => {});
    await unlink(lock).catch(() => {});
  }
}

export const readQueue = (project) => readJsonFile(queueFileOf(project), { seq: 0, items: [] });

/** runs.json 追加一条运行记录（有 runId 的状态回写都记），新的在前。 */
async function recordRun(project, item) {
  if (!item.runId) return;
  const runs = await readJsonFile(runsFileOf(project), []);
  await writeJsonFile(runsFileOf(project), [
    { runId: item.runId, name: item.name, scope: item.scope, status: item.status, ts: item.updatedAt },
    ...(Array.isArray(runs) ? runs : []),
  ].slice(0, RUNS_CAP));
}

/** 排队一项（网页的 POST /api/queue 和手工排队都走这里）。 */
export async function appendQueueItem(project, { scope, name, args }) {
  return mutateQueue(project, (qd) => {
    qd.seq = (qd.seq || 0) + 1;
    const item = {
      id: `q${qd.seq}`,
      ts: Date.now(),
      action: "run",
      scope,
      name,
      args: args && typeof args === "object" ? args : {},
      status: "pending",
      runId: null,
      note: null,
      updatedAt: Date.now(),
    };
    qd.items = [...(qd.items || []), item];
    return item;
  });
}

/**
 * 原子领取最多 limit 个 pending 项（rush 的在前——网页插队时已挪到队首），标为 running。
 * 两个会话同时领取也各得各的，这就是它存在的原因。
 */
export async function claimQueueItems(project, limit = 1) {
  return mutateQueue(project, (qd) => {
    const claimed = [];
    for (const item of qd.items || []) {
      if (claimed.length >= limit) break;
      if (item.status !== "pending") continue;
      item.status = "running";
      item.updatedAt = Date.now();
      delete item.rush;
      delete item.rushAt;
      claimed.push(structuredClone(item));
    }
    return claimed;
  });
}

/**
 * 回写一项：{id, status?, runId?, note?}；或 {id, cancel:true} 给运行中的项写取消标志
 * （脚本在阶段边界轮询到它就优雅收尾）。返回 { status, item } 或 { status, error }。
 */
export async function patchQueueItem(project, patch = {}) {
  const result = await mutateQueue(project, (qd) => {
    const item = (qd.items || []).find((x) => x.id === patch.id);
    if (!item) return { status: 404, error: "队列项不存在" };
    const now = Date.now();
    if (patch.cancel === true) {
      if (item.status !== "running") return { status: 400, error: "只有运行中的请求可以取消" };
      item.cancelRequested = true;
      item.updatedAt = now;
      return { status: 200, item: structuredClone(item), cancelFlag: true };
    }
    if (patch.status !== undefined && !QUEUE_STATUSES.includes(patch.status)) return { status: 400, error: "状态不合法" };
    if (patch.status === undefined && patch.runId === undefined && patch.note === undefined) {
      return { status: 400, error: "请提供 status、runId、note 或 cancel" };
    }
    const nextStatus = patch.status ?? item.status;
    Object.assign(item, { status: nextStatus, runId: patch.runId ?? item.runId, note: patch.note ?? item.note, updatedAt: now });
    if (nextStatus !== "pending") {
      delete item.rush;
      delete item.rushAt;
    }
    if (nextStatus === "running" || nextStatus === "pending") return { status: 200, item: structuredClone(item) };
    // 到了终态：取消标志和“取消中”标记都不再有意义
    delete item.cancelRequested;
    return { status: 200, item: structuredClone(item), clearFlag: true };
  });
  if (result?.cancelFlag) {
    await mkdir(progressDirOf(project), { recursive: true }).catch(() => {});
    await writeFile(cancelFlagOf(project, patch.id), String(Date.now()), "utf8").catch(() => {});
  }
  if (result?.clearFlag) await unlink(cancelFlagOf(project, patch.id)).catch(() => {});
  if (result?.status === 200 && result.item && !patch.cancel) await recordRun(project, result.item);
  return result;
}

export async function removeQueueItem(project, id) {
  return mutateQueue(project, (qd) => {
    qd.items = (qd.items || []).filter((x) => x.id !== id);
    return { status: 200 };
  });
}

/** 每个排队运行的进度快照（生成的脚本经 node 写入），新的在前；读不了的条目跳过。 */
export async function readProgressSnapshots(project) {
  const dir = progressDirOf(project);
  const names = await readdir(dir).catch(() => []);
  const snapshots = [];
  for (const name of names) {
    if (!name.endsWith(".progress.json")) continue;
    const raw = await readFile(join(dir, name), "utf8").catch(() => null);
    if (raw === null) continue;
    try {
      const snap = JSON.parse(raw);
      if (snap && typeof snap === "object") snapshots.push({ file: name, ...snap });
    } catch {
      // 写到一半被读者撞见：下一轮轮询就是完整的
    }
  }
  return snapshots.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 50);
}
