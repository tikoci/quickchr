import { describe, test, expect } from "bun:test";
import {
	allocatePortBlock,
	buildPortMappings,
	checkPortConflicts,
	candidatePortBases,
	findAvailablePortBlocks,
	PORT_PROBE_BUDGET,
	buildHostfwdString,
	toChrPorts,
	validateExplicitExtraPorts,
} from "../../src/lib/network.ts";
import { parseForwardSpec } from "../../src/lib/forward-spec.ts";
import { DEFAULT_PORT_BASE, OVERFLOW_PORT_RANGE, PORT_BLOCK_RANGES, PORTS_PER_BLOCK, QuickCHRError, type MachineState } from "../../src/lib/types.ts";

/** A port probe that never touches the host: only `busy` ports are in use. Keeps the
 *  allocator tests independent of the runner's ephemeral ports (#332). */
function probeWith(busy: Iterable<number> = []): (port: number) => Promise<boolean> {
	const inUse = new Set(busy);
	return async (port) => !inUse.has(port);
}
const allFree = probeWith();

function fakeMachine(name: string, ports: Record<string, { name: string; host: number; guest: number; proto: "tcp" | "udp" }>): MachineState {
	return {
		name,
		version: "7.20",
		arch: "x86",
		cpu: 1,
		mem: 256,
		networks: [{ specifier: "user", id: "net0" }],
		ports,
		packages: [],
		portBase: ports.http?.host ?? 9100,
		excludePorts: [],
		extraPorts: [],
		extraDisks: [],
		bootDiskFormat: "raw",
		createdAt: "2024-01-01T00:00:00Z",
		status: "stopped",
		machineDir: `/tmp/${name}`,
	} as MachineState;
}

describe("allocatePortBlock", () => {
	test("returns 8810 when no machine exists (#407)", () => {
		expect(DEFAULT_PORT_BASE).toBe(8810);
		expect(allocatePortBlock([])).toBe(8810);
	});

	test("returns requested base when specified", () => {
		expect(allocatePortBlock([8810, 8820], 9200)).toBe(9200);
	});

	test("skips over allocated blocks", () => {
		expect(allocatePortBlock([8810])).toBe(8820);
		expect(allocatePortBlock([8810, 8820])).toBe(8830);
	});

	test("skips a block that overlaps an unaligned used base", () => {
		// 8815 overlaps both 8810 and 8820.
		expect(allocatePortBlock([8815])).toBe(8830);
	});

	test("legacy 9100-range machines do not move the new default", () => {
		expect(allocatePortBlock([9100, 9110, 9120])).toBe(8810);
	});
});

describe("candidatePortBases (#56)", () => {
	const all = [...candidatePortBases()];

	test("whole blocks of each range, in the decided order", () => {
		const head = all.slice(0, 32);
		expect(head).toEqual([
			8810, 8820, 8830, 8840, 8850, 8860,
			8504, 8514, 8524, 8534, 8544,
			8616, 8626, 8636, 8646,
			9451, 9461, 9471, 9481,
			9763, 9773, 9783,
			9701, 9711, 9721, 9731,
			6717, 6727, 6737, 6747, 6757,
			10000,
		]);
		for (const [first, last] of PORT_BLOCK_RANGES) {
			for (const base of all.filter((b) => b >= first && b <= last)) {
				expect(base + PORTS_PER_BLOCK - 1).toBeLessThanOrEqual(last);
			}
		}
	});

	test("overflow runs 10000–32759 upward and stops there", () => {
		expect(all.at(-1)).toBe(32750);
		expect((all.at(-1) ?? 0) + PORTS_PER_BLOCK - 1).toBe(OVERFLOW_PORT_RANGE[1]);
	});

	test("never offers QEMU's VNC range or tikoci 98xx container ports", () => {
		for (const base of all) {
			const last = base + PORTS_PER_BLOCK - 1;
			expect(last < 5915 || base > 5962).toBe(true);
			expect(last < 9800 || base > 9899).toBe(true);
		}
	});
});

