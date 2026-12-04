/**
 * windows-arm64-qemu boot check: can quickchr boot an arm64 CHR on a Windows ARM64
 * runner with the native arm64 QEMU? (#392)
 *
 * probe.ts shows that QEMU's TCG machines start. This goes one level up, through
 * quickchr's own library path. It caches a stable arm64 image, then calls
 * QuickCHR.start(), which creates the machine, boots it under TCG with the edk2
 * firmware found in C:\Program Files\qemu\share, and waits for REST. It then reads
 * /system/resource over REST and removes the machine. A failure here, with probe.ts
 * green, points at quickchr's Windows/arm64 handling rather than at QEMU.
 *
 * Run (Windows ARM64, native QEMU in C:\Program Files\qemu):
 *   bun run test/lab/windows-arm64-qemu/boot.ts [--channel stable]
 */
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { cacheAdd, createLogger, QuickCHR } from "../../../src/index.ts";

const { values } = parseArgs({ options: { channel: { type: "string", default: "stable" } } });
const channel = values.channel as "stable" | "long-term" | "testing" | "development";
const arch = "arm64" as const;
const onProgress = (m: string) => console.log(`  ${m}`);
const rows: string[] = [];
const t0 = Date.now();
const secs = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
/** One markdown table cell: collapse whitespace, escape backslashes then pipes (as probe.ts does). */
const cell = (v: unknown, max = 200) =>
	String(v).replace(/\s+/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").trim().slice(0, max);

let chr: Awaited<ReturnType<typeof QuickCHR.start>> | undefined;
let failed = false;
try {
	let t = Date.now();
	const { version } = await cacheAdd({ channel, arch, logger: createLogger(onProgress) });
	rows.push(`| cache ${channel} arm64 image | ok, ${version} | ${secs(t)} |`);

	t = Date.now();
	const name = `lab-win-arm64-${randomBytes(3).toString("hex")}`;
	console.log(`machine: ${name}`);
	chr = await QuickCHR.start({ name, version, arch, onProgress });
	rows.push(`| QuickCHR.start (boot to REST) | ok, accel ${chr.state.lastAccel ?? "?"} | ${secs(t)} |`);

	t = Date.now();
	const res = (await chr.rest("/system/resource")) as Record<string, unknown>;
	const what = ["version", "architecture-name", "board-name", "cpu-count"]
		.map((k) => `${k}=${cell(res[k] ?? "?")}`)
		.join(" ");
	rows.push(`| REST /system/resource | ${what} | ${secs(t)} |`);
	if (res["architecture-name"] !== "arm64") {
		failed = true;
		rows.push(`| architecture check | expected arm64, got ${cell(res["architecture-name"])} | |`);
	}
} catch (e) {
	failed = true;
	rows.push(`| **failed** | ${cell(e instanceof Error ? `${e.name}: ${e.message}` : e, 400)} | ${secs(t0)} |`);
	console.error(e);
} finally {
	if (chr) {
		try {
			await chr.remove();
		} catch (e) {
			failed = true;
			rows.push(`| remove | ${cell(e)} | |`);
		}
	}
}

const summary = [
	`## windows-arm64 quickchr boot — ${failed ? "FAILED" : "ok"} (${secs(t0)} total)`,
	"| step | result | time |",
	"|---|---|---|",
	...rows,
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
if (failed) process.exitCode = 1;
