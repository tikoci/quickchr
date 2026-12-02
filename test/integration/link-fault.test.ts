import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { _resetSocketCache, removeNamedSocket } from "../../src/lib/socket-registry.ts";
import type { ChrInstance } from "../../src/lib/types.ts";
import { readPcap } from "../lab/filter-dump/pcap.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — a one-way drop on a NIC that keeps carrier (#369).
 *
 *   A ether2 ── L1 ── B ether2   } 802.3ad bond0 on both ends, lacp-rate=1sec
 *   A ether3 ── L2 ── B ether3   } (both ether3s captured)
 *
 * An egress drop on A's ether3 takes the member out of B's bond (the LACP timeout fires)
 * while ether3 keeps `running=yes` on both ends and the bond keeps carrying traffic on
 * ether2; clearing it brings the member back. The captures show where the filter sits:
 * A's capture still has the LACPDUs A sends into the drop and B's gets none of them, and
 * under an ingress drop A's capture has none of B's. Each time the other direction keeps
 * delivering, so the drop is one-way. `faults()` reads each state back,
 * including a change of direction made in place.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const A = "integration-fault-a";
const B = "integration-fault-b";
const LINKS = [`${A}-l1`, `${A}-l2`];
const SHARED = SKIP ? "" : mkdtempSync(join(import.meta.dir, ".tmp-fault-"));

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
	for (const link of LINKS) {
		try { removeNamedSocket(link); } catch (e) { errors.push(e); }
	}
	if (errors.length > 0) throw new AggregateError(errors, "link-fault cleanup left resources behind");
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

type Row = Record<string, string>;

/** Bond members that collect and distribute: LACP agreed with the partner (flags C and D). */
async function inBond(chr: ChrInstance): Promise<string[]> {
	const raw = await chr.rest("/interface/bonding/monitor-slaves", { method: "POST", body: JSON.stringify({ bond: "bond0", once: "yes" }) });
	const rows = (Array.isArray(raw) ? raw : [raw]) as Row[];
	return rows.filter((r) => (r.flags ?? "").includes("C") && (r.flags ?? "").includes("D")).map((r) => r.port ?? "").sort();
}

async function until(what: string, predicate: () => Promise<boolean>, timeoutMs: number): Promise<number> {
	const started = Date.now();
	for (;;) {
		if (await predicate().catch(() => false)) return Date.now() - started;
		if (Date.now() - started > timeoutMs) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
		await Bun.sleep(1000);
	}
}

/** LACPDUs from `mac` in a capture file. */
async function lacpFrom(file: string | undefined, mac: string | undefined): Promise<number> {
	if (!file || !mac) throw new Error("capture file or MAC missing");
	return (await readPcap(file)).frames.filter((f) => f.kind === "lacp" && f.src === mac.toLowerCase()).length;
}

