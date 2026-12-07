import { readFileSync } from "node:fs";

/** What a signal-0 probe says about a pid.
 *  - `alive`: the process exists and this user may signal it.
 *  - `foreign`: the process exists but belongs to another user (`EPERM`) — for
 *    example a QEMU started with `sudo quickchr start` for native vmnet. It is
 *    running; this process just cannot stop it.
 *  - `dead`: no such process (`ESRCH`, or any other error), or on Linux a zombie: it
 *    has exited and only waits for its parent to reap it.
 *
 *  `EPERM` must never read as dead: that once let `list` persist `stopped` over a
 *  root-owned QEMU, after which `stop` claimed success and a later `start` could put
 *  a second QEMU on the same disk (#259). */
export type PidLiveness = "alive" | "foreign" | "dead";

export function pidLiveness(pid: number, readStat: (path: string) => string = (path) => readFileSync(path, "utf-8")): PidLiveness {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM" ? "foreign" : "dead";
	}
	return process.platform === "linux" && isLinuxZombie(pid, readStat) ? "dead" : "alive";
}

/** A zombie has exited and released its files and ports; only its pid is held until its
 *  parent reaps it. A detached QEMU adopted by a PID 1 that never reaps (a container
 *  without an init) stays one, and signal 0 still succeeds on it. Read as dead, so
 *  `stopQemu()` does not report a QEMU that is gone as one that survived SIGKILL (#145).
 *  The state is the field after the `)` that closes the command name. */
export function isLinuxZombie(pid: number, readStat: (path: string) => string): boolean {
	try {
		const stat = readStat(`/proc/${pid}/stat`);
		const state = stat.slice(stat.lastIndexOf(")") + 1).trim()[0];
		return state === "Z" || state === "X";
	} catch {
		return false;
	}
}

/** Host-side resource use of one process, as the OS reports it (#405). */
export interface ProcessStats {
	/** CPU use as a percentage of one core, so a busy multi-vCPU QEMU can exceed 100.
	 *  On Linux and Windows this is the average over the process's lifetime; on macOS
	 *  it is `ps`'s decaying recent average. */
	cpuPercent: number;
	/** Resident set size (Windows: working set), in bytes. */
	rssBytes: number;
}

/** Parse `ps -o pid=,%cpu=,rss=` output. `rss` is in KiB on Linux and macOS. */
export function parsePsStats(stdout: string): Map<number, ProcessStats> {
	const out = new Map<number, ProcessStats>();
	for (const line of stdout.split("\n")) {
		const [pid, cpu, rss] = line.trim().split(/\s+/);
		const p = Number(pid);
		const c = Number(cpu?.replace(",", "."));
		const r = Number(rss);
		if (!Number.isInteger(p) || p <= 0 || !Number.isFinite(c) || !Number.isFinite(r)) continue;
		out.set(p, { cpuPercent: c, rssBytes: r * 1024 });
	}
	return out;
}

/** Parse the `<pid> <cpu-seconds> <working-set-bytes> <elapsed-seconds>` lines that
 *  {@link processStats} asks PowerShell for on Windows. */
export function parseWindowsStats(stdout: string): Map<number, ProcessStats> {
	const out = new Map<number, ProcessStats>();
	for (const line of stdout.split(/\r?\n/)) {
		const [pid, cpuSec, ws, elapsed] = line.trim().split(/\s+/).map((v) => Number(v.replace(",", ".")));
		if (pid === undefined || !Number.isInteger(pid) || pid <= 0) continue;
		if (![cpuSec, ws, elapsed].every((v) => v !== undefined && Number.isFinite(v))) continue;
		const cpuPercent = (elapsed as number) > 0 ? ((cpuSec as number) / (elapsed as number)) * 100 : 0;
		out.set(pid, { cpuPercent: Math.round(cpuPercent * 10) / 10, rssBytes: ws as number });
	}
	return out;
}

/** CPU and memory for a set of pids, in one OS call: `ps` on Linux and macOS,
 *  PowerShell's `Get-Process` on Windows. A pid that is gone, or that the OS will not
 *  describe, is simply absent from the map; so is everything when the tool is missing.
 *  Never throws — this feeds an optional display column. */
/** The command {@link processStats} runs, or `null` when there is nothing to ask:
 *  no valid pid means no spawn at all. */
export function processStatsArgv(pids: number[], platform: NodeJS.Platform = process.platform): string[] | null {
	const wanted = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
	if (wanted.length === 0) return null;
	return platform === "win32"
		? [
			"powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			`Get-Process -Id ${wanted.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { try { "{0} {1} {2} {3}" -f $_.Id, $_.TotalProcessorTime.TotalSeconds, $_.WorkingSet64, ((Get-Date) - $_.StartTime).TotalSeconds } catch {} }`,
		]
		: ["ps", "-o", "pid=,%cpu=,rss=", "-p", wanted.join(",")];
}

/** How long {@link processStats} waits for `ps` / PowerShell before giving up. A cold
 *  PowerShell start is the slow case (~1 s); a stall must not hang `list`. */
export const PROCESS_STATS_TIMEOUT_MS = 5_000;

/** CPU and memory for a set of pids, in one OS call: `ps` on Linux and macOS,
 *  PowerShell's `Get-Process` on Windows. A pid that is gone, or that the OS will not
 *  describe, is simply absent from the map; so is everything when the tool is missing,
 *  fails, or does not answer within `timeoutMs` (it is killed, and the read abandoned).
 *  Never throws — this feeds an optional display column. `argv` is for tests. */
export async function processStats(
	pids: number[],
	opts: { platform?: NodeJS.Platform; timeoutMs?: number; argv?: string[] } = {},
): Promise<Map<number, ProcessStats>> {
	const platform = opts.platform ?? process.platform;
	const argv = opts.argv ?? processStatsArgv(pids, platform);
	if (!argv) return new Map();
	let proc: ReturnType<typeof Bun.spawn> | undefined;
	let reader: { cancel(): Promise<void> } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	// The deadline covers the whole call: output *and* exit. A helper that prints its
	// row and then stalls, or ignores SIGTERM, must not keep the CLI alive after `list`
	// has printed, so a timed-out child gets SIGKILL, its pipe is cancelled, and the
	// handle is unref'd.
	const abandon = () => {
		try { proc?.kill("SIGKILL"); } catch { /* already gone */ }
		reader?.cancel().catch(() => {});
		proc?.unref();
	};
	try {
		proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		const r = (proc.stdout as ReadableStream<Uint8Array>).getReader();
		reader = r;
		const read = (async () => {
			const chunks: Uint8Array[] = [];
			for (;;) {
				const { done, value } = await r.read();
				if (done) break;
				chunks.push(value);
			}
			return Buffer.concat(chunks).toString("utf8");
		})();
		const finished = Promise.all([read, proc.exited]).then(([out]) => out);
		const timedOut = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), opts.timeoutMs ?? PROCESS_STATS_TIMEOUT_MS);
		});
		const stdout = await Promise.race([finished, timedOut]);
		if (stdout === null) {
			abandon();
			return new Map();
		}
		return platform === "win32" ? parseWindowsStats(stdout) : parsePsStats(stdout);
	} catch {
		abandon();
		return new Map();
	} finally {
		clearTimeout(timer);
	}
}
