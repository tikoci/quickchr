import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "node:fs";
import { _resetSocketCache, removeNamedSocket, socketEndpointPath } from "../../src/lib/socket-registry.ts";
import type { ChrInstance } from "../../src/lib/types.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — link state by port name (#334).
 *
 * Two CHRs joined by two named socket links, so both ends of every link are observed:
 *
 *   A ether2 ── L1 ── B ether2 (renamed "lan-b" in the guest)
 *   A ether3 ── L2 ── B ether3
 *
 * `link()` changes one machine's own NIC. The far end keeps carrier, so a one-ended
 * change is a silent member and a cable pull is a call on both machines. The test
 * checks carrier on both ends and traffic, that a renamed port is still `ether2`, that
 * the call is idempotent, that the guest's admin config is untouched, and that a new
 * QEMU launch starts with every link up.
 *
 * On QEMU 7.2 a listen-connect link (the Windows default) strands its connector when the
 * listener restarts, so A (first to start, the listener) is never restarted; B is. On
 * QEMU 8.0+ the link would survive either (#356), but the test keeps the order that
 * works on both.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const A = "integration-link-a";
const B = "integration-link-b";
const LINKS = [`${A}-l1`, `${A}-l2`];

const L1_B = "10.99.1.2";
const L2_B = "10.99.2.2";

async function cleanup(): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const errors: unknown[] = [];
	for (const name of [B, A]) {
		const existing = QuickCHR.get(name);
		if (!existing) continue;
		try { await existing.stop(); } catch { /* already stopped */ }
		try { await existing.remove(); } catch (e) { errors.push(e); }
		if (QuickCHR.get(name)) errors.push(new Error(`cleanup left machine ${name} behind`));
	}
	_resetSocketCache();
	for (const link of LINKS) {
		try { removeNamedSocket(link); } catch (e) { errors.push(e); }
		for (const slot of [0, 1]) {
			const path = socketEndpointPath(link, slot);
			if (existsSync(path)) errors.push(new Error(`cleanup left socket endpoint ${path} behind`));
		}
	}
	if (errors.length > 0) throw new AggregateError(errors, "link-state cleanup left resources behind");
}

async function run(chr: ChrInstance, command: string): Promise<string> {
	const { output } = await chr.exec(command);
	if (/failure|syntax error|bad command|no such item|expected /i.test(output)) {
		throw new Error(`${chr.name}: ${command}\n${output}`);
	}
	return output.trim();
}

/** Carrier as RouterOS sees it, looked up by the port's default name so a rename does not matter. */
async function carrier(chr: ChrInstance, defaultName: string): Promise<boolean> {
	const out = await run(chr, `:put [/interface/ethernet/get [find default-name=${defaultName}] running]`);
	return out === "true";
}

async function waitCarrier(chr: ChrInstance, defaultName: string, want: boolean): Promise<void> {
	const deadline = Date.now() + 20_000;
	for (;;) {
		if (await carrier(chr, defaultName) === want) return;
		if (Date.now() > deadline) throw new Error(`${chr.name} ${defaultName}: running never became ${want}`);
		await Bun.sleep(500);
	}
}

/** Replies out of three pings. `/ping` used as a value still prints its progress table, so
 *  the count is the last line. */
async function replies(chr: ChrInstance, target: string): Promise<number> {
	const out = await run(chr, `:put [/ping ${target} count=3 interval=300ms]`);
	const last = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
	if (!/^\d+$/.test(last)) throw new Error(`${chr.name}: no reply count from /ping ${target}:\n${out}`);
	return Number(last);
}

/** Traffic settles a moment after carrier (ARP, the bridge-free path still re-resolves). */
async function waitReplies(chr: ChrInstance, target: string, atLeast: number): Promise<number> {
	const deadline = Date.now() + 20_000;
	let got = 0;
	for (;;) {
		got = await replies(chr, target);
		if (got >= atLeast || Date.now() > deadline) return got;
		await Bun.sleep(500);
	}
}

/** Both ends' carrier for one link: [A's end, B's end]. */
async function ends(a: ChrInstance, b: ChrInstance, port: string): Promise<[boolean, boolean]> {
	return [await carrier(a, port), await carrier(b, port)];
}