describe("findAvailablePortBlocks", () => {
	test("an empty host gets 8810 and no extra blocks", async () => {
		expect(await findAvailablePortBlocks({ isFree: allFree })).toEqual({ portBase: 8810, extraPortBases: [] });
	});

	test("a busy port moves to the next block in range order", async () => {
		expect((await findAvailablePortBlocks({ isFree: probeWith([8813]) })).portBase).toBe(8820);
	});

	test("a busy last block of 8810–8872 moves on to 8504", async () => {
		const busy = [8810, 8820, 8830, 8840, 8850, 8860];
		expect((await findAvailablePortBlocks({ isFree: probeWith(busy) })).portBase).toBe(8504);
	});

	// #140: stepping past a port something else is listening on used to land on the
	// next block unconditionally — which can be a stopped machine's, or one a
	// concurrent creation has reserved but not yet bound.
	test("stepping past a busy block does not land on a used one", async () => {
		expect((await findAvailablePortBlocks({ usedBases: [8820], isFree: probeWith([8810]) })).portBase).toBe(8830);
	});

	test("every preferred range busy overflows into 10000+", async () => {
		const used = [...candidatePortBases()].filter((b) => b < 10000);
		expect((await findAvailablePortBlocks({ usedBases: used, isFree: allFree })).portBase).toBe(10000);
	});

	test("used blocks are skipped without spending the probe budget", async () => {
		const used = [...candidatePortBases()].slice(0, 200);
		const probed: number[] = [];
		const spy = async (port: number) => {
			probed.push(port);
			return true;
		};
		const { portBase } = await findAvailablePortBlocks({ usedBases: used, isFree: spy });
		expect(portBase).toBe([...candidatePortBases()][200] ?? -1);
		expect(Math.min(...probed)).toBe(portBase);
	});

	test("two busy ~100-port chunks do not exhaust the probe budget", async () => {
		// Windows reserves ports in ~100-port chunks (Hyper-V, WSL, Docker): ten blocks
		// each. Two of them busy at the head of the list still leave budget to spare.
		const candidates = [...candidatePortBases()];
		const busy = new Set<number>();
		for (const base of candidates.slice(0, 22)) for (let i = 0; i < PORTS_PER_BLOCK; i++) busy.add(base + i);
		const { portBase } = await findAvailablePortBlocks({ isFree: probeWith(busy) });
		expect(portBase).toBe(candidates[22] ?? -1);
	});

	test("PORT_CONFLICT once the probe budget is spent, suggesting an explicit portBase", async () => {
		const err = await findAvailablePortBlocks({ isFree: async () => false }).catch((e) => e);
		expect(err).toBeInstanceOf(QuickCHRError);
		expect((err as QuickCHRError).code).toBe("PORT_CONFLICT");
		expect((err as QuickCHRError).message).toContain(`probing ${PORT_PROBE_BUDGET} blocks`);
		expect((err as QuickCHRError).message).toContain("portBase");
	});

	test("PORT_CONFLICT when the overflow range is exhausted too", async () => {
		const used = [...candidatePortBases()];
		const err = await findAvailablePortBlocks({ usedBases: used, isFree: allFree }).catch((e) => e);
		expect(err).toBeInstanceOf(QuickCHRError);
		expect((err as QuickCHRError).code).toBe("PORT_CONFLICT");
		expect((err as QuickCHRError).message).toContain("10000–32759");
		expect((err as QuickCHRError).message).toContain("--port-base");
	});

	test("probes the services and +9 for one auto extra, never +6..+8", async () => {
		const probed = new Set<number>();
		const spy = async (port: number) => {
			probed.add(port);
			return true;
		};
		await findAvailablePortBlocks({ extraPorts: [auto("a")], isFree: spy, ipcOverTcp: false });
		expect([...probed].sort()).toEqual([8810, 8811, 8812, 8813, 8814, 8815, 8819]);
	});

	test("a second auto extra spills into a second whole block", async () => {
		const { portBase, extraPortBases } = await findAvailablePortBlocks({ extraPorts: [auto("a"), auto("b")], isFree: allFree });
		expect(portBase).toBe(8810);
		expect(extraPortBases).toEqual([8820]);
	});

	test("eight auto extras need one extra block; nine need two", async () => {
		const autos = (n: number) => Array.from({ length: n }, (_, i) => auto(`x${i}`));
		expect((await findAvailablePortBlocks({ extraPorts: autos(8), isFree: allFree })).extraPortBases).toEqual([8820]);
		expect((await findAvailablePortBlocks({ extraPorts: autos(9), isFree: allFree })).extraPortBases).toEqual([8820, 8830]);
	});

	test("an extra block never hands out its +6..+8 either", () => {
		const autos = Array.from({ length: 8 }, (_, i) => auto(`x${i}`));
		const hosts = Object.values(buildPortMappings(8810, [], autos, [8820])).map((p) => p.host);
		expect(hosts.slice(6)).toEqual([8819, 8820, 8821, 8822, 8823, 8824, 8825, 8829]);
	});

	test("an extra-block search re-probes nothing and spends no budget on blocks already probed", async () => {
		// The first 20 blocks are busy at +0 — free for an extra block, which wants +0 too.
		const candidates = [...candidatePortBases()];
		const busy = candidates.slice(0, 20);
		const calls = new Map<number, number>();
		const probe = async (port: number) => {
			calls.set(port, (calls.get(port) ?? 0) + 1);
			return !busy.includes(port);
		};
		const { portBase, extraPortBases } = await findAvailablePortBlocks({ extraPorts: [auto("a"), auto("b")], isFree: probe });
		expect(portBase).toBe(candidates[20] ?? -1);
		expect(extraPortBases).toEqual([candidates[21] ?? -1]);
		expect(Math.max(...calls.values())).toBe(1);
	});

	test("on Windows the primary probe covers QEMU's +6..+8 sockets", async () => {
		expect((await findAvailablePortBlocks({ ipcOverTcp: true, isFree: probeWith([8817]) })).portBase).toBe(8820);
		expect((await findAvailablePortBlocks({ ipcOverTcp: false, isFree: probeWith([8817]) })).portBase).toBe(8810);
	});

	test("a busy fixed TCP forward is named at once, not walked through the budget", async () => {
		const fixed = { name: "app", host: 47999, guest: 80, proto: "tcp" as const };
		let probes = 0;
		const probe = async (port: number) => {
			probes++;
			return port !== 47999;
		};
		const err = await findAvailablePortBlocks({ extraPorts: [fixed], isFree: probe }).catch((e) => e);
		expect((err as QuickCHRError).code).toBe("PORT_CONFLICT");
		expect((err as QuickCHRError).message).toContain('"app" host=47999');
		expect(probes).toBe(1);
	});

	test("only the surviving mapping of a repeated name is probed", async () => {
		const extras = [
			{ name: "smb", host: 47999, guest: 445, proto: "tcp" as const },
			{ name: "smb", host: 48000, guest: 445, proto: "tcp" as const },
		];
		expect((await findAvailablePortBlocks({ extraPorts: extras, isFree: probeWith([47999]) })).portBase).toBe(8810);
		const err = await findAvailablePortBlocks({ extraPorts: extras, isFree: probeWith([48000]) }).catch((e) => e);
		expect((err as QuickCHRError).code).toBe("PORT_CONFLICT");
	});

	test("a replaced forward takes no slot and needs no extra block (final Codex review)", async () => {
		const twice = [auto("smb"), auto("smb")];
		const { extraPortBases } = await findAvailablePortBlocks({ portBase: 9000, extraPorts: twice, isFree: allFree });
		expect(extraPortBases).toEqual([]);
		expect(buildPortMappings(9000, [], twice).smb?.host).toBe(9009);
	});

	test("a replaced fixed forward does not reorder auto slots (Codex re-check)", () => {
		const extras = [
			{ name: "smb", host: 48000, guest: 445, proto: "tcp" as const },
			{ name: "second", host: 0, guest: 80, proto: "tcp" as const },
			auto("smb"),
		];
		const ports = buildPortMappings(9000, [], extras, [8810]);
		expect([ports.second?.host, ports.smb?.host]).toEqual([9009, 8810]);
	});

	test("a busy unnamed fixed forward is reported by its generated name", async () => {
		const err = await findAvailablePortBlocks({
			extraPorts: [{ name: "", host: 47999, guest: 80, proto: "tcp" }],
			isFree: probeWith([47999]),
		}).catch((e) => e);
		expect((err as QuickCHRError).message).toContain('"custom-0" host=47999');
	});

	test("a replaced explicit forward is not validated (final Codex review)", () => {
		const extras = [
			{ name: "smb", host: 9006, guest: 445, proto: "tcp" as const },
			{ name: "smb", host: 48000, guest: 445, proto: "tcp" as const },
		];
		expect(() => validateExplicitExtraPorts(extras, 9000)).not.toThrow();
	});

	test("a service replaced by a fixed forward is not probed at its offset (final Codex review)", async () => {
		const winbox = { name: "winbox", host: 48001, guest: 8291, proto: "tcp" as const };
		expect((await findAvailablePortBlocks({ extraPorts: [winbox], isFree: probeWith([8815]), ipcOverTcp: false })).portBase).toBe(8810);
		expect(() => validateExplicitExtraPorts([{ name: "winbox", host: 9005, guest: 8291, proto: "tcp" }], 9000)).not.toThrow();
	});

	test("no block, primary or extra, is chosen over a fixed forward's host", async () => {
		const fixed = { name: "app", host: 8810, guest: 80, proto: "tcp" as const };
		const explicit = await findAvailablePortBlocks({ portBase: 9000, extraPorts: [auto("a"), auto("b"), fixed], isFree: allFree });
		expect(explicit.extraPortBases).toEqual([8820]);
		expect(() => validateExplicitExtraPorts([auto("a"), auto("b"), fixed], 9000, [], [], undefined, explicit.extraPortBases)).not.toThrow();
		expect((await findAvailablePortBlocks({ extraPorts: [fixed], isFree: allFree })).portBase).toBe(8820);
	});

	test("an explicit portBase skips the fixed-forward check, as before", async () => {
		const fixed = { name: "app", host: 47999, guest: 80, proto: "tcp" as const };
		expect((await findAvailablePortBlocks({ portBase: 9000, extraPorts: [fixed], isFree: probeWith([47999]) })).portBase).toBe(9000);
	});

	test("explicit-host extras need no slot", async () => {
		const fixed = { name: "app", host: 47999, guest: 80, proto: "tcp" as const };
		expect((await findAvailablePortBlocks({ extraPorts: [fixed, auto("a")], isFree: allFree })).extraPortBases).toEqual([]);
	});

	test("an explicit portBase is kept without a probe; only the extra block is searched", async () => {
		const { portBase, extraPortBases } = await findAvailablePortBlocks({
			portBase: 8820,
			extraPorts: [auto("a"), auto("b")],
			isFree: allFree,
		});
		expect(portBase).toBe(8820);
		expect(extraPortBases).toEqual([8810]);
	});
});

