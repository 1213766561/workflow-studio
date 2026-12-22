// 在当前进程的作业对象之外启动一个后台进程，让它不随启动它的工具一起结束。
// Windows：请 WMI（Win32_Process.Create）代为创建——新进程属于系统的 WMI 宿主，不在调用方的作业对象里，
// 也不会继承调用方的控制台。其它系统：普通的 detached 子进程。
// logFile：新进程自己的输出要写到哪（由它自己打开追加；这里只在退回方案时用作 stdio）。
import { execFile, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const quote = (s) => `"${String(s).replace(/"/g, '\\"')}"`;

// 返回 { pid, detached }。detached 为 false 表示没能跳出作业对象（退回了普通后台进程）
export async function detach(node, args, logFile, cwd) {
  if (process.platform === "win32") {
    const script = join(dirname(fileURLToPath(import.meta.url)), "detach.ps1");
    const out = await new Promise((ok) =>
      execFile(
        "powershell",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-CommandLine", [node, ...args].map(quote).join(" "), "-WorkDir", cwd || dirname(node)],
        { windowsHide: true, timeout: 60000 },
        (err, stdout, stderr) => ok({ err, stdout: String(stdout || ""), stderr: String(stderr || "") }),
      ),
    );
    const pid = Number(out.stdout.trim().split(/\s+/).pop());
    if (!out.err && Number.isInteger(pid) && pid > 0) return { pid, detached: true };
    console.error(JSON.stringify({ warning: "WMI 启动失败，退回普通后台进程（会随本工具一起结束）", detail: (out.stderr || out.err?.message || "").slice(0, 300) }));
  }
  return fallback(node, args, logFile, cwd);
}

function fallback(node, args, logFile, cwd) {
  const fd = openSync(logFile, "a");
  const child = spawn(node, args, { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, cwd: cwd || undefined });
  closeSync(fd);
  child.unref();
  return { pid: child.pid, detached: false };
}
