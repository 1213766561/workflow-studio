// 谷歌 Antigravity 命令行（agy）的探测与模型列表。外部模型阶段、选了谷歌模型的团队角色都靠它执行。
import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir, release } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);

// `agy models` 的输出：每行“标识<制表符>名称”，前面可能有一行 Fetching...
export function parseAgyModels(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([a-z0-9][a-z0-9.-]*)\t\s*(.+)$/.exec(line.trimEnd());
    if (m) out.push({ slug: m[1], label: m[2].trim(), family: familyOf(m[1]) });
  }
  return out;
}
const familyOf = (slug) => (slug.startsWith("claude") ? "claude" : slug.includes("orchestrator") ? "orchestrator" : "gemini");

// 模型清单很少变：上次成功取到的清单存一份，agy 暂时取不到时先用它，别让模型下拉变空
const CACHE_DIR = join(homedir(), ".zcode", "workflow-studio");
const CACHE_FILE = join(CACHE_DIR, "agy-models.json");
const DISK_TTL = 24 * 60 * 60 * 1000;
// agy 一般装在这里。服务如果是被系统代为启动的，PATH 里可能没有它
const HINTS = process.platform === "win32" && process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")] : [];

async function readDisk() {
  try {
    const j = JSON.parse(await readFile(CACHE_FILE, "utf8"));
    return Number.isFinite(j.at) && Date.now() - j.at < DISK_TTL && Array.isArray(j.models) && j.models.length ? j : null;
  } catch {
    return null;
  }
}
async function writeDisk(data) {
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(CACHE_FILE, JSON.stringify({ at: Date.now(), path: data.path, models: data.models }, null, 2));
  } catch {
    /* 存不下就算了，只是少一层保险 */
  }
}

// agy 装在哪：先看 PATH，再看常见安装位置
async function findAgy() {
  try {
    const { stdout } = await run(process.platform === "win32" ? "where" : "which", ["agy"], { timeout: 5000, windowsHide: true });
    const p = stdout.trim().split(/\r?\n/)[0];
    if (p) return p;
  } catch {
    /* PATH 里没有 */
  }
  for (const h of HINTS) if (await access(h).then(() => true, () => false)) return h;
  return null;
}

let cache = { at: 0, data: null };

// agy 的 auto / accept-edits 模式靠系统沙箱：Windows 上只有 Windows 11 24H2（内部版本 26100）及以后才有。
// 不满足时 agy 会退回默认模式，而无头模式下它要用的权限会被自动拒绝——调用“成功”却拿不到回复。
export function agyAutoSupport() {
  if (process.platform !== "win32") return { autoSupported: true, autoNote: "" };
  const build = Number(String(release()).split(".")[2]) || 0;
  if (build >= 26100) return { autoSupported: true, autoNote: "" };
  return { autoSupported: false, autoNote: `这台电脑是 Windows（内部版本 ${build || "未知"}），agy 的自动模式需要 Windows 11 24H2 及以上；选了它也拿不到产出，只能用只读模式` };
}

async function detect() {
  const info = { available: false, path: await findAgy(), models: [], error: null, cachedAt: null, warning: null, ...agyAutoSupport() };
  try {
    const { stdout } = await run(info.path || "agy", ["models"], { timeout: 60000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    info.models = parseAgyModels(stdout);
    info.available = info.models.length > 0;
    if (!info.available) info.error = "agy models 没有返回任何模型，可能还没登录（在终端运行一次 agy 按提示登录）";
  } catch (e) {
    info.error = e?.code === "ENOENT" ? "找不到 agy 命令：没安装，或者它不在 PATH 里" : String(e?.message || e).split(/\r?\n/)[0].slice(0, 300);
  }
  if (info.available) {
    info.cachedAt = Date.now();
    writeDisk(info);
  } else if (info.path) {
    // 装了 agy 但这次没取到清单（网络、登录态过期）：先用上次成功取到的
    const disk = await readDisk();
    if (disk) {
      const why = info.error || "未知原因";
      Object.assign(info, { models: disk.models, available: true, cachedAt: disk.at, error: null });
      info.warning = `这次没取到模型列表（${why}），用的是 ${new Date(disk.at).toLocaleString("zh-CN", { hour12: false })} 取到的`;
    }
  }
  cache = { at: Date.now(), data: info };
  return info;
}

let refreshing = null;

// 后台重新探测：探测要 11 秒左右，不让页面上的预览等它。at 记最近一次尝试的时间，过期后才再试
function refreshInBackground() {
  if (refreshing) return;
  cache = { at: Date.now(), data: cache.data };
  refreshing = detect()
    .then((fresh) => {
      cache = { at: Date.now(), data: fresh };
    })
    .catch(() => {})
    .finally(() => {
      refreshing = null;
    });
}

/**
 * 探测 agy：能不能调用、装在哪、有哪些模型。返回 { available, path, models, error, cachedAt, warning, autoSupported, autoNote }。
 * 手里已有清单（内存里的，或磁盘上当天存过的）就直接返回，过期后在后台刷新——调用方最多等第一次；
 * force 为 true 时同步重查。
 */
export async function agyInfo(force = false, ttlMs = 10 * 60 * 1000) {
  if (force) return detect();
  if (cache.data) {
    if (Date.now() - cache.at >= ttlMs) refreshInBackground();
    return cache.data;
  }
  const disk = await readDisk();
  if (disk) {
    cache = {
      at: Date.now(),
      data: { available: true, path: disk.path, models: disk.models, error: null, cachedAt: disk.at, warning: null, ...agyAutoSupport() },
    };
    refreshInBackground();
    return cache.data;
  }
  return detect();
}