function auto(name: string) {
	return { name, host: 0, guest: 1000, proto: "tcp" as const };
}

describe("checkPortConflicts", () => {
	test("the default probe sees a real listener", async () => {
		const busy = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		try {
			const mapping = { name: "http", host: busy.port, guest: 80, proto: "tcp" as const };
			expect(await checkPortConflicts({ http: mapping })).toEqual([mapping]);
		} finally {
			busy.stop(true);
		}
	});
});

describe("receive slots in the port checks (#299)", () => {
	test("a block holding a reserved receive port is skipped", async () => {
		expect((await findAvailablePortBlocks({ reservedHosts: new Set([8812]), isFree: allFree })).portBase).toBe(8820);
	});

	test("a reserved port on a fixed explicit forward does not walk the allocator", async () => {
		const fixed = [{ name: "app", host: 47999, guest: 80, proto: "tcp" as const }];
		expect((await findAvailablePortBlocks({ extraPorts: fixed, reservedHosts: new Set([47999]), isFree: allFree })).portBase).toBe(8810);
	});

	test("a reserved port on an unmapped offset of the candidate block rules the block out", async () => {
		expect((await findAvailablePortBlocks({ reservedHosts: new Set([8816]), isFree: allFree })).portBase).toBe(8820);
	});

	test("a reserved port in the would-be extra block moves only the extra block", async () => {
		const { portBase, extraPortBases } = await findAvailablePortBlocks({
			extraPorts: [auto("a"), auto("b")],
			reservedHosts: new Set([8825]),
			isFree: allFree,
		});
		expect(portBase).toBe(8810);
		expect(extraPortBases).toEqual([8830]);
	});

	test("reserved blocks do not use up the live-probe budget", async () => {
		const candidates = [...candidatePortBases()];
		const reserved = new Set(candidates.slice(0, PORT_PROBE_BUDGET + 5).map((b) => b + 3));
		expect((await findAvailablePortBlocks({ reservedHosts: reserved, isFree: allFree })).portBase).toBe(candidates[PORT_PROBE_BUDGET + 5] ?? -1);
	});

	test("an explicit forward inside another machine's block (unmapped offset) is a PORT_CONFLICT", () => {
		const other = fakeMachine("chr-blk", { http: { name: "http", host: 9400, guest: 80, proto: "tcp" } });
		expect(() =>
			validateExplicitExtraPorts([{ name: "app", host: 9406, guest: 80, proto: "tcp" }], 9200, [], [other]),
		).toThrow(/port block 9400/);
	});

	test("an explicit forward on another machine's receive port is a PORT_CONFLICT", () => {
		const other = { ...fakeMachine("chr-rx", {}), receivePorts: [{ name: "tzsp", port: 37008, proto: "udp" as const }] };
		expect(() =>
			validateExplicitExtraPorts([{ name: "x", host: 37008, guest: 37008, proto: "udp" }], 9200, [], [other]),
		).toThrow(/receive tzsp/);
	});

	test("receive slots never become hostfwd directives", () => {
		expect(buildHostfwdString(buildPortMappings(9100))).not.toContain("37008");
	});
});

