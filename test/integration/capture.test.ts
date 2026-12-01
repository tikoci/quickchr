import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { _resetSocketCache, removeNamedSocket } from "../../src/lib/socket-registry.ts";
import type { ChrInstance } from "../../src/lib/types.ts";
import { type PcapFrame, readPcap } from "../lab/filter-dump/pcap.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — per-NIC packet capture (#338).
 *
 *   A ether2 ──(named socket link, 802.3ad bond on both ends)── B ether2
 *
 * A's ether2: capture { start: "off", dir: <shared> }.
 * B's ether2: capture { dir: <shared> }; B's ether1 (user): capture: true (machine dir).
 *
 * Checks: both ends' files land in one directory under distinct names; A's capture is
 * 0 / 5 / 0 echo requests across off / on / off; B's holds LACP both ways from boot, and
 * so does A's once switched on; capture times are host UTC within a couple of seconds
 * (quickchr runs QEMU with TZ=UTC); a restart writes a new file and keeps the old one;
 * remove() deletes the machine-dir captures and leaves the shared directory alone.
 *
 * B is the one restarted: it starts second, so on a listen-connect link (Windows) it is
 * the connector, which reconnects on every QEMU (#356 covers the listener on 8.0+ only).
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;
const A = "integration-capture-a";
const B = "integration-capture-b";
const LINK = `${A}-l1`;
// A caller directory outside the data dir: RUNNER_TEMP on CI, ~/.cache locally.
const SHARED = SKIP ? "" : mkdtempSync(join(process.env.RUNNER_TEMP ?? join(homedir(), ".cache"), "quickchr-capture-"));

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
	if (errors.length > 0) throw new AggregateError(errors, "capture cleanup left resources behind");
}

async function run(chr: ChrInstance, command: string): Promise<string> {
	const { output } = await chr.exec(command);
	if (/failure|syntax error|bad command|no such item|expected /i.test(output)) {
		throw new Error(`${chr.name}: ${command}\n${output}`);
	}
	return output.trim();
}

async function frames(file: string | undefined): Promise<PcapFrame[]> {
	if (!file) throw new Error("no capture file recorded");
	return (await readPcap(file)).frames;
}

const requests = (fs: PcapFrame[]) => fs.filter((f) => f.kind === "icmp-request");

async function waitPing(chr: ChrInstance, target: string): Promise<void> {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const out = await run(chr, `:put [/ping ${target} count=1]`);
		if (out.split(/\r?\n/).at(-1)?.trim() === "1") return;
		if (Date.now() > deadline) throw new Error(`${chr.name}: no reply from ${target}`);
		await Bun.sleep(1000);
	}
}

