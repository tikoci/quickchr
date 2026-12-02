import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { _resetSocketCache, removeNamedSocket, socketEndpointPath } from "../../src/lib/socket-registry.ts";
import type { ChrInstance } from "../../src/lib/types.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — `pause()`, `continue()` and in-place `reset()` (#375).
 *
 * Two CHRs joined by one named socket link (A ether2 ── B ether2). B is the machine
 * under test; A watches the link from the far end:
 *
 * - pause keeps carrier: A's ether2 stays `running` for the whole pause, while traffic
 *   to B stops — a hung box, not a pulled cable. Guest requests to B fail fast.
 * - continue returns REST-ready, and traffic flows again.
 * - reset cold-boots B in place: same QEMU PID, RAM state gone, the link works.
 * - reset of a paused B resumes it and clears the marker.
 *
 * A (first to start, the listener on listen-connect hosts) is never reset.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const A = "integration-pause-a";
const B = "integration-pause-b";
const LINK = `${A}-l1`;
const B_ADDR = "10.98.1.2";

async function cleanup(): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const errors: unknown[] = [];
	for (const name of [B, A]) {
		const existing = QuickCHR.get(name);
		if (!existing) continue;
		try { await existing.stop(); } catch { /* already stopped */ }
		try { await existing.remove(); } catch (e) { errors.push(e); }
	}
	_resetSocketCache();
	try { removeNamedSocket(LINK); } catch (e) { errors.push(e); }
	for (const slot of [0, 1]) {
		const path = socketEndpointPath(LINK, slot);
		if (existsSync(path)) errors.push(new Error(`cleanup left socket endpoint ${path} behind`));
	}
	if (errors.length > 0) throw new AggregateError(errors, "pause-reset cleanup left resources behind");
}

async function run(chr: ChrInstance, command: string): Promise<string> {
	const { output } = await chr.exec(command);
	if (/failure|syntax error|bad command|no such item|expected /i.test(output)) {
		throw new Error(`${chr.name}: ${command}\n${output}`);
	}
	return output.trim();
}

async function carrier(chr: ChrInstance, port: string): Promise<boolean> {
	return (await run(chr, `:put [/interface/ethernet/get [find default-name=${port}] running]`)) === "true";
}

async function waitCarrier(chr: ChrInstance, port: string, want: boolean): Promise<void> {
	const deadline = Date.now() + 20_000;
	for (;;) {
		if (await carrier(chr, port) === want) return;
		if (Date.now() > deadline) throw new Error(`${chr.name} ${port}: running never became ${want}`);
		await Bun.sleep(500);
	}
}

async function replies(chr: ChrInstance, target: string): Promise<number> {
	const out = await run(chr, `:put [/ping ${target} count=3 interval=300ms]`);
	const last = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
	if (!/^\d+$/.test(last)) throw new Error(`${chr.name}: no reply count from /ping ${target}:\n${out}`);
	return Number(last);
}

async function waitReplies(chr: ChrInstance, target: string, atLeast: number): Promise<number> {
	const deadline = Date.now() + 30_000;
	let got = 0;
	for (;;) {
		got = await replies(chr, target);
		if (got >= atLeast || Date.now() > deadline) return got;
		await Bun.sleep(500);
	}
}

/** A RouterOS global variable lives in RAM: set before a reset, gone after a real reboot. */
async function bootMark(chr: ChrInstance): Promise<string> {
	return run(chr, ":global quickchrBootMark; :put [:typeof $quickchrBootMark]");
}

describe.skipIf(SKIP)("pause / continue / reset (#375)", () => {
	beforeAll(cleanup);
	afterAll(cleanup);

	test("pause keeps carrier, continue is REST-ready, reset cold-boots in place", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const networks = ["user" as const, { type: "socket" as const, name: LINK }];
		const a = await QuickCHR.start({ ...imageTarget(), background: true, name: A, networks });
		const b = await QuickCHR.start({ ...imageTarget(), background: true, name: B, networks });

		await run(a, "/ip/address/add address=10.98.1.1/24 interface=ether2");
		await run(b, `/ip/address/add address=${B_ADDR}/24 interface=ether2`);
		await waitCarrier(a, "ether2", true);
		await waitCarrier(b, "ether2", true);
		expect(await waitReplies(a, B_ADDR, 3)).toBe(3);

		// Pause: B's guest stops, A's end of the link keeps carrier the whole time.
		// The RAM mark set first must survive the pause: a resume that came back
		// through a guest reboot (seen on macOS HVF after a long first pause) would
		// still pass the REST check below.
		const pid = b.state.pid;
		await run(b, ":global quickchrBootMark \"set\"");
		await b.pause();
		expect(b.state.paused).toBe(true);
		expect(b.state.frozen).toBeFalsy();
		expect(QuickCHR.get(B)?.state.status).toBe("running");
		expect(QuickCHR.get(B)?.state.paused).toBe(true);
		expect(await b.monitor("info status")).toContain("paused");
		for (let i = 0; i < 4; i++) {
			expect(await carrier(a, "ether2")).toBe(true);
			await Bun.sleep(1000);
		}
		expect(await replies(a, B_ADDR)).toBe(0);
		const refusedAt = Date.now();
		await expect(b.exec(":put 1")).rejects.toMatchObject({ code: "MACHINE_PAUSED" });
		await expect(b.rest("/system/resource")).rejects.toMatchObject({ code: "MACHINE_PAUSED" });
		expect(Date.now() - refusedAt).toBeLessThan(2_000);
		// Idempotent.
		await b.pause();
		expect(b.state.paused).toBe(true);

		// Continue: REST-ready on return, traffic flows again.
		await b.continue();
		expect(b.state.paused).toBeFalsy();
		const resource = await b.rest("/system/resource") as Record<string, unknown>;
		expect(String(resource["board-name"])).toContain("CHR");
		expect(await bootMark(b)).toBe("str");
		expect(await waitReplies(a, B_ADDR, 3)).toBe(3);

		// Reset: same QEMU, RouterOS boots again (RAM state gone), disk config kept.
		await b.reset();
		expect(b.state.pid).toBe(pid);
		expect(QuickCHR.get(B)?.state.pid).toBe(pid);
		expect(await bootMark(b)).toBe("nothing");
		expect(await waitReplies(a, B_ADDR, 3)).toBe(3);

		// Reset of a paused machine reboots it (RAM state gone), resumes it and
		// clears the marker — a bare `cont` would keep the RAM value.
		await run(b, ":global quickchrBootMark \"set\"");
		expect(await bootMark(b)).toBe("str");
		await b.pause();
		await b.reset();
		expect(await bootMark(b)).toBe("nothing");
		expect(b.state.paused).toBeFalsy();
		expect(QuickCHR.get(B)?.state.paused).toBeFalsy();
		expect(b.state.pid).toBe(pid);
		expect(await b.monitor("info status")).toContain("running");
		expect(await waitReplies(a, B_ADDR, 3)).toBe(3);

		// Stop clears the marker.
		await b.pause();
		await b.stop();
		expect(QuickCHR.get(B)?.state.paused).toBeFalsy();
		expect(QuickCHR.get(B)?.state.status).toBe("stopped");
	}, bootTestTimeout({ boots: 4 }));
});