describe("buildPortMappings", () => {
	test("builds default mappings from base", () => {
		const ports = buildPortMappings(9100);
		expect(ports.http).toEqual({ name: "http", host: 9100, guest: 80, proto: "tcp" });
		expect(ports.ssh).toEqual({ name: "ssh", host: 9102, guest: 22, proto: "tcp" });
		expect(ports.winbox).toEqual({ name: "winbox", host: 9105, guest: 8291, proto: "tcp" });
	});

	test("excludes specified ports", () => {
		const ports = buildPortMappings(9100, ["winbox", "api-ssl"]);
		expect(ports.winbox).toBeUndefined();
		expect(ports["api-ssl"]).toBeUndefined();
		expect(ports.http).toBeDefined();
	});

	test("the first auto extra goes at +9, never +6..+8 (#407)", () => {
		const ports = buildPortMappings(8810, [], [
			{ name: "custom", host: 0, guest: 9999, proto: "tcp" },
		]);
		expect(ports.custom).toEqual({ name: "custom", host: 8819, guest: 9999, proto: "tcp" });
		for (const p of Object.values(ports)) expect([8816, 8817, 8818]).not.toContain(p.host);
	});

	test("further auto extras fill the extra block from +0; explicit ones take no slot", () => {
		const ports = buildPortMappings(8810, [], [
			auto("a"),
			{ name: "fixed", host: 47000, guest: 1, proto: "tcp" },
			auto("b"),
			auto("c"),
		], [8830]);
		expect([ports.a?.host, ports.fixed?.host, ports.b?.host, ports.c?.host]).toEqual([8819, 47000, 8830, 8831]);
	});

	test("auto extras with no extra block to go in are a PORT_CONFLICT", () => {
		expect(() => buildPortMappings(8810, [], [auto("a"), auto("b")])).toThrow(/extra port block/);
	});

	test("same-name extra port replaces the built-in mapping", () => {
		const ports = buildPortMappings(9100, [], [
			{ name: "winbox", host: 8291, guest: 8291, proto: "tcp" },
		]);
		const hostfwd = buildHostfwdString(ports);

		expect(ports.winbox).toEqual({ name: "winbox", host: 8291, guest: 8291, proto: "tcp" });
		expect(toChrPorts(ports).winbox).toBe(8291);
		expect(hostfwd).toContain("hostfwd=tcp::8291-:8291");
		expect(hostfwd).not.toContain("hostfwd=tcp::9105-:8291");
	});

	test("parsed --forward winbox:8291 drives the same replacement behavior", () => {
		const ports = buildPortMappings(9100, [], [parseForwardSpec("winbox:8291")]);

		expect(ports.winbox).toEqual({ name: "winbox", host: 8291, guest: 8291, proto: "tcp" });
	});

	test("last extra port wins when names repeat", () => {
		const ports = buildPortMappings(9100, [], [
			{ name: "smb", host: 9145, guest: 445, proto: "tcp" },
			{ name: "smb", host: 9445, guest: 445, proto: "tcp" },
		]);

		expect(ports.smb).toEqual({ name: "smb", host: 9445, guest: 445, proto: "tcp" });
		expect(Object.values(ports).some((p) => p.host === 9145 && p.guest === 445)).toBe(false);
	});

	test("supports custom Dude/WinBox-style guest 8291 mapping", () => {
		const ports = buildPortMappings(9100, [], [
			{ name: "dude-winbox", host: 9291, guest: 8291, proto: "tcp" },
		]);
		const hostfwd = buildHostfwdString(ports);

		expect(ports["dude-winbox"]).toEqual({ name: "dude-winbox", host: 9291, guest: 8291, proto: "tcp" });
		expect(hostfwd).toContain("hostfwd=tcp::9291-:8291");
	});
});