describe.skipIf(SKIP)("per-NIC packet capture (#338)", () => {
	beforeAll(cleanup);
	afterAll(async () => {
		await cleanup();
		rmSync(SHARED, { recursive: true, force: true });
	});

	test("both ends, off/on/off, LACP both ways, UTC times, a new file per start, remove", async () => {
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const member = { type: "socket" as const, name: LINK, speed: 10000, duplex: "full" as const };

		const a = await QuickCHR.start({ ...imageTarget(), background: true, name: A,
			networks: ["user", { ...member, capture: { start: "off", dir: SHARED } }] });
		let b = await QuickCHR.start({ ...imageTarget(), background: true, name: B,
			networks: [{ type: "user", capture: true }, { ...member, capture: { dir: SHARED } }] });

		const aFile = a.captureFiles().ether2;
		const bFirst = b.captureFiles();
		expect(a.captureFiles()).toEqual({ ether2: expect.stringMatching(new RegExp(`${A}-ether2-\\d{8}T\\d{6}Z\\.pcap$`)) });
		expect(bFirst.ether1).toStartWith(join(b.state.machineDir, "captures", "ether1-"));
		expect(basename(bFirst.ether2 ?? "")).toStartWith(`${B}-ether2-`);
		expect(readdirSync(SHARED).sort()).toEqual([basename(aFile ?? ""), basename(bFirst.ether2 ?? "")].sort());

		for (const [chr, ip] of [[a, "10.98.0.1"], [b, "10.98.0.2"]] as const) {
			await run(chr, "/interface/bonding/add name=bond1 mode=802.3ad lacp-rate=1sec slaves=ether2");
			await run(chr, `/ip/address/add address=${ip}/24 interface=bond1`);
		}
		await waitPing(a, "10.98.0.2");
		/** A 5-ping block from A; every block must get all five replies. */
		const ping5 = async () => {
			const out = await run(a, ":put [/ping 10.98.0.2 count=5 interval=100ms]");
			expect(out.split(/\r?\n/).at(-1)?.trim()).toBe("5");
		};
		// The bond settles a moment after the first reply; wait for a whole block.
		const settled = Date.now() + 60_000;
		while ((await run(a, ":put [/ping 10.98.0.2 count=5 interval=100ms]")).split(/\r?\n/).at(-1)?.trim() !== "5") {
			if (Date.now() > settled) throw new Error("the bond never carried a whole 5-ping block");
			await Bun.sleep(1000);
		}

		// Off from boot: A's file is a bare pcap header, B's sees A's pings arrive.
		const bReqBefore = requests(await frames(bFirst.ether2)).length;
		const hostBefore = Date.now();
		await ping5();
		expect(await frames(aFile)).toHaveLength(0);
		const bReq = requests(await frames(bFirst.ether2));
		expect(bReq.length - bReqBefore).toBe(5);
		// TZ=UTC: a capture's time is host UTC to within about a second (lab: 0.03–1.02 s behind).
		const lagMs = (bReq[bReqBefore]?.tsMs ?? 0) - hostBefore;
		expect(lagMs).toBeGreaterThan(-3000);
		expect(lagMs).toBeLessThan(3000);

		await a.capture("ether2", "on");
		await ping5();
		await Bun.sleep(3000); // a few LACPDUs each way at lacp-rate=1sec
		await a.capture({ ether2: "off" });
		const aOn = await frames(aFile);
		expect(requests(aOn)).toHaveLength(5);
		await ping5();
		expect(requests(await frames(aFile))).toHaveLength(5);

		// LACP in both directions: from A's file once on, and B's from boot.
		const aMac = a.state.networks[1]?.mac?.toLowerCase();
		const bMac = b.state.networks[1]?.mac?.toLowerCase();
		for (const [fs, own] of [[aOn, aMac], [await frames(bFirst.ether2), bMac]] as const) {
			const lacp = fs.filter((f) => f.kind === "lacp");
			expect(lacp.some((f) => f.src === own)).toBe(true);
			expect(lacp.some((f) => f.src !== own)).toBe(true);
		}
		// The user NIC's boot capture carries quickchr's own REST traffic.
		expect((await frames(bFirst.ether1)).some((f) => f.kind === "tcp")).toBe(true);

		// A restart writes new files and keeps the old ones.
		await b.shutdown();
		b = await QuickCHR.start({ ...imageTarget(), background: true, name: B });
		const bSecond = b.captureFiles();
		expect(bSecond.ether1).not.toBe(bFirst.ether1);
		expect(bSecond.ether2).not.toBe(bFirst.ether2);
		for (const file of [bFirst.ether1, bFirst.ether2, bSecond.ether1, bSecond.ether2]) expect(existsSync(file ?? "")).toBe(true);
		expect(readdirSync(join(b.state.machineDir, "captures"))).toHaveLength(2);

		// remove() takes the machine-dir captures; the shared directory keeps all three files.
		const bDir = b.state.machineDir;
		await b.stop();
		await b.remove();
		expect(existsSync(bDir)).toBe(false);
		expect(readdirSync(SHARED)).toHaveLength(3);
	}, bootTestTimeout({ boots: 3 }));
});
