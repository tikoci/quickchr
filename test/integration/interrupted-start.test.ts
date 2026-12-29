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

/** `quickchr start`, killed as soon as its QEMU exists. Returns that QEMU's pid. */
async function interruptedStart(): Promise<number> {
	const start = Bun.spawn([process.execPath, "run", CLI, "start", NAME, ...(QuickCHR.get(NAME) ? [] : imageArgs())], {
		env: { ...process.env }, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: START_TIMEOUT_MS,
	});
	while (!existsSync(pidfile()) && start.exitCode === null) await Bun.sleep(2);
	// Well inside the 1.5 s startup check, and past the write of the file itself.
	await Bun.sleep(300);
	start.kill("SIGINT");
	await start.exited;
	return Number(readFileSync(pidfile(), "utf8"));
}

describe.skipIf(!process.env.QUICKCHR_INTEGRATION)("start interrupted just after QEMU launches (#480)", () => {
	let pid: number | undefined;
	afterEach(async () => {
		await QuickCHR.get(NAME)?.remove();
		// Only a regression leaves it: the machine is gone and its QEMU is not.
		if (pid !== undefined && pidLiveness(pid) !== "dead") process.kill(pid, "SIGKILL");
		pid = undefined;
		QuickCHR.removeOrphan(NAME);
	});

	for (const kind of ["new", "added"] as const) {
		test(`${kind} machine: listed as running, stop and remove end its QEMU`, async () => {
			if (kind === "added") expect(cli("add", NAME, ...imageArgs()).exit).toBe(0);

			pid = await interruptedStart();
			expect(pidLiveness(pid)).toBe("alive");
			expect(QuickCHR.get(NAME)?.state).toMatchObject({ status: "running", pid });
			const stop = cli("stop", NAME);
			expect(stop.exit, stop.out).toBe(0);
			expect(pidLiveness(pid)).toBe("dead");

			pid = await interruptedStart();
			expect(pidLiveness(pid)).toBe("alive");
			const remove = cli("remove", NAME);
			expect(remove.exit, remove.out).toBe(0);
			expect(pidLiveness(pid)).toBe("dead");
			expect(existsSync(getMachineDir(NAME))).toBe(false);
		}, TEST_BODY_HEADROOM_MS + START_TIMEOUT_MS);
	}
});
