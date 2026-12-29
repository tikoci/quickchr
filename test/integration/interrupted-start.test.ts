import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pidLiveness } from "../../src/lib/pid.ts";
import { QuickCHR } from "../../src/lib/quickchr.ts";
import { getMachineDir } from "../../src/lib/state.ts";
import { TEST_BODY_HEADROOM_MS } from "./timeouts.ts";
import { imageTarget } from "./image-target.ts";

/**
 * #480: Ctrl-C on `quickchr start` just after QEMU launched. The machine must be listed as
 * running, and `stop` and `remove` must really end its QEMU. Nothing here waits for a boot.
 */

const CLI = join(import.meta.dir, "../../src/cli/index.ts");
const NAME = "integration-interrupted-start";
/** One CLI call; the first `start` on a cold cache also downloads the image. */
const CLI_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 150_000;

function cli(...args: string[]) {
	const r = Bun.spawnSync([process.execPath, "run", CLI, ...args], { env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CLI_TIMEOUT_MS });
	return { exit: r.exitCode, out: `${r.stdout}${r.stderr}` };
}

function imageArgs(): string[] {
	const target = imageTarget();
	return "version" in target ? ["--version", target.version] : ["--channel", target.channel];
}

const pidfile = () => join(getMachineDir(NAME), "qemu.pid");

/** `quickchr start`, killed inside its 1.5 s startup check. Returns the pid its QEMU has. */
async function interruptedStart(): Promise<number> {
	const start = Bun.spawn([process.execPath, "run", CLI, "start", NAME, ...(QuickCHR.get(NAME) ? [] : imageArgs())], {
		env: { ...process.env }, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: START_TIMEOUT_MS,
	});
	while (!existsSync(pidfile()) && start.exitCode === null) await Bun.sleep(2);
	await Bun.sleep(300);
	start.kill("SIGINT");
	await start.exited;
	const pid = Number(readFileSync(pidfile(), "utf8"));
	pids.add(pid);
	return pid;
}

/** {@link interruptedStart}, again if this process was held up past the check: the caller's
 *  own save drops the `launching` marker, and such a try would pass without the fix. A
 *  missing record is no late try: that is the bug. */
async function interruptInCheck(prepare: () => void): Promise<number> {
	for (let attempt = 1; ; attempt++) {
		prepare();
		const pid = await interruptedStart();
		const record = QuickCHR.get(NAME)?.state;
		if (record?.status !== "running" || record.launching || attempt === 4) {
			expect(record).toMatchObject({ status: "running", pid, launching: true });
			return pid;
		}
		await QuickCHR.get(NAME)?.remove();
	}
}

const pids = new Set<number>();

describe.skipIf(!process.env.QUICKCHR_INTEGRATION)("start interrupted just after QEMU launches (#480)", () => {
	afterEach(async () => {
		try {
			await QuickCHR.get(NAME)?.remove();
		} finally {
			// Only a regression leaves one: the machine is gone, or can't be removed, and its QEMU runs.
			for (const pid of pids) if (pidLiveness(pid) !== "dead") process.kill(pid, "SIGKILL");
			pids.clear();
			QuickCHR.removeOrphan(NAME);
		}
	});

	for (const kind of ["new", "added"] as const) {
		for (const op of ["stop", "remove"] as const) {
			test(`${kind} machine: listed as running, and ${op} ends its QEMU`, async () => {
				const pid = await interruptInCheck(() => {
					if (kind === "added") expect(cli("add", NAME, ...imageArgs()).exit).toBe(0);
				});
				expect(pidLiveness(pid)).toBe("alive");
				expect(QuickCHR.list().find((m) => m.name === NAME)).toMatchObject({ status: "running", pid });

				const result = cli(op, NAME);
				expect(result.exit, result.out).toBe(0);
				expect(pidLiveness(pid)).toBe("dead");
				expect(existsSync(getMachineDir(NAME))).toBe(op === "stop");
			}, TEST_BODY_HEADROOM_MS + START_TIMEOUT_MS);
		}
	}
});