describe.skipIf(SKIP)("link state by port name (#334)", () => {
	beforeAll(cleanup);
	afterAll(cleanup);

	test("one end, both ends, batch, idempotent, renamed port, and up again after a restart", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const networks = ["user" as const, ...LINKS.map((name) => ({ type: "socket" as const, name }))];

		// Sequential: on listen-connect the connector must start after its listener.
		const a = await QuickCHR.start({ ...imageTarget(), background: true, name: A, networks });
		let b = await QuickCHR.start({ ...imageTarget(), background: true, name: B, networks });

		await run(a, "/ip/address/add address=10.99.1.1/24 interface=ether2");
		await run(a, "/ip/address/add address=10.99.2.1/24 interface=ether3");
		await run(b, "/interface/ethernet/set [find default-name=ether2] name=lan-b");
		await run(b, `/ip/address/add address=${L1_B}/24 interface=lan-b`);
		await run(b, `/ip/address/add address=${L2_B}/24 interface=ether3`);

		for (const port of ["ether2", "ether3"]) {
			await waitCarrier(a, port, true);
			await waitCarrier(b, port, true);
		}
		expect(await waitReplies(a, L1_B, 3)).toBe(3);
		expect(await waitReplies(a, L2_B, 3)).toBe(3);

		// One end, on the renamed port: B's side loses carrier, A's keeps it, L1 is silent.
		await b.link("ether2", "down");
		await waitCarrier(b, "ether2", false);
		expect(await ends(a, b, "ether2")).toEqual([true, false]);
		expect(await replies(a, L1_B)).toBe(0);
		expect(await replies(a, L2_B)).toBe(3);
		// Admin config untouched: still enabled, still named lan-b.
		expect(await run(b, ":put [/interface/ethernet/get [find default-name=ether2] disabled]")).toBe("false");
		expect(await run(b, ":put [/interface/ethernet/get [find default-name=ether2] name]")).toBe("lan-b");

		// Idempotent.
		await b.link("ether2", "down");
		expect(await carrier(b, "ether2")).toBe(false);

		await b.link("ether2", "up");
		await waitCarrier(b, "ether2", true);
		expect(await waitReplies(a, L1_B, 3)).toBe(3);

		// Batch on A: both of A's links down at A's end only.
		await a.link({ ether2: "down", ether3: "down" });
		await waitCarrier(a, "ether2", false);
		await waitCarrier(a, "ether3", false);
		expect(await ends(a, b, "ether2")).toEqual([false, true]);
		expect(await ends(a, b, "ether3")).toEqual([false, true]);
		expect(await replies(a, L1_B)).toBe(0);
		expect(await replies(a, L2_B)).toBe(0);

		// Cable pull on L1: down at both ends. Restore A, and L1 stays dead until B is back.
		await b.link({ ether2: "down" });
		await waitCarrier(b, "ether2", false);
		expect(await ends(a, b, "ether2")).toEqual([false, false]);
		await a.link({ ether2: "up", ether3: "up" });
		await waitCarrier(a, "ether2", true);
		await waitCarrier(a, "ether3", true);
		expect(await ends(a, b, "ether2")).toEqual([true, false]);
		expect(await replies(a, L1_B)).toBe(0);
		expect(await waitReplies(a, L2_B, 3)).toBe(3);
		await b.link("ether2", "up");
		await waitCarrier(b, "ether2", true);
		expect(await waitReplies(a, L1_B, 3)).toBe(3);

		// Nothing persists: down ether3 on B, then a fresh QEMU starts with it up.
		await b.link("ether3", "down");
		await waitCarrier(b, "ether3", false);
		await b.shutdown();
		b = await QuickCHR.start({ ...imageTarget(), background: true, name: B });
		await waitCarrier(b, "ether3", true);
		await waitCarrier(b, "ether2", true);
		expect(await waitReplies(a, L2_B, 3)).toBe(3);
		expect(await waitReplies(a, L1_B, 3)).toBe(3);
	}, bootTestTimeout({ boots: 3 }));
});