describe("buildHostfwdString", () => {
	test("builds comma-separated hostfwd string", () => {
		const ports = buildPortMappings(9100, ["https", "api", "api-ssl", "winbox"]);
		const hostfwd = buildHostfwdString(ports);
		expect(hostfwd).toContain("hostfwd=tcp::9100-:80");
		expect(hostfwd).toContain("hostfwd=tcp::9102-:22");
	});

	test("returns empty string for no ports", () => {
		expect(buildHostfwdString({})).toBe("");
	});
});

describe("toChrPorts", () => {
	test("converts port mappings to ChrPorts", () => {
		const ports = buildPortMappings(9100);
		const chr = toChrPorts(ports);
		expect(chr.http).toBe(9100);
		expect(chr.ssh).toBe(9102);
		expect(chr.apiSsl).toBe(9104);
	});
});

describe("validateExplicitExtraPorts", () => {
	const otherMachine = fakeMachine("chr-other", {
		http: { name: "http", host: 9100, guest: 80, proto: "tcp" },
		ssh: { name: "ssh", host: 9102, guest: 22, proto: "tcp" },
	});

	test("no-op for empty / undefined extras", () => {
		expect(() => validateExplicitExtraPorts(undefined, 9200, [], [otherMachine])).not.toThrow();
		expect(() => validateExplicitExtraPorts([], 9200, [], [otherMachine])).not.toThrow();
	});

	test("happy path: explicit host on free port passes", () => {
		expect(() =>
			validateExplicitExtraPorts(
				[{ name: "smb", host: 4445, guest: 445, proto: "tcp" }],
				9200,
				[],
				[otherMachine],
			),
		).not.toThrow();
	});

	test("auto-allocated extras (host=0) are skipped", () => {
		expect(() =>
			validateExplicitExtraPorts(
				[{ name: "auto", host: 0, guest: 1234, proto: "tcp" }],
				9100, // would collide with otherMachine's http if checked, but host=0 means auto
				[],
				[otherMachine],
			),
		).not.toThrow();
	});

	test("throws PORT_CONFLICT on collision with another machine's port", () => {
		try {
			validateExplicitExtraPorts(
				[{ name: "smb", host: 9100, guest: 445, proto: "tcp" }],
				9200,
				[],
				[otherMachine],
			);
			throw new Error("expected throw");
		} catch (err) {
			expect(err).toBeInstanceOf(QuickCHRError);
			expect((err as QuickCHRError).code).toBe("PORT_CONFLICT");
			expect((err as QuickCHRError).message).toContain("chr-other");
			expect((err as QuickCHRError).message).toContain("9100");
		}
	});

	test("throws PORT_CONFLICT when explicit host collides with own SERVICE_PORTS", () => {
		// portBase=9200 → http=9200; explicit host=9200 collides with built-in http
		try {
			validateExplicitExtraPorts(
				[{ name: "smb", host: 9200, guest: 445, proto: "tcp" }],
				9200,
				[],
				[],
			);
			throw new Error("expected throw");
		} catch (err) {
			expect(err).toBeInstanceOf(QuickCHRError);
			expect((err as QuickCHRError).code).toBe("PORT_CONFLICT");
			expect((err as QuickCHRError).message).toContain("http");
		}
	});

	test("an explicit host on +6..+8 of any own block is refused on every OS (#407)", () => {
		for (const host of [9206, 9207, 9208]) {
			expect(() => validateExplicitExtraPorts([{ name: "x", host, guest: 1, proto: "tcp" }], 9200)).toThrow(/reserved for QEMU/);
		}
		const extras = [auto("a"), auto("b"), { name: "x", host: 9306, guest: 1, proto: "tcp" as const }];
		expect(() => validateExplicitExtraPorts(extras, 9200, [], [], undefined, [9300])).toThrow(/port block 9300, reserved/);
	});

	test("an explicit host on an auto extra's slot is refused", () => {
		const extras = [auto("a"), auto("b"), { name: "x", host: 9300, guest: 1, proto: "tcp" as const }];
		expect(() => validateExplicitExtraPorts(extras, 9200, [], [], undefined, [9300])).toThrow(/auto-placed extra/);
		expect(() => validateExplicitExtraPorts([auto("a"), { name: "x", host: 9209, guest: 1, proto: "tcp" }], 9200)).toThrow(/auto-placed extra/);
	});

	test("an explicit host inside another machine's extra block is refused", () => {
		const other = { ...fakeMachine("chr-two", { http: { name: "http", host: 9400, guest: 80, proto: "tcp" } }), extraPortBases: [9500] };
		expect(() =>
			validateExplicitExtraPorts([{ name: "app", host: 9507, guest: 80, proto: "tcp" }], 9200, [], [other]),
		).toThrow(/port block 9500/);
	});

	test("excluded service ports do not trigger built-in collision", () => {
		// http excluded → host 9200 is free for an extra
		expect(() =>
			validateExplicitExtraPorts(
				[{ name: "smb", host: 9200, guest: 445, proto: "tcp" }],
				9200,
				["http"],
				[],
			),
		).not.toThrow();
	});

	test("throws PORT_CONFLICT on duplicate hosts within same extras set", () => {
		try {
			validateExplicitExtraPorts(
				[
					{ name: "a", host: 5000, guest: 1, proto: "tcp" },
					{ name: "b", host: 5000, guest: 2, proto: "tcp" },
				],
				9200,
				[],
				[],
			);
			throw new Error("expected throw");
		} catch (err) {
			expect(err).toBeInstanceOf(QuickCHRError);
			expect((err as QuickCHRError).code).toBe("PORT_CONFLICT");
			expect((err as QuickCHRError).message).toContain("5000");
		}
	});

	test("self-exclusion: ownMachineName skips that machine's ports", () => {
		// otherMachine owns 9100; pass ownMachineName="chr-other" → no conflict
		expect(() =>
			validateExplicitExtraPorts(
				[{ name: "smb", host: 9100, guest: 445, proto: "tcp" }],
				9200,
				[],
				[otherMachine],
				"chr-other",
			),
		).not.toThrow();
	});
});
