import { describe, test, expect } from "bun:test";
import {
	allocatePortBlock,
	buildPortMappings,
	checkPortConflicts,
	findAvailablePortBlock,
	buildHostfwdString,
	toChrPorts,
	validateExplicitExtraPorts,
} from "../../src/lib/network.ts";
import { parseForwardSpec } from "../../src/lib/forward-spec.ts";
import { DEFAULT_PORT_BASE, PORTS_PER_BLOCK, QuickCHRError, type MachineState } from "../../src/lib/types.ts";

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
	test("returns default base when no existing machines", () => {
		expect(allocatePortBlock([])).toBe(DEFAULT_PORT_BASE);
	});

	test("returns requested base when specified", () => {
		expect(allocatePortBlock([9100, 9110], 9200)).toBe(9200);
	});

	test("skips over allocated blocks", () => {
		expect(allocatePortBlock([9100])).toBe(9100 + PORTS_PER_BLOCK);
		expect(allocatePortBlock([9100, 9110])).toBe(9120);
	});

	test("skips a block that overlaps an unaligned used base", () => {
		expect(allocatePortBlock([9105])).toBe(9115);
	});
});

describe("findAvailablePortBlock", () => {
	// #140: stepping past a port something else is listening on used to land on the
	// next block unconditionally — which can be a stopped machine's, or one a
	// concurrent creation has reserved but not yet bound.
	test("stepping past a busy block does not land on a used one", async () => {
		const base = 47100;
		expect(await findAvailablePortBlock([base + PORTS_PER_BLOCK], [], [], base, new Set(), probeWith([base]))).toBe(
			base + 2 * PORTS_PER_BLOCK,
		);
	});

	test("a port in use on the live probe moves the allocator one block on", async () => {
		const base = 47120;
		expect(await findAvailablePortBlock([], [], [], base, new Set(), probeWith([base + 3]))).toBe(base + PORTS_PER_BLOCK);
	});

	test("the default probe sees a real listener", async () => {
		// One mapping on the OS-assigned port, not a block: a block starting near 65535
		// would overflow and throw PORT_CONFLICT (#394 review).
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
	test("findAvailablePortBlock skips a block holding a reserved receive port", async () => {
		const base = 47300;
		expect(await findAvailablePortBlock([], [], [], base, new Set([base + 2]), allFree)).toBe(base + PORTS_PER_BLOCK);
	});

	test("a reserved port on a fixed explicit forward does not walk the allocator", async () => {
		const base = 47320;
		const fixed = [{ name: "app", host: 47999, guest: 80, proto: "tcp" as const }];
		expect(await findAvailablePortBlock([], [], fixed, base, new Set([47999]), allFree)).toBe(base);
	});

	test("a reserved port on an unmapped offset of the candidate block rules the block out", async () => {
		const base = 47340;
		expect(await findAvailablePortBlock([], [], [], base, new Set([base + 6]), allFree)).toBe(base + PORTS_PER_BLOCK);
	});

	test("a reserved port where a fifth auto extra lands (+10, past the block) rules the block out", async () => {
		const base = 47360;
		const extras = Array.from({ length: 5 }, (_, i) => ({ name: `x${i}`, host: 0, guest: 1000 + i, proto: "tcp" as const }));
		// Without the extras check this returned `base`. The next block holds +10 itself.
		expect(await findAvailablePortBlock([], [], extras, base, new Set([base + 10]), allFree)).toBe(base + 2 * PORTS_PER_BLOCK);
	});

	test("reserved blocks do not use up the live-probe budget", async () => {
		const base = 48000;
		const reserved = new Set<number>();
		for (let i = 0; i < 25; i++) reserved.add(base + i * PORTS_PER_BLOCK + 3);
		expect(await findAvailablePortBlock([], [], [], base, reserved, allFree)).toBe(base + 25 * PORTS_PER_BLOCK);
	});

	test("reserved blocks are skipped without a probe; only the free block is probed", async () => {
		const base = 48000;
		const reserved = new Set<number>();
		for (let i = 0; i < 25; i++) reserved.add(base + i * PORTS_PER_BLOCK + 3);
		const probed = new Set<number>();
		const spy = async (port: number) => {
			probed.add(port);
			return true;
		};
		await findAvailablePortBlock([], [], [], base, reserved, spy);
		expect(Math.min(...probed)).toBe(base + 25 * PORTS_PER_BLOCK);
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

	test("includes extra port mappings", () => {
		const ports = buildPortMappings(9100, [], [
			{ name: "custom", host: 0, guest: 9999, proto: "tcp" },
		]);
		expect(ports.custom).toEqual({ name: "custom", host: 9106, guest: 9999, proto: "tcp" });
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