describe.skipIf(SKIP)("one-way drop that keeps carrier (#369)", () => {
	beforeAll(cleanup);
	afterAll(async () => {
		await cleanup();
		rmSync(SHARED, { recursive: true, force: true });
	});

	test("egress drop takes the member out of the far bond with carrier up; clear restores; captures are the guest's view", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const [l1 = "", l2 = ""] = LINKS;
		const member = { speed: 10000, duplex: "full" as const };
		const networks = [
			"user" as const,
			{ type: "socket" as const, name: l1, ...member },
			{ type: "socket" as const, name: l2, ...member, capture: { dir: SHARED } },
		];
		const a = await QuickCHR.start({ ...imageTarget(), background: true, name: A, networks });
		const b = await QuickCHR.start({ ...imageTarget(), background: true, name: B, networks });
		const aMac = a.state.networks[2]?.mac;
		const bMac = b.state.networks[2]?.mac;
		const aCap = a.captureFiles().ether3;
		const bCap = b.captureFiles().ether3;

		for (const [chr, ip] of [[a, "10.97.0.1"], [b, "10.97.0.2"]] as const) {
			await run(chr, "/interface/bonding/add name=bond0 mode=802.3ad lacp-rate=1sec slaves=ether2,ether3");
			await run(chr, `/ip/address/add address=${ip}/24 interface=bond0`);
		}
		const whole = async () => (await inBond(a)).join() === "ether2,ether3" && (await inBond(b)).join() === "ether2,ether3";
		await until("both members in both bonds", whole, 120_000);
		expect(await a.faults()).toEqual({});

		// Egress on A's ether3: B stops hearing A's LACPDUs and takes the member out.
		const aSent0 = await lacpFrom(aCap, aMac);
		await a.fault("ether3", { drop: "egress" });
		const bHeard0 = await lacpFrom(bCap, aMac);
		const aHeardFromB0 = await lacpFrom(aCap, bMac);
		expect(await a.faults()).toEqual({ ether3: { drop: "egress" } });
		const out = await until("B to drop ether3 from its bond", async () => !(await inBond(b)).includes("ether3"), 60_000);
		console.log(`  B dropped ether3 ${(out / 1000).toFixed(1)} s after the egress drop`);
		expect(await carrier(a, "ether3")).toBe(true);
		expect(await carrier(b, "ether3")).toBe(true);
		expect((await inBond(b))).toEqual(["ether2"]);
		const ping = await run(a, ":put [/ping 10.97.0.2 count=3 interval=300ms]");
		expect(ping.split(/\r?\n/).at(-1)?.trim()).toBe("3");
		// A's capture is the guest's side of the drop: what A sent is in it, and none reached B.
		expect(await lacpFrom(aCap, aMac) - aSent0).toBeGreaterThan(2);
		expect(await lacpFrom(bCap, aMac)).toBe(bHeard0);
		// One way only: B's LACPDUs still reach A over the same port.
		expect(await lacpFrom(aCap, bMac) - aHeardFromB0).toBeGreaterThan(2);

		await a.fault("ether3", null);
		expect(await a.faults()).toEqual({});
		const back = await until("ether3 back in both bonds", whole, 60_000);
		console.log(`  ether3 back in both bonds ${(back / 1000).toFixed(1)} s after clearing`);
		expect(await lacpFrom(bCap, aMac)).toBeGreaterThan(bHeard0);

		// Ingress on A's ether3: B's LACPDUs still leave B (in B's capture) and never reach A's.
		await a.fault({ ether3: { drop: "ingress" } });
		const aHeard0 = await lacpFrom(aCap, bMac);
		const bSent0 = await lacpFrom(bCap, bMac);
		const bHeardFromA0 = await lacpFrom(bCap, aMac);
		await Bun.sleep(4000);
		expect(await lacpFrom(aCap, bMac)).toBe(aHeard0);
		expect(await lacpFrom(bCap, bMac) - bSent0).toBeGreaterThan(1);
		// One way only: A's LACPDUs still reach B.
		expect(await lacpFrom(bCap, aMac) - bHeardFromA0).toBeGreaterThan(1);
		// A change of direction is made in place and reads back, and drops both ways:
		// each guest still sends (its own capture), and neither peer receives.
		await a.fault("ether3", { drop: "both" });
		expect(await a.faults()).toEqual({ ether3: { drop: "both" } });
		expect(await carrier(a, "ether3")).toBe(true);
		const both0 = { aSent: await lacpFrom(aCap, aMac), aHeard: await lacpFrom(aCap, bMac), bSent: await lacpFrom(bCap, bMac), bHeard: await lacpFrom(bCap, aMac) };
		await Bun.sleep(4000);
		expect(await lacpFrom(aCap, aMac) - both0.aSent).toBeGreaterThan(1);
		expect(await lacpFrom(bCap, bMac) - both0.bSent).toBeGreaterThan(1);
		expect(await lacpFrom(aCap, bMac)).toBe(both0.aHeard);
		expect(await lacpFrom(bCap, aMac)).toBe(both0.bHeard);
		// Switched off by hand (raw monitor): not a fault, and fault() won't touch it.
		// Not on Windows: there QEMU's monitor stopped answering right after this raw
		// `status off` on a redirector carrying LACP (qemu.instructions.md); quickchr
		// itself never switches status. The unit tests cover the refusal everywhere.
		if (process.platform !== "win32") {
			expect(await a.monitor("qom-set /objects/fault2 status off")).toBe("");
			expect(await a.faults()).toEqual({});
			await expect(a.fault("ether3", null)).rejects.toMatchObject({ code: "STATE_ERROR" });
			await expect(a.fault("ether3", { drop: "egress" })).rejects.toMatchObject({ code: "STATE_ERROR" });
			expect(await a.monitor("qom-set /objects/fault2 status on")).toBe("");
			expect(await a.faults()).toEqual({ ether3: { drop: "both" } });
		}
		await a.fault("ether3", null);
		await until("ether3 back in both bonds after ingress/both", whole, 60_000);
	}, bootTestTimeout({ boots: 2, extraMs: 120_000 }));
});
