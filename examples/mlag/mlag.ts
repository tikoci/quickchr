#!/usr/bin/env bun
/**
 * mlag — an MLAG switch pair and two LACP-bonded hosts, joined by quickchr socket links.
 *
 * Four CHRs. switch1 and switch2 run MLAG with spanning tree off and a peer link between them.
 * host1 and host2 each bond one cable to each switch with LACP (802.3ad). While host1 pings
 * host2 every 100 ms, the script pulls cables, silences one end of a cable, drops one
 * direction of a cable, cuts the peer link, and hangs, reboots, power-cuts and restores the
 * MLAG primary, then reports the longest gap in the pings for each step. The primary is
 * rebooted twice: once as a CHR reboots, every cable keeping carrier, and once with its ports
 * going down while it reboots, as a hardware switch's do. For the primary's faults host1 runs
 * a second stream, aimed around the primary while the first goes through it, and the
 * switches' MLAG state is read every second (EdPa, 274744 #67).
 *
 * The lab is a cut-down copy of the "Small" lab in narrowin/mikrotik-mlag-testsuite
 * (Apache-2.0), which runs the same design in containerlab. Its faults follow the CHR cases in
 * Larsa's "RouterOS MLAG: use cases, known issues and fixes" forum thread. See README.md.
 *
 * With --two-pair it boots six CHRs instead: two MLAG pairs joined by one LACP bond, host1 on
 * pair A and host2 on pair B (narrowin's two-pair lab, #345). The faults there are a hang, a
 * reboot of pair A's primary and of its secondary, and an in-place power cycle of the primary.
 *
 * Run:  bun run mlag.ts [--version 7.25.2] [--two-pair] [--cli] [--lacp-strict]
 *                      [--lacp-fallback | --no-lacp-fallback] [--mlag-init-delay 2m] [--flood] [--capture <dir>] [--json <file>]
 *                      [--socket-mode dgram|listen-connect|mcast] [--keep]
 *   --two-pair          two MLAG pairs joined by one bond, six CHRs (see README "Two pairs")
 *   --version           pin a RouterOS build (default: the stable channel)
 *   --channel           boot the latest build of a channel instead (stable, long-term, …)
 *   --cli               boot, configure and power-cycle through the quickchr CLI
 *   --lacp-strict       set lacp-strict=yes min-links=1 on the switches' host bonds (7.26beta4+);
 *                       with --two-pair, on the inter-pair bond instead
 *   --lacp-fallback     set mlag-lacp-fallback=yes on both switches (RouterOS 7.25+), the default
 *                       through 7.26rc2
 *   --no-lacp-fallback  set mlag-lacp-fallback=no (7.25+), the default for new bridges since
 *                       7.26rc4. With neither option the build's own default applies, so compare
 *                       builds across that change with one of the two, not with the defaults
 *   --mlag-init-delay   set mlag-init-delay on both switches' bridge (7.25.2 takes 1m to 1h; default 1m)
 *   --flood             host1 also sends a broadcast and an unknown-unicast ping stream, 10 per
 *                       second each, so --capture can show frames looped back to a bond
 *   --capture <dir>     record every cable NIC from boot into pcap files in <dir> (kept)
 *   --json <file>       write the run as JSON: its options and builds, one record per step
 *                       (rewritten after each step, so a run that dies keeps what it measured)
 *   --socket-mode       create the links in this mode (default: the platform's — dgram, or
 *                       listen-connect on Windows); listen-connect runs Windows' transport here
 *   --keep              leave the lab running after a successful run
 */
import { mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	createNamedSocket,
	getNamedSocket,
	QuickCHR,
	removeNamedSocket,
	type Channel,
	type ChrInstance,
	type FaultDrop,
	type LinkState,
	type NetworkInput,
	type SocketMode,
} from "../../src/index.ts";
import { check, exampleMachineName, runExample } from "../lib.ts";

const argv = process.argv.slice(2);
// Every argument is checked before anything boots: a misspelled or `--name=value` option would
// otherwise be ignored, and the run would measure the defaults under the variant it was asked for.
const FLAGS = ["--cli", "--keep", "--lacp-fallback", "--no-lacp-fallback", "--lacp-strict", "--two-pair", "--flood"];
const OPERANDS = ["--version", "--channel", "--mlag-init-delay", "--capture", "--json", "--socket-mode"];
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i] as string;
	const [name] = arg.split("=");
	check(!arg.includes("=") || !OPERANDS.includes(name as string), `${arg}: give the value as a separate argument (${name} <value>)`);
	check(FLAGS.includes(arg) || OPERANDS.includes(arg), `unknown argument ${arg} (options: ${[...FLAGS, ...OPERANDS].join(" ")})`);
	check(argv.indexOf(arg) === i, `${arg} is given more than once`);
	if (OPERANDS.includes(arg)) i++;
}
const cliMode = argv.includes("--cli");
const keep = argv.includes("--keep");
const lacpFallback = argv.includes("--lacp-fallback");
const noLacpFallback = argv.includes("--no-lacp-fallback");
check(!(lacpFallback && noLacpFallback), "--lacp-fallback and --no-lacp-fallback are exclusive");
/** The bridge's mlag-lacp-fallback setting, or "" to leave the build's default (no since 7.26rc4). */
const FALLBACK = lacpFallback ? " mlag-lacp-fallback=yes" : noLacpFallback ? " mlag-lacp-fallback=no" : "";
const lacpStrict = argv.includes("--lacp-strict");
const twoPair = argv.includes("--two-pair");
const flood = argv.includes("--flood");
/** The value after `--<name>`, or undefined when the flag is absent. */
function operand(name: string): string | undefined {
	const index = argv.indexOf(`--${name}`);
	if (index < 0) return undefined;
	const value = argv[index + 1];
	check(value && !value.startsWith("--"), `--${name} needs a value`);
	return value;
}
const version = operand("version");
const channel = operand("channel");
check(!(version && channel), "--version and --channel are exclusive");
check(!channel || ["stable", "long-term", "testing", "development"].includes(channel), "--channel must be stable, long-term, testing or development");
/** mlag-init-delay in seconds; RouterOS 7.25.2 accepts 1m to 1h (default 1m). */
const mlagInitDelay = (() => {
	const value = operand("mlag-init-delay");
	if (!value) return undefined;
	const [, n, unit] = value.match(/^(\d+)(s|m|h)?$/) ?? [];
	check(n, "--mlag-init-delay takes a time in s, m or h, such as 2m or 90s");
	const seconds = Number(n) * (unit === "h" ? 3600 : unit === "m" ? 60 : 1);
	check(seconds >= 60 && seconds <= 3600, "--mlag-init-delay must be 1m to 1h (RouterOS 7.25.2's range)");
	return seconds;
})();
/** Where every cable NIC's pcap goes; quickchr never deletes or overwrites files there. */
const captureDir = (() => {
	const given = operand("capture");
	if (!given) return undefined;
	const dir = isAbsolute(given) ? given : resolve(given);
	// The CLI's NIC options end a value at a comma, so capture-dir= can't carry one.
	check(!cliMode || !dir.includes(","), `--capture: with --cli the directory path can't contain a comma (${dir})`);
	return dir;
})();
/** Where the run's JSON record goes (see RunRecord). */
const jsonFile = (() => {
	const given = operand("json");
	return given ? (isAbsolute(given) ? given : resolve(given)) : undefined;
})();
const requestedSocketMode = operand("socket-mode") as SocketMode | undefined;
check(!requestedSocketMode || ["dgram", "listen-connect", "mcast"].includes(requestedSocketMode), `--socket-mode must be dgram, listen-connect or mcast`);
/** The transport of the links: quickchr picks listen-connect on Windows, dgram elsewhere. */
const socketMode = requestedSocketMode ?? (process.platform === "win32" ? "listen-connect" : "dgram");

/**
 * QEMU's virtio-net leaves speed and duplex unspecified unless it is told otherwise, and RouterOS
 * then shows the port with no rate and `full-duplex: no`. It gives such a port LACP key 0, and
 * the bond never forms. Every cable NIC therefore reports 10 Gbit/s full duplex: the `speed` and
 * `duplex` NIC options, or the same suffix on `--add-network`.
 */
const FULL_DUPLEX_10G = { speed: 10000, duplex: "full" } as const;

type PairRole = "switch-a1" | "switch-a2" | "switch-b1" | "switch-b2";
type Role = "switch1" | "switch2" | "host1" | "host2" | PairRole;
/** The two pairs of --two-pair: pair A carries host1, pair B host2. Each pair's first switch is its primary. */
const PAIRS: Record<"A" | "B", [PairRole, PairRole]> = { A: ["switch-a1", "switch-a2"], B: ["switch-b1", "switch-b2"] };
const ROLES: Role[] = twoPair
	? ["switch-a1", "switch-a2", "switch-b1", "switch-b2", "host1", "host2"]
	: ["switch1", "switch2", "host1", "host2"];

/**
 * The cables. Each machine's `ether1` is a user-mode NIC for quickchr's own management; the
 * cables follow in this order, so the first is `ether2`, and so on.
 */
const CABLES: Partial<Record<Role, string[]>> = twoPair
	? {
		// The inter-pair bond follows narrowin's two-pair lab: a1 ether3 to b1 ether3, a2 to b2.
		"switch-a1": ["peer-a", "ab1", "h1-a1"], // ether2 peer link, ether3 to switch-b1, ether4 to host1
		"switch-a2": ["peer-a", "ab2", "h1-a2"],
		"switch-b1": ["peer-b", "ab1", "h2-b1"], // ether2 peer link, ether3 to switch-a1, ether4 to host2
		"switch-b2": ["peer-b", "ab2", "h2-b2"],
		host1: ["h1-a1", "h1-a2"], // ether2 to switch-a1, ether3 to switch-a2
		host2: ["h2-b1", "h2-b2"],
	}
	: {
		switch1: ["peer", "h1-s1", "h2-s1"], // ether2 peer link, ether3 to host1, ether4 to host2
		switch2: ["peer", "h1-s2", "h2-s2"],
		host1: ["h1-s1", "h1-s2"], // ether2 to switch1, ether3 to switch2
		host2: ["h2-s1", "h2-s2"],
	};
function cablesOf(role: Role): string[] {
	return CABLES[role] ?? [];
}

/** Where one end of a cable plugs in. */
interface End { role: Role; ether: string }
function endsOf(cable: string): End[] {
	return ROLES.flatMap(role => {
		const index = cablesOf(role).indexOf(cable);
		return index < 0 ? [] : [{ role, ether: `ether${index + 2}` }];
	});
}

/**
 * The switches' log, read after each switch fault (newLogLines()). RouterOS logs MLAG events on
 * `bridge,info` and `bridge,warning` (274744 #69), which the default rules already keep in
 * memory. Every REST call the lab makes also logs a login (`account`), several a second during
 * a step, so the memory log is made long enough to still hold a step's bridge lines at its end.
 */
const SWITCH_LOGGING = ["/system/logging/action/set [find name=memory] memory-lines=10000"];

/** Configuration after the narrowin Small lab's switch.rsc (two-pair: its two-pair lab), with spanning tree off. */
const CONFIG: Partial<Record<Role, string[]>> = twoPair
	? {
		"switch-a1": pairSwitchConfig("a", 1),
		"switch-a2": pairSwitchConfig("a", 2),
		"switch-b1": pairSwitchConfig("b", 1),
		"switch-b2": pairSwitchConfig("b", 2),
		host1: hostConfig(1),
		host2: hostConfig(2),
	}
	: {
		switch1: switchConfig(1),
		switch2: switchConfig(2),
		host1: hostConfig(1),
		host2: hostConfig(2),
	};

function switchConfig(n: number): string[] {
	const strict = lacpStrict ? " lacp-strict=yes min-links=1" : "";
	return [
		`/system/identity/set name=switch${n}`,
		// A host bond's mlag-id must match on both switches; that is what makes the pair one
		// LACP partner. lacp-rate=1sec lets a cable rejoin in seconds rather than 30 to 90 s.
		// --lacp-strict withdraws a bond with no negotiated member, so MLAG forwards over the
		// peer link instead (narrowin's "Small strict" lab).
		`/interface/bonding/add name=host1 mode=802.3ad mlag-id=1 slaves=ether3 lacp-rate=1sec${strict}`,
		`/interface/bonding/add name=host2 mode=802.3ad mlag-id=2 slaves=ether4 lacp-rate=1sec${strict}`,
		// MLAG carries the host VLAN tagged on the peer link. mlag-priority (0..128, default 128)
		// elects the primary; the lower value wins, so switch1 is always the primary.
		// mlag-init-delay holds a rebooted peer's MLAG ports down for that long (default 1m).
		mlagBridge(n === 1),
		"/interface/bridge/port/add bridge=bridge interface=ether2",
		"/interface/bridge/port/add bridge=bridge interface=host1 pvid=10",
		"/interface/bridge/port/add bridge=bridge interface=host2 pvid=10",
		"/interface/bridge/vlan/add bridge=bridge tagged=ether2 vlan-ids=10",
		...SWITCH_LOGGING,
	];
}

/** The MLAG bridge both layouts share: STP off, the primary by mlag-priority, and the options. */
function mlagBridge(primary: boolean): string {
	return `/interface/bridge/add name=bridge vlan-filtering=yes protocol-mode=none mlag-peer-port=ether2${primary ? " mlag-priority=64" : ""}${FALLBACK}${mlagInitDelay ? ` mlag-init-delay=${mlagInitDelay}s` : ""}`;
}

/**
 * One switch of a pair in --two-pair, after narrowin's two-pair switch.rsc: the inter-pair bond
 * on ether3 (one mlag-id per pair, so the pair is one LACP partner to the other pair), and the
 * pair's host on ether4. --lacp-strict goes on the inter-pair bond, as in narrowin's
 * two-pair-strict lab. The bonds are created before MLAG is set on the bridge, as in the
 * single pair.
 */
function pairSwitchConfig(pair: "a" | "b", n: 1 | 2): string[] {
	const strict = lacpStrict ? " lacp-strict=yes min-links=1" : "";
	const host = pair === "a" ? "host1" : "host2";
	return [
		`/system/identity/set name=switch-${pair}${n}`,
		`/interface/bonding/add name=inter-pair mode=802.3ad mlag-id=${pair === "a" ? 10 : 20} slaves=ether3 lacp-rate=1sec${strict}`,
		`/interface/bonding/add name=${host} mode=802.3ad mlag-id=${pair === "a" ? 1 : 2} slaves=ether4 lacp-rate=1sec`,
		mlagBridge(n === 1),
		"/interface/bridge/port/add bridge=bridge interface=ether2",
		"/interface/bridge/port/add bridge=bridge interface=inter-pair pvid=10",
		`/interface/bridge/port/add bridge=bridge interface=${host} pvid=10`,
		"/interface/bridge/vlan/add bridge=bridge tagged=ether2 vlan-ids=10",
		...SWITCH_LOGGING,
	];
}

function hostConfig(n: number): string[] {
	return [
		`/system/identity/set name=host${n}`,
		"/interface/bonding/add name=bond0 mode=802.3ad slaves=ether2,ether3 lacp-rate=1sec",
		`/ip/address/add address=10.0.10.${n}/24 interface=bond0`,
	];
}

// ── quickchr access: library or CLI ───────────────────────────────────────────

async function cli(args: string[]): Promise<string> {
	const invocation = process.env.QUICKCHR?.trim().split(/\s+/) ?? ["bun", "run", join(import.meta.dir, "../../src/cli/index.ts")];
	// Own process group (POSIX): a terminal Ctrl-C reaches only this script, whose teardown
	// waits for the child. A `quickchr start` killed mid-boot could otherwise leave a QEMU it had
	// spawned with no machine.json for teardown to find.
	const child = Bun.spawn([...invocation, ...args], { stdout: "pipe", stderr: "inherit", detached: process.platform !== "win32" });
	const output = await new Response(child.stdout).text();
	check(await child.exited === 0, `quickchr ${args.slice(0, 2).join(" ")} failed`);
	return output;
}

/**
 * A managed login with admin disabled: the lab's management forwards are reachable from the
 * host's network, so no machine keeps the passwordless factory admin. `exec()` and `rest()`
 * use the managed login.
 */
async function boot(prefix: string, role: Role): Promise<ChrInstance> {
	const name = `${prefix}-${role}`;
	const capture = captureDir ? { capture: { start: "on", dir: captureDir } as const } : {};
	const cables: NetworkInput[] = cablesOf(role).map(cable => ({ type: "socket", name: `${prefix}-${cable}`, ...FULL_DUPLEX_10G, ...capture }));
	if (cliMode) {
		const args = ["start", name, ...(version ? ["--version", version] : ["--channel", channel ?? "stable"]),
			"--secure-login", "--disable-admin", "--mem", "256", "--add-network", "user"];
		for (const cable of cablesOf(role)) {
			args.push("--add-network", `socket::${prefix}-${cable},speed=${FULL_DUPLEX_10G.speed},duplex=${FULL_DUPLEX_10G.duplex}${captureDir ? `,capture=on,capture-dir=${captureDir}` : ""}`);
		}
		await cli(args);
		const chr = QuickCHR.get(name);
		check(chr, `${name}: the CLI started no machine`);
		return chr;
	}
	return QuickCHR.start({
		name,
		...(version ? { version } : { channel: (channel ?? "stable") as Channel }),
		secureLogin: true,
		disableAdmin: true,
		mem: 256,
		networks: ["user", ...cables],
	});
}

/**
 * Boot order for a two-member TCP link (`listen-connect`, the Windows transport). A link's first
 * machine listens and its second connects. With QEMU 8.0 or newer quickchr makes the connector
 * retry (#356), so neither the order nor which end restarts matters. With QEMU 7.2 a connector
 * must start after its listener, and a listener that restarts strands its connectors, so the
 * lab keeps this order on every QEMU: switch1, the machine the power faults restart, joins
 * every one of its links last. --two-pair restarts no QEMU (its power cycle is an in-place
 * `reset()`), so one machine at a time in any order serves there.
 */
const SEQUENTIAL_ORDER: Role[] = twoPair ? ROLES : ["switch2", "host1", "host2", "switch1"];

/** RouterOS rejection text that /rest/execute returns with HTTP 200 (quickchr #142). */
const REJECTED = /^(failure:|syntax error|bad command name|bad parameter|expected |input does not match|no such item|invalid value|value of \S+ (?:is )?out of range)/m;

async function run(chr: ChrInstance, script: string, timeoutSeconds = 30): Promise<string> {
	const output = cliMode
		? await cli(["exec", chr.name, script, "--timeout", String(timeoutSeconds)])
		: (await chr.exec(script, { timeout: timeoutSeconds * 1000 })).output;
	check(!REJECTED.test(output), `${chr.name}: ${script}\n${output}`);
	return output;
}

type Row = Record<string, string>;
function rows(value: unknown): Row[] {
	if (Array.isArray(value)) return value as Row[];
	return value && typeof value === "object" ? [value as Row] : [];
}

/** A RouterOS `monitor ... once`, read over REST. */
async function monitor(chr: ChrInstance, path: string, args: Row): Promise<Row[]> {
	return rows(await chr.rest(path, { method: "POST", body: JSON.stringify({ ...args, once: "yes" }) }));
}

async function until(what: string, predicate: () => Promise<boolean>, timeoutMs = 180_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		// A wait ends at its next check after Ctrl-C (one predicate call, at most one REST
		// request with its retries, plus 1 s), so teardown waiting on a tracked operation (the
		// reboot's 10 min poll) is not held up for the whole wait. Teardown never waits here.
		checkInterrupted();
		if (await predicate().catch(() => false)) return;
		await Bun.sleep(1000);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

// ── Cable and power faults (link state) ───────────────────────────────────────

/**
 * `link()` (`quickchr set --link`) drops carrier on one machine's own NIC only: the far end of a
 * socket link keeps `link-ok`. A real cable pull is both ends; a silent failure, where one side
 * keeps carrier but receives nothing, is one end. One call per machine, the machines in parallel,
 * so the two ends of a cable change together in CLI mode too.
 */
async function setLinks(lab: Lab, ends: End[], up: boolean): Promise<void> {
	const state: LinkState = up ? "up" : "down";
	const byRole = new Map<Role, Record<string, LinkState>>();
	for (const end of ends) byRole.set(end.role, { ...byRole.get(end.role), [end.ether]: state });
	checkInterrupted();
	await Promise.all([...byRole].map(([role, ports]) => tracked<unknown>(cliMode
		? cli(["set", lab[role].name, ...Object.keys(ports).flatMap(port => ["--link", `${port}=${state}`])])
		: lab[role].link(ports))));
}

async function cable(lab: Lab, name: string, up: boolean, only?: Role): Promise<void> {
	await setLinks(lab, endsOf(name).filter(end => !only || end.role === only), up);
}

/**
 * One direction of one machine's port drops every frame while carrier stays up on both ends
 * (`fault()`, `quickchr set --fault`): a half-failed optic, which `link()` can't make. The
 * direction is named from that machine: `egress` is what it sends. `null` clears it.
 */
async function drop(lab: Lab, role: Role, ether: string, direction: FaultDrop | null): Promise<void> {
	checkInterrupted();
	await tracked<unknown>(cliMode
		? cli(["set", lab[role].name, "--fault", `${ether}=${direction ?? "none"}`])
		: lab[role].fault(ether, direction ? { drop: direction } : null));
}

/** A hung switch: `pause()` (`quickchr pause`) holds the guest, and QEMU and every NIC's carrier stay up. */
async function hang(lab: Lab, role: Role): Promise<void> {
	checkInterrupted();
	await tracked<unknown>(cliMode ? cli(["pause", lab[role].name]) : lab[role].pause());
}

/**
 * Resume a hung machine (`continue()`) without waiting for REST: `continue()` holds the
 * machine lock through its wait, and teardown needs that lock to remove the machine after
 * Ctrl-C. The caller's own readiness checks wait for the guest instead.
 */
async function resume(lab: Lab, role: Role): Promise<void> {
	checkInterrupted();
	await tracked<unknown>(cliMode ? cli(["continue", lab[role].name, "--no-wait"]) : lab[role].continue({ wait: false }));
}

/** A RouterOS uptime ("1w2d03:04:05" or "1d2h3m4s", with or without ms) in seconds. */
function uptimeSeconds(uptime: string | undefined): number {
	check(uptime, "no uptime in /system/resource");
	const units: Record<string, number> = { w: 604_800, d: 86_400, h: 3600, m: 60, s: 1, ms: 0.001 };
	let seconds = 0;
	let rest = uptime;
	const clock = rest.match(/(\d+):(\d+):(\d+)$/);
	if (clock) {
		seconds += Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
		rest = rest.slice(0, clock.index);
	}
	for (const [, n, unit] of rest.matchAll(/(\d+)(ms|w|d|h|m|s)/g)) seconds += Number(n) * (units[unit as string] ?? 0);
	return seconds;
}

async function uptimeOf(chr: ChrInstance): Promise<number> {
	return uptimeSeconds(rows(await chr.rest("/system/resource"))[0]?.uptime);
}

/**
 * A real reboot (`/system/reboot`): RouterOS restarts inside the same QEMU process, so every
 * cable keeps carrier, which a power cut doesn't. `:execute` runs it as a background job a
 * second later, so the request that asks for it returns first. Returns once RouterOS answers
 * again with a lower uptime, as power back returns once the machine has booted. (Waiting to
 * see REST go down instead misses it: `rest()` retries a reset connection, and the outage is
 * only a few seconds under KVM.)
 */
async function reboot(lab: Lab, role: Role): Promise<void> {
	checkInterrupted();
	// Tracked as a whole, like the other lifecycle calls, so an interrupt's teardown waits for
	// the reboot request and its poll instead of removing the machine under them.
	await tracked((async () => {
		const before = await uptimeOf(lab[role]);
		// An interrupt during that read must not still send the reboot.
		checkInterrupted();
		await run(lab[role], ":execute {:delay 1s; /system/reboot}");
		// 10 min: a same-arch TCG boot is budgeted at 8 (quickchr's defaultBootTimeout).
		await until(`${role} to come back from its reboot`, async () => await uptimeOf(lab[role]) < before, 600_000);
	})());
}

/**
 * A reboot as a hardware switch takes it (EdPa, 274744 #67: "a hardware reboot drops the
 * ports, so the hosts see carrier loss and move at once"). The same `/system/reboot`, but once
 * the shutdown is under way, which the lab sees as REST no longer answering, every cable of
 * the switch goes down at both ends, the peer link included. They come back once RouterOS
 * answers again with a lower uptime. A switch chip may bring its ports up earlier or later in
 * the boot than that; the record keeps both times, from the request. If the lab misses the
 * shutdown (RouterOS already back, or still answering 15 s on), the ports never go down and
 * the step fails: it would otherwise measure a CHR reboot under this step's name.
 */
/** When the cut began (cutStartedAt, performance.now(), for the caller to put on the step's
 *  clock), and from the reboot request when it was done (downAfterMs) and when carrier came
 *  back (upAfterMs). */
interface PortsDown { cutStartedAt?: number; downAfterMs?: number; upAfterMs?: number; downOn?: string }
/** `milestones` is filled in as each happens, so a caller has the ones reached if this throws. */
async function rebootPortsDown(lab: Lab, role: Role, milestones: PortsDown): Promise<void> {
	checkInterrupted();
	return tracked((async () => {
		const before = await uptimeOf(lab[role]);
		checkInterrupted();
		const ends = cablesOf(role).flatMap(name => endsOf(name));
		const requested = performance.now();
		await run(lab[role], ":execute {:delay 1s; /system/reboot}");
		// Not before the reboot runs: a slow answer then is not the shutdown.
		await Bun.sleep(Math.max(0, requested + 1000 - performance.now()));
		// The shutdown is two reads in a row that fail, each settled before the next is sent, or
		// one read left unanswered for 1.5 s (a read answers in tens of ms under KVM). Reads
		// start once the reboot has run, so a slow read can only cut the ports a little early in
		// the shutdown, never before it. One read at a time, tracked, so none outlives an
		// interrupt's teardown.
		let pending: Promise<"up" | "rebooted" | "failed"> | undefined;
		let failures = 0;
		let downOn: string | undefined;
		let missed: string | undefined;
		while (!downOn && !missed) {
			checkInterrupted();
			const read = tracked(uptimeOf(lab[role]).then(uptime => uptime < before ? "rebooted" : "up", () => "failed" as const));
			pending = read;
			const seen = await Promise.race([read, Bun.sleep(1500).then(() => "unanswered" as const)]);
			if (seen === "unanswered") downOn = "a read went unanswered for 1.5 s";
			else if (seen === "rebooted") missed = "RouterOS had already rebooted when the lab looked";
			else if (seen === "failed" && ++failures >= 2) downOn = "two reads in a row failed";
			else if (performance.now() - requested > 15_000) missed = "REST still answered 15 s after the request";
			else {
				if (seen === "up") failures = 0;
				await Bun.sleep(200);
			}
		}
		if (missed) {
			await until(`${role} to come back from its reboot`, async () => await uptimeOf(lab[role]) < before, 600_000);
			throw new Error(`the lab missed ${role}'s shutdown (${missed}): its ports never went down`);
		}
		milestones.cutStartedAt = performance.now();
		await setLinks(lab, ends, false);
		milestones.downAfterMs = Math.round(performance.now() - requested);
		milestones.downOn = downOn ?? "";
		// REST timing only triggers the cut; whether it came after the switch stopped forwarding
		// is checked on the data plane, by the caller (the stream through it must have lost
		// replies before the cut). The unanswered read settles (rest() times out at 10 s) before
		// the next one is sent, so the ports can stay down for a while after the switch is back:
		// the record keeps when they came up.
		await Promise.race([pending, Bun.sleep(45_000)]);
		try {
			await until(`${role} to come back from its reboot`, async () => await uptimeOf(lab[role]) < before, 600_000);
		} catch (error) {
			// Carrier back for the teardown, but no upAfterMs: the switch never answered.
			await setLinks(lab, ends, true).catch(() => {});
			throw error;
		}
		await setLinks(lab, ends, true);
		milestones.upAfterMs = Math.round(performance.now() - requested);
	})());
}

// ── Measurement ───────────────────────────────────────────────────────────────

const INTERVAL_MS = 100;
const TARGET = "10.0.10.2";
/**
 * Extra /ping options for the probes. Both layouts aim the stream at the switch a step faults
 * by sending it either from host1's bond or from a macvlan on it with another MAC (addAlts());
 * --two-pair from its start (aimAt()), the single pair for the primary's faults (aimAround()).
 * Until then the single pair pings from the bond.
 */
let PING_FROM = "";
/** The bond as an explicit source: once host1 has macvlans on the same subnet, a ping with no
 *  source could leave through one of them. */
const BOND_FROM = " src-address=10.0.10.1 interface=bond0";
/** How long the hung-primary step holds switch1: past LACP's ~6 s member timeout. */
const HANG_SECONDS = 20;

/**
 * The observation period after the primary comes back (reboot, power back): 15 s longer than
 * mlag-init-delay (RouterOS default 1m, ending early once the peers have synchronized system
 * IDs), so the step sees the moment it ends.
 */
function initDelayWindowSeconds(): number {
	return (mlagInitDelay ?? 60) + 15;
}

/**
 * Parse one RouterOS `/ping` run of `count` probes into one entry per probe. A reply row names
 * the target and has SIZE, TTL and TIME and no STATUS. A probe with no row, a `timeout`, or an
 * ICMP error (whose row names the router that sent it, or carries a status) counts as lost.
 */
function probesOf(output: string, count: number): boolean[] {
	const answered = new Array<boolean>(count).fill(false);
	const seen = new Set<number>();
	for (const line of output.replaceAll("\r", "").split("\n")) {
		const row = line.match(/^\s*(\d+)\s+(\S+)(.*)$/);
		if (!row) continue;
		const seq = Number(row[1]);
		if (seq >= count) continue;
		seen.add(seq);
		const reply = row[2] === TARGET && /^\s+\d+\s+\d+\s+\S*\d(?:ms|us)\s*$/.test(row[3] ?? "");
		answered[seq] = answered[seq] || reply;
	}
	// A run that printed far fewer rows than it sent was cut short, not measured.
	check(seen.size >= count - 2, `ping printed ${seen.size} of ${count} rows:\n${output}`);
	return answered;
}

/** A ping burst from host1 to host2 in one call, one entry per probe (path probe, reachability).
 *  `size` is the IP packet size (RouterOS default 64). */
async function pingChunk(lab: Lab, seconds: number, size?: number, from = PING_FROM): Promise<boolean[]> {
	const count = seconds * 1000 / INTERVAL_MS;
	const output = (await lab.host1.exec(`/ping ${TARGET} count=${count} interval=${INTERVAL_MS}ms${size ? ` size=${size}` : ""}${from}`,
		{ via: "rest", timeout: (seconds + 30) * 1000 })).output;
	return probesOf(output, count);
}

/** One probe: a single ping in its own REST call, timestamped by this process. */
interface Probe { sent: number; returned: number; ok: boolean }

/**
 * One ping from host1 to host2. An answered ping returns in a few ms; a lost one after its
 * 100 ms interval, so each probe's time is known to within its own call. `via: "rest"` sends
 * exactly once: the default transport may retry a refused connection after a 2 s backoff.
 */
/**
 * Connections refused while probing. A refused connection never reached RouterOS (so retrying
 * cannot run the ping twice); the windows-x86 TCG runner refused one now and then. probe()
 * retries it at once, keeping the first attempt's send time, so the retry counts against the
 * 1 s coverage bound like any other delay.
 */
let refusedRetries = 0;

async function probe(lab: Lab, from = PING_FROM): Promise<Probe> {
	const sent = performance.now();
	let output: string | undefined;
	while (output === undefined) {
		try {
			output = (await lab.host1.exec(`:put [/ping ${TARGET} count=1 interval=${INTERVAL_MS}ms${from}]`,
				{ via: "rest", timeout: 10_000 })).output;
		} catch (error) {
			// Only a refused connection (the transport error quickchr keeps as `cause`), never an
			// HTTP reply whose text happens to mention it: that request did reach RouterOS.
			const cause = error instanceof Error ? error.cause as { code?: unknown } | undefined : undefined;
			const refused = cause?.code === "ECONNREFUSED";
			if (!refused || performance.now() - sent > MAX_BLIND_MS) throw error;
			refusedRetries++;
			await Bun.sleep(50);
		}
	}
	const returned = performance.now();
	// The command prints the ping row, then the number of replies on the last line.
	const replies = output.trim().split("\n").at(-1)?.trim();
	check(replies === "0" || replies === "1", `unexpected /ping output: ${output}`);
	return { sent, returned, ok: replies === "1" };
}

interface Outage {
	sent: number;
	lost: number;
	longestGapMs: number;
	/** The longest gap's ends on the probes' clock; `to` is null when it was still open at the end. */
	longest?: { from: number; to: number | null };
	recovered: boolean;
	firstReplyAfterFaultMs?: number;
}

/**
 * The longest time without a reply, from this process's timestamps: between two answered
 * probes with lost ones in between, from the start of the step to the first answer when the
 * step began down, and from the last answer to the end when it ended down. An unbroken stream
 * reports 0.
 */
/**
 * Recovered: the last three probes came back and at least eight of the last ten. A stream that is
 * still down loses nearly all of them; this tolerates two isolated drops (TCG jitter on a loaded
 * CI runner), which still count toward the gap.
 */
function recoveredAt(probes: Probe[]): boolean {
	const tail = probes.slice(-10);
	return tail.length === 10 && tail.slice(-3).every(p => p.ok) && tail.filter(p => p.ok).length >= 8;
}

/**
 * Every stretch without a reply, as outageOf() measures the longest one: [from the last reply
 * before it, to the first reply after it, or null when the stream was still down at the end],
 * in ms from `origin` (the fault's start). The end of the longest is when traffic came back.
 */
/** For each of gapsOf()'s gaps, in order: when its first lost probe came back failed, in ms
 *  from the fault's start. Unlike the gap's start (the last reply before it), this shows the
 *  stream had already lost a probe by then. */
function firstLossesOf(probes: Probe[], origin: number): number[] {
	const losses: number[] = [];
	let open = false;
	for (const p of probes) {
		if (!p.ok) {
			if (!open) losses.push(Math.round(p.returned - origin));
			open = true;
		} else open = false;
	}
	return losses;
}

function gapsOf(probes: Probe[], origin: number): [number, number | null][] {
	const gaps: [number, number | null][] = [];
	let lastReply = probes[0]?.ok ? probes[0].returned : (probes[0]?.sent ?? origin);
	let open = false;
	for (const p of probes) {
		if (!p.ok) { open = true; continue; }
		if (open) gaps.push([Math.round(lastReply - origin), Math.round(p.returned - origin)]);
		lastReply = p.returned;
		open = false;
	}
	if (open) gaps.push([Math.round(lastReply - origin), null]);
	return gaps;
}

/** The longest-gap probe check: the most time two adjacent probes left unobserved, in ms. */
function blindestOf(probes: Probe[]): number {
	let blindest = 0;
	for (const [i, p] of probes.entries()) {
		const previous = probes[i - 1];
		blindest = Math.max(blindest, previous ? p.returned - previous.sent : p.returned - p.sent);
	}
	return blindest;
}

function outageOf(probes: Probe[], faultStarted: number): Outage {
	let longest = 0;
	let gap: { from: number; to: number | null } | undefined;
	let lastReply = probes[0]?.ok ? probes[0].returned : (probes[0]?.sent ?? 0);
	let lostSince = !probes[0]?.ok;
	for (const p of probes) {
		if (!p.ok) { lostSince = true; continue; }
		if (lostSince && p.returned - lastReply > longest) {
			longest = p.returned - lastReply;
			gap = { from: lastReply, to: p.returned };
		}
		lastReply = p.returned;
		lostSince = false;
	}
	const last = probes.at(-1);
	if (lostSince && last && last.returned - lastReply > longest) {
		longest = last.returned - lastReply;
		gap = { from: lastReply, to: null };
	}
	const firstReply = probes.find(p => p.ok && p.sent >= faultStarted);
	return {
		sent: probes.length,
		lost: probes.filter(p => !p.ok).length,
		longestGapMs: longest,
		...(gap ? { longest: gap } : {}),
		recovered: recoveredAt(probes),
		...(firstReply ? { firstReplyAfterFaultMs: firstReply.returned - faultStarted } : {}),
	};
}

interface Step {
	name: string;
	reference: string;
	outage: Outage;
	/** A window with `until`: whether the lab got whole before the deadline. */
	settled?: boolean;
}

interface Window {
	/** Probe for at least this long from the start of the step. */
	minSeconds: number;
	/** Keep probing at least this long after the fault returns: the tail must show recovery. */
	settleSeconds: number;
	/** false: report a stream still down at the end instead of failing the run. */
	mustRecover?: boolean;
	/** false: the step undoes a fault that may still hold the stream down, so its lead-in need not be answered. */
	baseline?: boolean;
	/** What the step does, for the first-reply note of a step without a lead-in (default "the restore"). */
	change?: string;
	/** Keep probing until this holds (polled every second after the fault returns), then for
	 *  `settleSeconds` more. Fails the step as inconclusive after `readyDeadlineSeconds`. */
	until?: () => Promise<boolean>;
	readyDeadlineSeconds?: number;
	/** What `until` last saw, for the message when the deadline passes. */
	explain?: () => string;
	/** false: a lab still not whole at the deadline is reported and the window ends there,
	 *  instead of failing the step as inconclusive. */
	mustSettle?: boolean;
	/** Called with the fault's start on the probes' clock, right before the fault runs. */
	onFault?: (at: number) => void;
	/** Called once the step's own pinger stops, with its last probe's return on the same
	 *  clock: when probing ended, before measure() waits on the second stream or anything else. */
	onProbingEnded?: (at: number) => void;
	/** A second stream from host1, probed alongside the step's own and only recorded: it
	 *  doesn't decide when the window ends, and it can't fail the step. */
	second?: SecondStream | undefined;
	/** The streams' paths were not probed for this step but kept from an earlier one, whose
	 *  fault may have moved them: which one. The record says so, and the analyzer leaves such
	 *  paths out of its through/around comparison. */
	pathsFrom?: string | undefined;
}

/** A second stream (see aimAround()): where it was aimed, and how its last path probe found it. */
interface SecondStream {
	/** The source it pings from, such as "alt3". */
	label: string;
	/** Its /ping options (PING_FROM's form). */
	from: string;
	path: { txSwitch: Role; rxSwitch: Role } | null;
	/** When that path was probed, on the probes' clock: the record keeps its age at the fault. */
	probedAt: number;
}

/** A step that could not be measured: recorded with what it did see, then the run fails. */
class Inconclusive extends Error {}

/**
 * The longest interval two adjacent probes may leave unobserved: from the first one's request to
 * the second one's response. An outage shorter than this could fit between them unseen, so it
 * must stay under the 1 s cable-pull reference, or the step is inconclusive. Normally ~110 ms.
 */
const MAX_BLIND_MS = 1000;

/**
 * Measure one fault with single-ping REST calls every 100 ms, each timestamped here on a
 * monotonic clock.
 *
 * 1. Lead-in: ten probes before the fault. All must be answered, unless the step undoes a fault
 *    that may still hold the stream down. Probing is running when the fault is applied.
 * 2. Probing goes on until the fault has returned AND `settleSeconds` have passed, and with
 *    `until`, until that holds and `settleSeconds` more have passed.
 * 3. Coverage: from one probe's request to the next probe's response may take at most 1 s, or
 *    the step is inconclusive — an outage could have fit between them unseen.
 *
 * The gap reported is the longest time without a reply (see outageOf); 0.0 s means no probe
 * was lost at this cadence. For a step that starts down it runs from the step's start, and the
 * time from when the restore was requested to the first reply is also kept.
 */
async function measure(lab: Lab, name: string, reference: string, fault: () => Promise<void>, window: Window): Promise<Step> {
	const probes: Probe[] = [];
	let faultStarted = Number.POSITIVE_INFINITY;
	let faultReturned: number | undefined;
	let readyAt: number | undefined;
	// With `until`, the readiness loop below decides when the window ends: the pinger stops at
	// the first probe sent at or after `finishedAt`.
	let finishedAt: number | undefined;
	let stop = false;
	let pingerError: unknown;
	let inconclusive: Inconclusive | undefined;
	/** The deadline passed with the lab not whole, on a window that reports it (`mustSettle: false`). */
	let unsettled: string | undefined;
	/** The readiness wait ended with the lab whole (an `until` window only). */
	let settledWhole = false;
	/** Anything else that ended the step early (a fault or a probe that threw): recorded, then rethrown. */
	let failure: unknown;
	const now = () => performance.now();
	const started = now();
	const wallStarted = new Date();
	const settled = (since: number | undefined, at: number) => since !== undefined && at - since >= window.settleSeconds * 1000;
	// Whether the window is over at time `at`. The pinger stops only after a probe SENT at or
	// past that point, so the end of the window is always probed and in the coverage check.
	const doneAt = (at: number) => window.until
		? finishedAt !== undefined && at >= finishedAt
		: faultReturned !== undefined && at - started >= window.minSeconds * 1000 && settled(faultReturned, at);
	/** A window that reports a stream still down (until, mustRecover: false) keeps probing past
	 *  its end while the stream fails recoveredAt(), up to this time (its readiness deadline). */
	let probeUntil: number | undefined;
	/** The step's own pinger has stopped: the second stream stops with it. */
	let pingerDone = false;
	const pinger = (async () => {
		try {
			while (!stop && !interrupt.requested) {
				const p = await tracked(probe(lab));
				probes.push(p);
				if (doneAt(p.sent) && !(probeUntil !== undefined && p.sent <= probeUntil && !recoveredAt(probes))) break;
				const wait = INTERVAL_MS - (p.returned - p.sent);
				if (wait > 0) await Bun.sleep(wait);
			}
		} finally {
			pingerDone = true;
			window.onProbingEnded?.(probes.at(-1)?.returned ?? now());
		}
	})();
	pinger.catch((error: unknown) => { pingerError = error; });
	const secondProbes: Probe[] = [];
	let secondError: unknown;
	const secondFrom = window.second?.from;
	const secondPinger = secondFrom === undefined ? undefined : (async () => {
		while (!stop && !pingerDone && !interrupt.requested) {
			const p = await tracked(probe(lab, secondFrom));
			secondProbes.push(p);
			const wait = INTERVAL_MS - (p.returned - p.sent);
			if (wait > 0) await Bun.sleep(wait);
		}
	})();
	secondPinger?.catch((error: unknown) => { secondError = error; });
	try {
		// Ten lead-in probes, for the baseline check. A step without one (a restore) applies its
		// change at once, so the fault before it lasts as long as documented (the 20 s one-way
		// drop) rather than another ten probes; the pinger is already running and covers it.
		if (window.baseline !== false) {
			while (probes.length < 10) {
				if (pingerError) throw pingerError;
				await Bun.sleep(20);
			}
			check(probes.slice(0, 10).every(p => p.ok), `${name}: host1 could not reach host2 before the fault`);
		}
		faultStarted = now();
		window.onFault?.(faultStarted);
		await fault();
		faultReturned = now();
		if (window.until) {
			// Readiness decides the end of the window, and probing never pauses for it. Polls run
			// while the pinger keeps probing; a poll that sees readiness drop restarts the settle
			// period. Once settled, one more poll must still see readiness (probing still running)
			// before the window may end, and the pinger then stops at its next probe. The deadline,
			// from when the fault returned, applies while readiness does not hold.
			const deadline = faultReturned + (window.readyDeadlineSeconds ?? 240) * 1000;
			if (window.mustRecover === false) probeUntil = deadline;
			/** The last readiness check that answered by the deadline: whether it could read the
			 *  lab, and what it saw. The verdict at the deadline and its description both come
			 *  from it; a check answering later doesn't count. */
			let timely: { unreadable: boolean; seen: string | undefined } | undefined;
			const seen = () => timely?.seen ?? window.explain?.();
			const late = () => new Inconclusive(`${name}: inconclusive — the lab did not settle within ${window.readyDeadlineSeconds ?? 240} s${seen() ? `; last seen: ${seen()}` : ""}`);
			const poll = async () => {
				if (pingerError) throw pingerError;
				let threw = false;
				const ready = await window.until?.().catch(() => { threw = true; return false; }) ?? false;
				if (pingerError) throw pingerError;
				if (now() <= deadline) timely = { unreadable: threw, seen: window.explain?.() };
				return ready;
			};
			// Past the deadline: fail as inconclusive, or end the window and report the state. A
			// state that could not be read at the end is never reported as "not whole".
			const overdue = () => {
				if (readyAt !== undefined || now() <= deadline) return false;
				if (window.mustSettle !== false || timely?.unreadable !== false) throw late();
				unsettled = timely.seen ?? "not whole";
				finishedAt = now();
				return true;
			};
			// A step that reports a stream still down (mustRecover: false) keeps probing a whole
			// lab until the stream is back or the deadline passes, so "still down" means down
			// for as long as a lab that is not whole gets. The pinger applies the same rule to
			// the probe that would close the window (probeUntil).
			const streamDown = () => window.mustRecover === false && !recoveredAt(probes) && now() <= deadline;
			while (finishedAt === undefined) {
				if (overdue()) break;
				const ready = await poll();
				// A poll that started in time but answered after the deadline does not count.
				if (overdue()) break;
				if (!ready) readyAt = undefined;
				else readyAt ??= now();
				const at = now();
				if (readyAt !== undefined && settled(readyAt, at) && settled(faultReturned, at) && at - started >= window.minSeconds * 1000 && !streamDown()) {
					if (await poll()) {
						finishedAt = now();
						settledWhole = true;
					}
					else readyAt = undefined;
				} else {
					await Bun.sleep(1000);
				}
			}
		}
		await pinger;
	} catch (error) {
		if (error instanceof Inconclusive) inconclusive = error;
		else failure = error;
	} finally {
		// Every exit stops and joins the pingers, so no probe outlives the step.
		stop = true;
		await pinger.catch(() => {});
		await secondPinger?.catch(() => {});
	}

	for (const [i, p] of probes.entries()) {
		const previous = probes[i - 1];
		const blind = previous ? p.returned - previous.sent : p.returned - p.sent;
		if (blind > MAX_BLIND_MS) {
			inconclusive ??= new Inconclusive(`${name}: inconclusive — ${Math.round(blind)} ms passed between two probes' request and response`);
			break;
		}
	}
	const outage = outageOf(probes, faultStarted);
	const origin = Number.isFinite(faultStarted) ? faultStarted : started;
	let second: StreamRecord | undefined;
	if (window.second) {
		const o = outageOf(secondProbes, faultStarted);
		const blindest = blindestOf(secondProbes);
		// Its lead-in is checked as the step's own is, but a failed one only marks it: a loss
		// before the fault must not read as the fault's outage.
		const leadIn = secondProbes.filter(p => p.sent < faultStarted);
		const leadInLost = leadIn.filter(p => !p.ok).length;
		const leadInProblem = window.baseline === false ? null
			: leadIn.length < 5 ? `only ${leadIn.length} probes before the fault`
			: leadInLost > 0 ? `lost ${leadInLost} of ${leadIn.length} probes before the fault` : null;
		const coverageProblem = blindest > MAX_BLIND_MS ? `${Math.round(blindest)} ms passed between two probes' request and response` : null;
		second = {
			label: window.second.label,
			path: window.second.path ? { ...window.second.path, ageMs: Math.round(Math.max(0, origin - window.second.probedAt)) } : null,
			sent: o.sent,
			lost: o.lost,
			longestGapMs: Math.round(o.longestGapMs),
			recovered: o.recovered,
			gaps: gapsOf(secondProbes, origin),
			inconclusive: [leadInProblem, coverageProblem].filter(Boolean).join("; ") || null,
			error: secondError === undefined ? null : secondError instanceof Error ? secondError.message : String(secondError),
		};
	}
	const retries = refusedRetries;
	const retried = retries > 0 ? `, ${retries} refused connection(s) retried` : "";
	refusedRetries = 0;
	const after = window.baseline === false && outage.firstReplyAfterFaultMs !== undefined
		? `, first reply ${(outage.firstReplyAfterFaultMs / 1000).toFixed(1)} s after ${window.change ?? "the restore"} was requested` : "";
	const note = failure !== undefined ? " — failed" : inconclusive ? " — inconclusive"
		: unsettled !== undefined ? ` — the lab was not whole after ${window.readyDeadlineSeconds ?? 240} s`
		: outage.recovered ? "" : " — still down at the end";
	console.log(`  ${name.padEnd(40)} longest gap ${(outage.longestGapMs / 1000).toFixed(1)} s (${outage.lost}/${outage.sent} lost${after}${retried})${note}`);
	if (second) {
		const via = second.path ? `out via ${second.path.txSwitch}, back via ${second.path.rxSwitch}` : "path unknown";
		const problem = second.error ? ` — failed: ${second.error}` : second.inconclusive ? " — inconclusive" : second.recovered ? "" : " — still down at the end";
		console.log(`    second stream (${second.label}, ${via}): longest gap ${(second.longestGapMs / 1000).toFixed(1)} s (${second.lost}/${second.sent} lost)${problem}`);
	}
	// Host UTC. A capture's timestamps follow its VM's clock, which stops while that VM is paused,
	// so after the hung-primary step switch1's files run behind: align on frames both ends saw.
	if (captureDir) console.log(`    pcap window (host UTC) ${wallStarted.toISOString()} → ${new Date().toISOString()}`);
	// Kept before the recovery check, so a step that fails it is in the record too, with the
	// failure as its error.
	if (failure === undefined && !inconclusive && window.mustRecover !== false && !outage.recovered) {
		failure = new Error(`${name}: host1 could not reach host2 at the end of the step`);
	}
	const first = probes[0];
	const last = probes.at(-1);
	record.steps.push({
		name,
		reference,
		startedAt: wallStarted.toISOString(),
		windowMs: first && last ? Math.round(last.returned - first.sent) : 0,
		faultMs: Number.isFinite(faultStarted) ? Math.round((faultReturned ?? now()) - faultStarted) : 0,
		sent: outage.sent,
		lost: outage.lost,
		longestGapMs: Math.round(outage.longestGapMs),
		longestGapStartMs: outage.longest ? Math.round(outage.longest.from - origin) : null,
		longestGapEndMs: outage.longest ? (outage.longest.to === null ? null : Math.round(outage.longest.to - origin)) : null,
		gaps: gapsOf(probes, origin),
		gapFirstLossMs: firstLossesOf(probes, origin),
		recovered: outage.recovered,
		mustRecover: window.mustRecover !== false,
		baseline: window.baseline !== false,
		firstReplyAfterFaultMs: outage.firstReplyAfterFaultMs === undefined ? null : Math.round(outage.firstReplyAfterFaultMs),
		readyAfterFaultMs: window.until && readyAt !== undefined ? Math.round(readyAt - faultStarted) : null,
		refusedRetries: retries,
		path: pathAt(Number.isFinite(faultStarted) ? faultStarted : now()),
		inconclusive: inconclusive?.message ?? null,
		settled: window.until ? settledWhole : null,
		error: failure === undefined ? null : failure instanceof Error ? failure.message : String(failure),
		...(second ? { second } : {}),
		...(window.pathsFrom ? { pathsFrom: window.pathsFrom } : {}),
		...(unsettled !== undefined ? { observed: { notWhole: unsettled } } : {}),
	});
	saveRecord();
	if (failure !== undefined) throw failure;
	if (inconclusive) throw inconclusive;
	return { name, reference, outage, ...(window.until ? { settled: settledWhole } : {}) };
}

// ── The run record (--json) ───────────────────────────────────────────────────

/**
 * Which of host1's cables carried the stream at the last path probe before a step: tx is the
 * cable its pings leave on, rx the one the replies come back on. Any fault since that probe may
 * have moved the stream, so the record keeps the probe's age.
 */
interface PathRecord {
	tx?: string | undefined;
	txSwitch?: Role | undefined;
	rx?: string | undefined;
	rxSwitch?: Role | undefined;
	/** --two-pair: the inter-pair cable the pings cross (requests, A to B) and the one the replies
	 *  cross (B to A), from the four switches' ether3 counters. */
	legs?: { requests?: string | undefined; replies?: string | undefined; error?: string | undefined } | undefined;
	/** Why the probe named no cable: a ping lost in its burst, or counters too close to call. */
	error?: string | undefined;
	/** From the end of the probe to the start of the fault. */
	ageMs: number;
}

/** One step, as measure() saw it. Times are ms on this process's monotonic clock. */
interface StepRecord {
	name: string;
	/** narrowin's Small limit for the step, or "—". */
	reference: string;
	/** Host UTC when the step's probing began. */
	startedAt: string;
	/** From the step's first probe sent to its last one answered. */
	windowMs: number;
	/** How long the fault itself took: milliseconds for a cable, the boot for a reboot or power back. */
	faultMs: number;
	sent: number;
	lost: number;
	/** The longest time without a reply (see outageOf); 0 when no probe was lost. */
	longestGapMs: number;
	/** The last reply before the longest gap, in ms from the fault's start; null when nothing was lost. */
	longestGapStartMs: number | null;
	/** When the longest gap ended, in ms from the fault's start: when traffic came back. null
	 *  when nothing was lost, or the longest gap was still open at the end. */
	longestGapEndMs: number | null;
	/** Every stretch without a reply, in ms from the fault's start (gapsOf()). */
	gaps: [number, number | null][];
	/** Per gap, when its first lost probe came back failed (firstLossesOf()). */
	gapFirstLossMs: number[];
	/** The last probes came back (see outageOf). */
	recovered: boolean;
	/** false: a stream still down at the end is reported, not failed. */
	mustRecover: boolean;
	/** false: the step's lead-in probes did not have to be answered (it may start down). */
	baseline: boolean;
	/** From the start of the fault to the first answered probe sent at or after it. */
	firstReplyAfterFaultMs: number | null;
	/** Steps that wait for the lab to be whole (MLAG connected, both bonds whole): from the start
	 *  of the fault to the first check of the run of checks that then held through the settle
	 *  period (the window ends that period later). null for the other steps. */
	readyAfterFaultMs: number | null;
	/** Probes whose REST connection was refused and sent again (see probe()). */
	refusedRetries: number;
	path: PathRecord | null;
	/** Windows that wait for the lab to be whole: whether it was by the deadline. A step that
	 *  reports instead of failing (the reboot) keeps what it last saw in `observed.notWhole`. */
	settled: boolean | null;
	/** Why the step could not be measured (the run then fails): a probe gap over 1 s, or a lab
	 *  that did not settle in time, with what it last looked like. null for a measured step. */
	inconclusive: string | null;
	/** What ended the step early when it was not a measurement problem: a fault call or a probe
	 *  that threw, or an interrupt. The run then fails with it. null for a step that finished. */
	error: string | null;
	/** The primary's faults in the single pair: a second stream aimed around the faulted switch
	 *  while the step's own goes through it (aimAround()). */
	second?: StreamRecord;
	/** Set when the paths (`path`, `second.path`) were kept from an earlier step's probe that
	 *  a fault came after: they say where the streams went before that fault, not this one. */
	pathsFrom?: string;
	/** What the lab reported after the step: MLAG states, bond members, partner IDs, uptimes. */
	observed?: Record<string, unknown>;
}

/** The second stream of a step, measured as the step's own but only recorded. */
interface StreamRecord {
	label: string;
	/** Where its last path probe before the fault found it, and that probe's age at the fault. */
	path: { txSwitch: Role; rxSwitch: Role; ageMs: number } | null;
	sent: number;
	lost: number;
	longestGapMs: number;
	recovered: boolean;
	gaps: [number, number | null][];
	/** Its lead-in lost probes (or had too few), or two probes were more than 1 s apart: its gap
	 *  is not a measurement of the fault. */
	inconclusive: string | null;
	/** A probe that threw and ended the stream early. */
	error: string | null;
}

/** The whole run, written by --json: what was booted with which options, and every step. */
interface RunRecord {
	schema: 1;
	example: "mlag";
	/** "running" until the run ends: a run killed from outside keeps that, with the steps so far. */
	outcome: "running" | "passed" | "failed" | "interrupted";
	error?: string | undefined;
	startedAt: string;
	finishedAt?: string | undefined;
	options: {
		version: string | null;
		channel: string | null;
		cli: boolean;
		lacpStrict: boolean;
		/** Absent in records from before 7.26rc4, when yes was the default. Both false: the build's default. */
		lacpFallback?: boolean;
		noLacpFallback: boolean;
		/** Six CHRs, two MLAG pairs (#345). Absent in records written before it existed. */
		twoPair: boolean;
		/** host1's broadcast and unknown-unicast streams. */
		flood: boolean;
		mlagInitDelaySeconds: number | null;
		socketMode: SocketMode;
		capture: boolean;
	};
	host: { platform: string; arch: string };
	/** The build read back over REST, such as "7.25.2 (stable)". */
	routeros: string | null;
	/** Each machine's accelerator and its first boot's time from QEMU start to REST. */
	machines: Partial<Record<Role, { accel: string | null; bootMs: number | null }>>;
	/** Each switch's bridge settings as RouterOS reports them after configuration: protocol-mode
	 *  and every mlag-* field, so a build whose defaults change (mlag-lacp-fallback) shows it. */
	bridges: Partial<Record<Role, Row>>;
	steps: StepRecord[];
}

const record: RunRecord = {
	schema: 1,
	example: "mlag",
	outcome: "running",
	startedAt: new Date().toISOString(),
	options: {
		version: version ?? null,
		channel: version ? null : (channel ?? "stable"),
		cli: cliMode,
		lacpStrict,
		lacpFallback,
		noLacpFallback,
		twoPair,
		flood,
		mlagInitDelaySeconds: mlagInitDelay ?? null,
		socketMode,
		capture: captureDir !== undefined,
	},
	host: { platform: process.platform, arch: process.arch },
	routeros: null,
	machines: {},
	bridges: {},
	steps: [],
};

/** Rewrite the JSON file, through a temporary file so a reader never sees half of one. */
function saveRecord(): void {
	if (!jsonFile) return;
	mkdirSync(dirname(jsonFile), { recursive: true });
	// Per process: two runs given the same file must not rename each other's half-written one.
	const temporary = `${jsonFile}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
	renameSync(temporary, jsonFile);
}

/** Add what the lab reported after the last step to that step's record. */
function observe(fields: Record<string, unknown>): void {
	const step = record.steps.at(-1);
	if (!step) return;
	step.observed = { ...step.observed, ...fields };
	saveRecord();
}

// ── State checks ──────────────────────────────────────────────────────────────

type Lab = Record<Role, ChrInstance>;

/** Every cable port reports 10 Gbit/s full duplex: without it, LACP gives the port key 0. */
async function checkPorts(lab: Lab): Promise<void> {
	for (const role of ROLES) {
		for (const cableName of cablesOf(role)) {
			const end = endsOf(cableName).find(e => e.role === role);
			check(end, `${role}: no end for ${cableName}`);
			const port = (await monitor(lab[role], "/interface/ethernet/monitor", { numbers: end.ether }))[0];
			check(port?.rate === "10Gbps" && port["full-duplex"] === "true", `${role} ${end.ether}: expected 10Gbps full duplex, got ${JSON.stringify(port)}`);
		}
	}
	console.log("✓ every cable port reports 10Gbps full duplex");
}

/**
 * A host bond member collects and distributes once LACP has agreed with its partner. A port
 * without carrier gets key 0 but can keep its last C and D flags, so it needs a nonzero key too.
 */
function inBond(member: Row): boolean {
	const flags = member.flags ?? "";
	return flags.includes("C") && flags.includes("D") && /^[1-9]\d*$/.test(member.key ?? "");
}

async function bondMembers(host: ChrInstance): Promise<Row[]> {
	return monitor(host, "/interface/bonding/monitor-slaves", { bond: "bond0" });
}

/**
 * Both cables of each host are in its bond, and both of a host's switches present the SAME LACP
 * system ID. That is what MLAG is for: the host sees one partner, so it bonds across two
 * switches. (Each MLAG bond has its own ID, so host1 and host2 see different ones.)
 */
/** Both members of a host bond are in it and see the same LACP partner (the MLAG pair). */
function bondWhole(members: Row[]): boolean {
	return members.length === 2 && members.every(inBond)
		&& !!members[0]?.["partner-sys-id"] && members[0]["partner-sys-id"] === members[1]?.["partner-sys-id"];
}

async function checkBonds(lab: Lab): Promise<string[]> {
	let seen: Row[][] = [];
	await until("both host bonds to aggregate across both switches", async () => {
		seen = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
		return seen.every(bondWhole);
	}).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(seen)}`); });
	const ids = seen.map(members => members[0]?.["partner-sys-id"] ?? "");
	console.log(`✓ each host bonds one cable to each switch and sees one LACP partner (${ids.join(" and ")})`);
	return ids;
}

/** Read the MLAG fields of the bridge monitor: the role and the peer state. */
async function mlagState(chr: ChrInstance): Promise<Row> {
	const bridge = (await monitor(chr, "/interface/bridge/monitor", { numbers: "bridge" }))[0] ?? {};
	return Object.fromEntries(Object.entries(bridge).filter(([key]) => key.startsWith("mlag")));
}

// ── The control plane (#442) ──────────────────────────────────────────────────

/**
 * What one switch's MLAG state did during a step, read once a second (EdPa, 274744 #67:
 * "Sample mlag-state and mlag-active-role about once a second, from the reboot request until
 * the stream recovers"). Times are ms from the fault's start.
 */
interface MlagTrace {
	/** Every reading: [when it was sent, when it was answered or given up (2 s), mlag-state or
	 *  null when the switch didn't answer, mlag-active-role]. */
	samples: [number, number, string | null, string | null][];
	/** Each change, from the samples: [answered, mlag-state or "unreadable", mlag-active-role]. */
	changes: [number, string, string | null][];
	/** The last answered reading by the fault's start, or null when there was none: a restore
	 *  step starts with the pair apart, or the switch off. */
	stateAtFault: string | null;
	/** The first answered reading at or after the fault's start that was not "connected". */
	firstNotConnectedMs: number | null;
	firstNotConnectedState: string | null;
}

/**
 * EdPa's check, from the traces and the step's own stream: did either switch leave
 * "connected" before traffic came back (the end of the stream's longest gap), and were both
 * connected again at the end of the step. Reported, never failed: on a build where nothing
 * ends the session during a CHR reboot, "neither switch left connected" is the finding. Where
 * the readings can't settle it, the answer is null (unknown), with the reason.
 */
interface MlagVerdict {
	/** Both switches read "connected" by the fault's start. false: one answered otherwise (a
	 *  step that undoes a fault, peer link back or power back, starts with them apart), and the
	 *  check doesn't apply. null: one had no answered reading by then, so it is unknown. */
	connectedAtFault: boolean | null;
	/** The end of the longest gap (the one longestGapMs reports), in ms from the fault; null
	 *  when no probe was lost, or the stream was still down at the end. */
	trafficBackMs: number | null;
	noticedMs: number | null;
	noticedBy: Role | null;
	noticedState: string | null;
	/** false means no answered reading left "connected" before traffic came back, and at
	 *  least one switch answered throughout (`readThroughout`); a switch that didn't (the one
	 *  rebooting, paused or off) can't have reported anything. null: the check doesn't apply
	 *  (no gap, still down, or apart at the start), or no switch answered throughout (`unknown`). */
	noticedBeforeTrafficBack: boolean | null;
	/** The switches answered at least every MLAG_COVERAGE_MS from the fault until traffic came back. */
	readThroughout: Role[];
	/** Why noticedBeforeTrafficBack is null, when it is. */
	unknown: string | null;
	/** Each switch's last reading answered "connected"; null when one didn't answer. */
	connectedAtEnd: boolean | null;
	/** A step that undoes a fault (peer link back, power back): the pair starts apart, so only
	 *  the readings and connectedAtEnd apply, and noticedBeforeTrafficBack is null with no
	 *  `unknown`, even when a switch had no reading before the fault. */
	restore: boolean;
}

/** The longest stretch between two answered readings that still counts as read throughout. */
const MLAG_COVERAGE_MS = 2500;
/** A reading answered within this long of being sent is placed at its answer; a slower one only
 *  says the state held at some point between the two, so it doesn't count toward coverage. */
const MLAG_PROMPT_MS = 500;

/**
 * Read each switch's MLAG state about once a second while a step runs, each switch on its own
 * loop, so one that is rebooting or paused doesn't hold up the other. A read gets 2 s (tens of
 * ms under KVM); one that takes longer is recorded as unanswered (again every 2 s while it is
 * out), its eventual answer is dropped, and no other read goes to that switch until it
 * settles, so reads never pile up. Each read is tracked, so an
 * interrupt's teardown waits for it, and no read starts after an interrupt. Pass `onFault` to
 * the step's window, and call `stop()` with the time probing ended: a read sent by then but
 * answered later (or not at all) counts as unanswered at that time, a read sent later is left
 * out, and stop() waits for reads still out to settle.
 */
function watchMlag(lab: Lab, roles: Role[]): { onFault: (at: number) => void; stop: (endedAt: number) => Promise<Partial<Record<Role, MlagTrace>>> } {
	let faultAt: number | undefined;
	let running = true;
	type Sample = { sent: number; at: number; state: string | null; role: string | null };
	const traces = new Map<Role, Sample[]>();
	const pending = new Map<Role, { sent: number; read: Promise<Row | undefined> }>();
	const loops = roles.map(async role => {
		const samples: Sample[] = [];
		traces.set(role, samples);
		while (running && !interrupt.requested) {
			const started = performance.now();
			let out = pending.get(role);
			// A read already recorded as unanswered: its answer, whenever it comes, is not used.
			// It could reflect the state anywhere since it was sent (for a rebooting switch, even
			// from after the reboot), so a fresh read starts as soon as it settles.
			const overdue = out !== undefined;
			if (!out) {
				out = { sent: started, read: tracked(mlagState(lab[role]).catch(() => undefined)) };
				pending.set(role, out);
			}
			const row = await Promise.race([out.read, Bun.sleep(2000).then(() => "late" as const)]);
			if (row !== "late") pending.delete(role);
			if (overdue && row !== "late") continue;
			const answered = row !== "late" && row !== undefined ? row : undefined;
			samples.push({ sent: out.sent, at: performance.now(), state: answered ? answered["mlag-state"] ?? "none" : null, role: answered?.["mlag-active-role"] ?? null });
			const wait = 1000 - (performance.now() - started);
			if (wait > 0 && running) await Bun.sleep(wait);
		}
	});
	return {
		onFault: (at: number) => { faultAt = at; },
		stop: async (endedAt: number) => {
			running = false;
			// Reads out when probing ended, before the loops are joined: one that settles while
			// they are still counts as unanswered at endedAt (an answer after it is dropped below).
			const stillOut = new Map([...pending].map(([role, out]) => [role, out.sent]));
			await Promise.race([Promise.all(loops), Bun.sleep(3000)]);
			for (const [role, out] of pending) stillOut.set(role, out.sent);
			// Reads still out settle (rest() times out at 10 s), so none runs into the next step.
			// Up to 45 s: one rest() can retry a reset connection three times after 10 s each. The
			// timer is cleared, so it can't keep the process alive after the last step.
			if (pending.size > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([Promise.all([...pending.values()].map(out => out.read)), new Promise(resolve => { timer = setTimeout(resolve, 45_000); })]);
				clearTimeout(timer);
			}
			const start = faultAt ?? endedAt;
			const ms = (t: number) => Math.round(t - start);
			const result: Partial<Record<Role, MlagTrace>> = {};
			for (const [role, all] of traces) {
				const samples = all.filter(s => s.sent <= endedAt)
					.map(s => s.at <= endedAt ? s : { sent: s.sent, at: endedAt, state: null, role: null });
				const out = stillOut.get(role);
				if (out !== undefined && out <= endedAt && !samples.some(s => s.sent === out && s.at === endedAt)) samples.push({ sent: out, at: endedAt, state: null, role: null });
				const changes: MlagTrace["changes"] = [];
				for (const sample of samples) {
					const state = sample.state ?? "unreadable";
					const last = changes.at(-1);
					if (!last || last[1] !== state || last[2] !== sample.role) changes.push([ms(sample.at), state, sample.role]);
				}
				const fault = faultAt;
				const notConnected = fault === undefined ? undefined : samples.find(s => s.at >= fault && s.state !== null && s.state !== "connected");
				const atFault = fault === undefined ? undefined : samples.findLast(s => s.at <= fault && s.state !== null);
				result[role] = {
					samples: samples.map(s => [ms(s.sent), ms(s.at), s.state, s.role]),
					changes,
					stateAtFault: atFault?.state ?? null,
					firstNotConnectedMs: notConnected ? ms(notConnected.at) : null,
					firstNotConnectedState: notConnected?.state ?? null,
				};
			}
			return result;
		},
	};
}

/** Whether a switch's prompt answered readings cover `from` to `to` with no stretch over
 *  MLAG_COVERAGE_MS, with at least one of them answered during the gap itself, after both
 *  `from` and `gapFrom` (the last reply before it) and by `to`: an outage with no reading in
 *  it is not read, however short. */
function readThroughout(trace: MlagTrace, from: number, gapFrom: number, to: number): boolean {
	const times = trace.samples.filter(s => s[2] !== null && s[1] - s[0] <= MLAG_PROMPT_MS).map(s => s[1]);
	if (!times.some(t => t > Math.max(from, gapFrom) && t <= to)) return false;
	const first = times.findLast(t => t <= from);
	if (first === undefined || from - first > MLAG_COVERAGE_MS) return false;
	let previous = first;
	for (const t of times.filter(t => t > first)) {
		// Only the stretch up to `to` counts: a late reading after it can't uncover it.
		if (Math.min(t, to) - previous > MLAG_COVERAGE_MS) return false;
		if (t >= to) return true;
		previous = t;
	}
	return to - previous <= MLAG_COVERAGE_MS;
}

function mlagVerdict(step: StepRecord, traces: Partial<Record<Role, MlagTrace>>, restore: boolean): MlagVerdict {
	const all = Object.entries(traces) as [Role, MlagTrace][];
	const trafficBackMs = step.longestGapEndMs;
	const connectedAtFault = all.length === 0 || all.some(([, trace]) => trace.stateAtFault !== null && trace.stateAtFault !== "connected") ? false
		: all.every(([, trace]) => trace.stateAtFault === "connected") ? true : null;
	let noticed: [Role, MlagTrace] | undefined;
	for (const [role, trace] of connectedAtFault && !restore ? all : []) {
		if (trace.firstNotConnectedMs !== null && (!noticed || trace.firstNotConnectedMs < (noticed[1].firstNotConnectedMs ?? 0))) noticed = [role, trace];
	}
	const noticedMs = noticed?.[1].firstNotConnectedMs ?? null;
	let noticedBeforeTrafficBack: boolean | null = null;
	let unknown: string | null = null;
	const gapFrom = step.longestGapStartMs ?? 0;
	const throughout = trafficBackMs === null ? [] : all.filter(([, trace]) => readThroughout(trace, 0, gapFrom, trafficBackMs)).map(([role]) => role);
	if (connectedAtFault === null && !restore) unknown = "a switch had no answered reading before the fault";
	// A reading other than "connected", sent before traffic came back and answered after it: the
	// switch left "connected" somewhere before its answer, on either side of traffic coming back.
	const straddles = trafficBackMs === null ? [] : all.filter(([, trace]) => trace.samples.some(([sent, at, state]) =>
		state !== null && state !== "connected" && sent < trafficBackMs && at >= trafficBackMs)).map(([role]) => role);
	if (connectedAtFault && !restore && trafficBackMs !== null) {
		if (noticedMs !== null && noticedMs < trafficBackMs) noticedBeforeTrafficBack = true;
		else if (straddles.length > 0) unknown = `${straddles.join(", ")} answered a reading other than connected only after traffic came back, to a read sent before it`;
		// "No" needs a switch read throughout, from the fault until traffic came back.
		else if (throughout.length > 0) noticedBeforeTrafficBack = false;
		else unknown = `no switch was read every ${MLAG_COVERAGE_MS / 1000} s or less (each read answered within ${MLAG_PROMPT_MS} ms) from the fault until traffic came back`;
	}
	const lastOf = (trace: MlagTrace) => trace.samples.at(-1)?.[2];
	return {
		connectedAtFault,
		trafficBackMs,
		noticedMs,
		noticedBy: noticed?.[0] ?? null,
		noticedState: noticed?.[1].firstNotConnectedState ?? null,
		noticedBeforeTrafficBack,
		readThroughout: throughout,
		unknown,
		connectedAtEnd: all.some(([, trace]) => !lastOf(trace)) ? null : all.every(([, trace]) => lastOf(trace) === "connected"),
		restore,
	};
}

/** One line per switch, its MLAG state changes; then the verdict. */
function describeMlag(traces: Partial<Record<Role, MlagTrace>>, verdict: MlagVerdict): string[] {
	const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
	const lines = Object.entries(traces).map(([role, trace]) =>
		`MLAG ${role}: ${trace.changes.map(([t, state, activeRole], i) => `${state}${activeRole ? ` (${activeRole})` : ""}${i === 0 ? "" : ` at ${s(t)}`}`).join(" → ")}`);
	const end = verdict.connectedAtEnd === null ? "a switch didn't answer at the end"
		: verdict.connectedAtEnd ? "both connected at the end" : "NOT both connected at the end";
	const back = verdict.trafficBackMs === null ? "" : `traffic came back at ${s(verdict.trafficBackMs)}`;
	if (verdict.restore || verdict.connectedAtFault !== true) {
		const start = verdict.restore ? "a restore step, which starts with the pair apart"
			: verdict.connectedAtFault === null ? "unknown whether both were connected when the step began (a switch had no answered reading)" : "not both connected when the step began";
		lines.push(`${start}${back ? `; ${back}` : ""}; ${end}`);
		return lines;
	}
	const noticed = verdict.noticedMs === null ? "neither switch left connected"
		: `${verdict.noticedBy} ${verdict.noticedState} at ${s(verdict.noticedMs)}`;
	const answered = Object.keys(traces).length > verdict.readThroughout.length ? ` (read throughout: ${verdict.readThroughout.join(", ")})` : "";
	const order = verdict.noticedBeforeTrafficBack === true ? `, before ${back}`
		: verdict.noticedBeforeTrafficBack === false ? `${verdict.noticedMs === null ? " before" : ", after"} ${back}${answered}`
		: verdict.unknown ? `; unknown whether before ${back}: ${verdict.unknown}` : "";
	lines.push(`${noticed}${order}; ${end}`);
	return lines;
}

/** Log lines already seen, per switch: `.id`, time and message (ids restart after a reboot). */
const logSeen = new Map<Role, Set<string>>();

/**
 * Each switch's log lines since the last read, without the lab's own REST logins (`account`).
 * withMlagWatch() reads once right before a step and keeps what the read after it finds.
 */
interface LogLine { time: string; topics: string; message: string }
const LOG_UNREADABLE = "unreadable";
async function newLogLines(lab: Lab, roles: Role[]): Promise<Partial<Record<Role, LogLine[]>>> {
	const result: Partial<Record<Role, LogLine[]>> = {};
	await Promise.all(roles.map(async role => {
		const seen = logSeen.get(role) ?? new Set<string>();
		logSeen.set(role, seen);
		try {
			const fresh: LogLine[] = [];
			for (const line of rows(await lab[role].rest("/log"))) {
				const key = `${line[".id"]}|${line.time}|${line.message}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const topics = line.topics ?? "";
				if (!topics.split(",").includes("account")) fresh.push({ time: line.time ?? "", topics, message: line.message ?? "" });
			}
			result[role] = fresh;
		} catch (error) {
			result[role] = [{ time: "", topics: LOG_UNREADABLE, message: error instanceof Error ? error.message : String(error) }];
		}
	}));
	return result;
}

/**
 * Run one step with the switches' MLAG state read every second, and keep the traces, the
 * verdict and the log lines the switches wrote during the step in its record. The log is read
 * right before the step, so lines from the recovery or path probes before it aren't counted.
 */
async function withMlagWatch(lab: Lab, roles: Role[], name: string,
	run: (onFault: (at: number) => void, ended: (at?: number) => void) => Promise<Step>, restore = false): Promise<Step> {
	const baseline = await newLogLines(lab, roles);
	// A switch whose log couldn't be read before the step has no baseline: what the read after
	// it finds may be from before the step, so it's not kept (that read still seeds the next).
	const noBaseline = roles.filter(role => baseline[role]?.[0]?.topics === LOG_UNREADABLE);
	const watch = watchMlag(lab, roles);
	// When probing ended: `run` passes `ended` to measure() as onProbingEnded, which calls it with
	// the step's own last probe's return as its pinger stops, before measure() waits on the
	// second stream; readings answered after that are not counted. If nothing called it (a
	// step that threw first), the cutoff is when `run` settled.
	let endedAt: number | undefined;
	try {
		return await run(watch.onFault, at => { endedAt ??= at ?? performance.now(); });
	} finally {
		const traces = await watch.stop(endedAt ?? performance.now());
		const log = await newLogLines(lab, roles);
		for (const role of noBaseline) {
			log[role] = [{ time: "", topics: LOG_UNREADABLE, message: "the log read before the step failed, so its lines can't be told from earlier ones" }];
		}
		const step = record.steps.at(-1);
		if (step?.name === name) {
			const verdict = mlagVerdict(step, traces, restore);
			observe({ mlag: traces, mlagVerdict: verdict, log });
			for (const line of describeMlag(traces, verdict)) console.log(`    ${line}`);
			for (const [role, lines] of Object.entries(log)) {
				const bridge = (lines ?? []).filter(line => line.topics.split(",").includes("bridge"));
				for (const line of bridge.slice(0, 8)) console.log(`    ${role} log: ${line.time} ${line.topics}: ${line.message}`);
				if (bridge.length > 8) console.log(`    ${role} log: …${bridge.length - 8} more bridge lines in the record`);
			}
		}
	}
}

/** True when every ping of a short burst from host1 reached host2. */
async function reachable(lab: Lab): Promise<boolean> {
	return (await pingChunk(lab, 1)).every(Boolean);
}

// ── The lab ───────────────────────────────────────────────────────────────────

/**
 * Remove the lab by machine name, then the links the lab created itself. By name, because a
 * `start()` that threw (or an interrupt) can leave a machine this process holds no handle for.
 * Links come after the machines: quickchr refuses to remove a link a machine is still on. Links
 * that quickchr created on the fly go with their last machine; the ones `--socket-mode` created
 * are the lab's own, and only those that were actually created are listed.
 */
async function removeLab(prefix: string, createdLinks: string[]): Promise<void> {
	const fail = (what: string, error: unknown, fix: string) => {
		console.error(`✗ teardown failed for ${what}: ${error instanceof Error ? error.message : String(error)} — clear it with: ${fix}`);
		process.exitCode = 1;
	};
	for (const role of ROLES) {
		const name = `${prefix}-${role}`;
		try {
			await QuickCHR.get(name)?.remove();
		} catch (error) {
			fail(name, error, `quickchr remove ${name}`);
		}
	}
	for (const link of createdLinks) {
		const removal = await removeLink(link).catch((error: unknown) => error instanceof Error ? error.message : String(error));
		if (removal) fail(link, new Error(removal), `quickchr networks sockets remove ${link}`);
	}
}

/** Remove one named link; returns an error text, or undefined when it is gone (or never was). */
async function removeLink(link: string): Promise<string | undefined> {
	if (!cliMode) {
		removeNamedSocket(link); // false: already gone; throws while a machine is still on it
		return undefined;
	}
	const invocation = process.env.QUICKCHR?.trim().split(/\s+/) ?? ["bun", "run", join(import.meta.dir, "../../src/cli/index.ts")];
	const child = Bun.spawn([...invocation, "networks", "sockets", "remove", link], { stdout: "pipe", stderr: "pipe" });
	const output = await new Response(child.stdout).text() + await new Response(child.stderr).text();
	const code = await child.exited;
	if (code === 0 || output.includes(`Named socket "${link}" not found`)) return undefined;
	return output.trim() || `quickchr networks sockets remove exited ${code}`;
}

async function partnerIdsNow(lab: Lab): Promise<string[]> {
	const members = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
	return members.map(m => [...new Set(m.filter(inBond).map(r => r["partner-sys-id"]))].join("/") || "none");
}

function compareIds(label: string, before: string[], after: string[]): void {
	for (const [i, host] of ["host1", "host2"].entries()) {
		const changed = before[i] === after[i] ? "" : " (changed)";
		console.log(`  ${host} LACP partner ID ${label}: ${before[i]} → ${after[i]}${changed}`);
	}
}

/**
 * Which of host1's cables carry the stream. The LACP hash on each side picks a member per MAC
 * pair, so the path changes from run to run. Counting packets on host1's two ports across a
 * ping burst shows the cable its requests leave on and the cable the replies come back on. The
 * burst must arrive whole and one port must carry clearly more, or the answer is a guess.
 */
async function streamCables(lab: Lab): Promise<{ tx: string; rx: string }> {
	try {
		const path = await probeStreamCables(lab);
		lastPath = { at: performance.now(), tx: path.tx, txSwitch: switchOf(path.tx), rx: path.rx, rxSwitch: switchOf(path.rx) };
		return path;
	} catch (error) {
		lastPath = { at: performance.now(), error: error instanceof Error ? error.message : String(error) };
		throw error;
	}
}

/** The last path probe, kept for the step records. */
let lastPath: (Omit<PathRecord, "ageMs"> & { at: number }) | undefined;

function pathAt(faultStarted: number): PathRecord | null {
	if (!lastPath) return null;
	const { at, ...path } = lastPath;
	return { ...path, ageMs: Math.round(Math.max(0, faultStarted - at)) };
}

/**
 * The path probe's burst: 1400-byte pings, counted in bytes. Every port also carries small
 * background frames (LACP every second, discovery, and with --flood 20 small pings a second),
 * which a byte count of large pings outweighs: the burst is about 56 kB, --flood's streams
 * about 8 kB over the probe.
 */
const PATH_PING_SIZE = 1400;

/** Byte counters of interface `ether` on each machine, read before and after a path-probe burst:
 *  each machine's tx and rx byte deltas, and the burst's own size in bytes. */
async function burstDeltas(lab: Lab, roles: Role[], ether: string): Promise<{ tx: number[]; rx: number[]; bytes: number }> {
	const read = async () => Promise.all(roles.map(async role => rows(await lab[role].rest("/interface")).find(r => r.name === ether)));
	const before = await read();
	const burst = await pingChunk(lab, 4, PATH_PING_SIZE);
	check(burst.every(Boolean), "host1 lost pings during the path probe");
	// RouterOS refreshes interface counters about once a second, so let them catch up.
	await Bun.sleep(2000);
	const after = await read();
	const delta = (key: string) => roles.map((_, i) => Number(after[i]?.[key]) - Number(before[i]?.[key]));
	return { tx: delta("tx-byte"), rx: delta("rx-byte"), bytes: burst.length * PATH_PING_SIZE };
}

/** Which of two counters carried a burst: it must lead the other by half the burst, not merely count more. */
function busier(a: number | undefined, b: number | undefined, bytes: number, names: [string, string], what: string): string {
	check(Number.isFinite(a) && Number.isFinite(b) && Math.abs((a as number) - (b as number)) >= bytes * 0.5,
		`${what} byte counters do not single out one cable: ${a}, ${b}`);
	return (a as number) > (b as number) ? names[0] : names[1];
}

async function probeStreamCables(lab: Lab, from = PING_FROM): Promise<{ tx: string; rx: string }> {
	// host1's two ports, one machine read twice: the same /interface call reports both.
	const counters = async () => Object.fromEntries(rows(await lab.host1.rest("/interface")).map(r => [r.name, r]));
	const before = await counters();
	const burst = await pingChunk(lab, 4, PATH_PING_SIZE, from);
	check(burst.every(Boolean), "host1 lost pings during the path probe");
	await Bun.sleep(2000);
	const after = await counters();
	const delta = (ether: string, key: string) => Number(after[ether]?.[key]) - Number(before[ether]?.[key]);
	const cables = cablesOf("host1") as [string, string];
	const bytes = burst.length * PATH_PING_SIZE;
	return {
		tx: busier(delta("ether2", "tx-byte"), delta("ether3", "tx-byte"), bytes, cables, "host1 tx"),
		rx: busier(delta("ether2", "rx-byte"), delta("ether3", "rx-byte"), bytes, cables, "host1 rx"),
	};
}

/** The switch at the far end of one of host1's cables. */
function switchOf(cableName: string): Role {
	const end = endsOf(cableName).find(e => e.role !== "host1");
	check(end, `no switch end for ${cableName}`);
	return end.role;
}

/** Each host's port on the cable to `role`. */
function hostPortTo(role: Role, host: Role): string {
	const name = cablesOf(host).find(c => endsOf(c).some(e => e.role === role));
	const end = name ? endsOf(name).find(e => e.role === host) : undefined;
	check(end, `${host} has no cable to ${role}`);
	return end.ether;
}

/** In-flight lifecycle work (boots, the restart, the reboot) that an interrupt must wait for. */
const inFlight = new Set<Promise<unknown>>();
/** Set by Ctrl-C/TERM: no new boot or restart starts after it, so none can outlive teardown. */
const interrupt = { requested: false };
function checkInterrupted(): void {
	if (interrupt.requested) throw new Error("Interrupted");
}
function tracked<T>(work: Promise<T>): Promise<T> {
	inFlight.add(work);
	work.then(() => inFlight.delete(work), () => inFlight.delete(work));
	return work;
}

async function bootLab(prefix: string): Promise<Lab> {
	const lab: Partial<Lab> = {};
	if (socketMode === "listen-connect") {
		for (const role of SEQUENTIAL_ORDER) {
			checkInterrupted();
			lab[role] = await tracked(boot(prefix, role));
		}
	} else {
		checkInterrupted();
		const booted = await Promise.allSettled(ROLES.map(role => tracked(boot(prefix, role))));
		const failed = booted.flatMap((result, i) => result.status === "rejected" ? [`${ROLES[i]}: ${result.reason}`] : []);
		check(failed.length === 0, `boot failed — ${failed.join("; ")}`);
		for (const [i, role] of ROLES.entries()) lab[role] = (booted[i] as PromiseFulfilledResult<ChrInstance>).value;
	}
	return lab as Lab;
}

async function exercise(prefix: string, createdLinks: string[]): Promise<void> {
	const flags = [version ?? `${channel ?? "stable"} channel`, `${socketMode} links`, cliMode ? "CLI" : "",
		lacpStrict ? "lacp-strict=yes" : "", FALLBACK.trim(), flood ? "flood streams" : ""].filter(Boolean);
	if (requestedSocketMode) {
		// quickchr creates a named link on first use in the platform's mode; an explicit mode
		// means creating the links first. Links created this way belong to the lab, not to
		// their machines, so teardown removes them — and only them: a link is never listed
		// under a name someone else's link already held.
		for (const cableName of new Set(Object.values(CABLES).flat())) {
			checkInterrupted();
			const link = `${prefix}-${cableName}`;
			if (cliMode) {
				// Listed before the create runs: on Windows a console Ctrl-C reaches the CLI child
				// too, and can end it after it has written the link but before it reports
				// success. The name is checked free first (and carries this run's random
				// prefix), so whatever teardown finds under it is this lab's, and "not found"
				// there means the create never got that far. A create that fails with no
				// interrupt failed on its own — a duplicate included — so it is unlisted.
				check(!getNamedSocket(link), `named link ${link} already exists`);
				createdLinks.push(link);
				await tracked(cli(["networks", "sockets", "create", link, "--mode", requestedSocketMode])).catch((error: unknown) => {
					if (!interrupt.requested) createdLinks.splice(createdLinks.indexOf(link), 1);
					throw error;
				});
			} else {
				createNamedSocket(link, { mode: requestedSocketMode });
				createdLinks.push(link);
			}
		}
	}
	console.log(`Booting ${ROLES.join(", ")} (${flags.join(", ")})`);
	const lab = await bootLab(prefix);
	const routeros = rows(await lab[ROLES[0] as Role].rest("/system/resource"))[0]?.version;
	if (version) check(routeros?.split(" ")[0] === version, `expected RouterOS ${version}, booted ${routeros}`);
	console.log(`✓ booted RouterOS ${routeros}`);
	record.routeros = routeros ?? null;
	for (const role of ROLES) record.machines[role] = { accel: lab[role].state.lastAccel ?? null, bootMs: lab[role].state.lastBootMs ?? null };
	saveRecord();

	for (const role of ROLES) for (const line of CONFIG[role] ?? []) await run(lab[role], line);
	console.log(twoPair
		? "✓ configured: two MLAG pairs with STP off joined by one bond, an LACP bond on each host"
		: "✓ configured: MLAG pair with STP off, an LACP bond on each host");

	await checkPorts(lab);
	const bridgeSettings: string[] = [];
	for (const role of ROLES.filter(r => r.startsWith("switch"))) {
		const bridge = rows(await lab[role].rest("/interface/bridge"))[0] ?? {};
		record.bridges[role] = Object.fromEntries(Object.entries(bridge).filter(([key]) => key.startsWith("mlag") || key === "protocol-mode"));
		bridgeSettings.push(`${role} mlag-lacp-fallback=${bridge["mlag-lacp-fallback"] ?? "(none)"}`);
	}
	saveRecord();
	console.log(`✓ bridge settings read back: ${bridgeSettings.join(", ")}`);
	if (flood) await startFlood(lab);
	if (twoPair) {
		await exerciseTwoPair(lab);
		finishRun(prefix);
		return;
	}
	const connected = async () => {
		let states: Row[] = [];
		await until("MLAG to connect on both switches", async () => {
			states = await Promise.all([mlagState(lab.switch1), mlagState(lab.switch2)]);
			return states.every(s => s["mlag-state"] === "connected");
		}).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(states)}`); });
		return states;
	};
	const [s1] = await connected();
	check(s1?.["mlag-active-role"] === "primary", `switch1 (mlag-priority=64) is not the MLAG primary: ${JSON.stringify(s1)}`);
	await checkBonds(lab);
	await until("host1 to reach host2 across the MLAG pair", () => reachable(lab));
	console.log("✓ MLAG connected, switch1 primary; host1 reaches host2");

	// switch1 is the primary (mlag-priority), so the steps name it.
	const primary: Role = "switch1";

	// Which cables the stream uses, for the record and the log. Informational: streamCables()
	// fails on a single lost ping, and a busy TCG runner must not fail the run for that.
	const describePath = async () => {
		try {
			const p = await streamCables(lab);
			return `pings leave toward ${switchOf(p.tx)}, replies come from ${switchOf(p.rx)}`;
		} catch (error) {
			if (interrupt.requested) throw error;
			return `path not determined (${error instanceof Error ? error.message : String(error)})`;
		}
	};

	console.log("\nFaults, with host1 pinging host2 every 100 ms:");
	const steps: Step[] = [];
	const quick: Window = { minSeconds: 8, settleSeconds: 5 };
	for (const [name, label] of [["h1-s1", "primary"], ["h1-s2", "secondary"]] as const) {
		console.log(`  (${await describePath()})`);
		steps.push(await measure(lab, `cable host1–${label} down`, "≤ 1 s", () => cable(lab, name, false), quick));
		steps.push(await measure(lab, `cable host1–${label} back`, "≤ 4 s", () => cable(lab, name, true), quick));
		await checkBonds(lab);
	}

	// A silent fault only matters on the cable the stream uses, so find it right before each one:
	// the previous faults can move the stream to the other cable.
	let path = await streamCables(lab);
	const txSwitch = switchOf(path.tx);
	console.log(`  (host1's pings leave toward ${txSwitch})`);
	// Silent at the switch: host1 keeps carrier but the switch hears nothing, so only host1's LACP
	// timeout (three missed 1 s messages) can take the member out of its bond.
	steps.push(await measure(lab, `silent member, at ${txSwitch}'s end`, "≤ 4 s", () => cable(lab, path.tx, false, txSwitch), quick));
	steps.push(await measure(lab, `silent member at ${txSwitch}, back`, "≤ 4 s", () => cable(lab, path.tx, true, txSwitch), quick));
	await checkBonds(lab);

	path = await streamCables(lab);
	const rxSwitch = switchOf(path.rx);
	console.log(`  (host2's replies reach host1 from ${rxSwitch})`);
	// Silent at the host: now the SWITCH keeps carrier and must rely on its own LACP timeout to
	// stop sending the replies down that cable. The forum thread has CHR reports (7.22.3,
	// 7.24rc3) of an MLAG pair that kept sending to such a member until its port went down, so a
	// stream that stays down is reported, not failed.
	steps.push(await measure(lab, `silent member, at host1's end (${rxSwitch})`, "≤ 4 s",
		() => cable(lab, path.rx, false, "host1"), { minSeconds: 12, settleSeconds: 5, mustRecover: false }));
	// What that switch thinks of the member while host1's end is still silent.
	const member = (await monitor(lab[rxSwitch], "/interface/bonding/monitor-slaves", { bond: "host1" }))[0] ?? {};
	console.log(`    ${rxSwitch}'s host1 bond member: flags ${member.flags ?? "?"}, key ${member.key ?? "?"}, partner ${member["partner-sys-id"] ?? "none"}`);
	observe({ [`${rxSwitch}Member`]: { flags: member.flags ?? null, key: member.key ?? null, partner: member["partner-sys-id"] ?? null } });
	steps.push(await measure(lab, `silent member at host1 (${rxSwitch}), back`, "≤ 4 s",
		() => cable(lab, path.rx, true, "host1"), { ...quick, baseline: false }));
	const partnerIds = await checkBonds(lab);
	observe({ partnerIds });

	// MLAG connected on both switches and both host bonds whole: the lab is back to normal.
	// labSeen keeps what the last check read, for a step that times out waiting on it.
	let labSeen = "nothing read yet";
	const labWhole = async () => {
		labSeen = "MLAG state unreadable";
		const states = await Promise.all([mlagState(lab.switch1), mlagState(lab.switch2)]);
		labSeen = `MLAG ${states.map((s, i) => `switch${i + 1} ${JSON.stringify(s)}`).join(", ")}`;
		if (!states.every(s => s["mlag-state"] === "connected")) return false;
		const members = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
		const bond = (rows: Row[]) => rows.map(m => `${m.port} ${m.flags ?? "?"} key ${m.key ?? "?"} partner ${m["partner-sys-id"] ?? "none"}`).join("; ");
		labSeen += `; host1 bond ${bond(members[0] ?? [])}; host2 bond ${bond(members[1] ?? [])}`;
		return members.every(bondWhole);
	};
	const untilWhole = { until: labWhole, explain: () => labSeen };

	// One-way loss: one direction of the stream's cable drops every frame and both ends keep
	// carrier (narrowin's cable-packet-loss at 100 %). Only LACP can notice. #339 measured
	// RouterOS 7.25.2 taking a member out about 6 s after its last LACPDU, and the far end
	// following once the LACPDUs it still hears report it out of sync, so each drop is held
	// for 20 s from when quickchr confirmed it. A stream that is still down is reported, not
	// failed, as for the silent member.
	const oneWay: Window = { minSeconds: 0, settleSeconds: 20, mustRecover: false };
	// Clearing it: in the 7.25.2 runs no LACPDU crossed the member for about 30 s once both
	// ends had defaulted it, and it rejoined only about 19 s after the drop was cleared
	// (802.1AX sends at the slow 30 s rate to a defaulted partner; that this is the cause is
	// inferred from the timing). Probing goes on until both bonds are whole and MLAG is
	// connected, then 10 s more, with a 90 s deadline.
	const oneWayCleared: Window = { minSeconds: 0, settleSeconds: 10, readyDeadlineSeconds: 90, ...untilWhole, baseline: false };
	path = await streamCables(lab);
	const owTx = switchOf(path.tx);
	const hostEnd = endsOf(path.tx).find(end => end.role === "host1");
	check(hostEnd, `host1 has no end on ${path.tx}`);
	console.log(`  (host1's pings leave toward ${owTx})`);
	steps.push(await measure(lab, `one-way loss, host1 → ${owTx}`, "—", () => drop(lab, "host1", hostEnd.ether, "egress"), oneWay));
	steps.push(await measure(lab, `one-way loss, host1 → ${owTx}, cleared`, "—", () => drop(lab, "host1", hostEnd.ether, null), oneWayCleared));
	await checkBonds(lab);
	path = await streamCables(lab);
	const owRx = switchOf(path.rx);
	const switchEnd = endsOf(path.rx).find(end => end.role === owRx);
	check(switchEnd, `${owRx} has no end on ${path.rx}`);
	console.log(`  (host2's replies reach host1 from ${owRx})`);
	steps.push(await measure(lab, `one-way loss, ${owRx} → host1`, "—", () => drop(lab, owRx, switchEnd.ether, "egress"), oneWay));
	steps.push(await measure(lab, `one-way loss, ${owRx} → host1, cleared`, "—", () => drop(lab, owRx, switchEnd.ether, null), oneWayCleared));
	await checkBonds(lab);

	// From here on every step faults a switch or the peer link: the switches' MLAG state is read
	// every second through each, and their log lines are kept (#442).
	const switches: Role[] = ["switch1", "switch2"];
	const mlagWatched = (name: string, reference: string, fault: () => Promise<void>, window: Window, restore = false) =>
		withMlagWatch(lab, switches, name, (onFault, ended) => measure(lab, name, reference, fault,
			{ ...window, onFault: at => { window.onFault?.(at); onFault(at); }, onProbingEnded: ended }), restore);

	// Peer-link loss: the peer link is pulled at both ends while every host cable stays up. Each
	// switch loses its MLAG peer; what the pair does next (both acting alone, or one standing down)
	// is RouterOS behavior, so the step reports rather than fails.
	console.log(`  (${await describePath()})`);
	steps.push(await mlagWatched("peer link down", "—", () => cable(lab, "peer", false), { minSeconds: 15, settleSeconds: 5, mustRecover: false }));
	const split = await Promise.all([mlagState(lab.switch1), mlagState(lab.switch2)]);
	const described = (s: Row | undefined) => [s?.["mlag-state"] ?? "no state", s?.["mlag-active-role"]].filter(Boolean).join(", ");
	console.log(`    MLAG with the peer link down: switch1 "${described(split[0])}", switch2 "${described(split[1])}"`);
	observe({ switch1Mlag: split[0] ?? null, switch2Mlag: split[1] ?? null });
	steps.push(await mlagWatched("peer link back", "—", () => cable(lab, "peer", true),
		{ minSeconds: 0, settleSeconds: 30, readyDeadlineSeconds: 240, ...untilWhole, baseline: false }, true));
	await connected();
	await checkBonds(lab);

	// The primary's faults run two streams (#443). With one, whether a fault crossed the primary
	// was down to host1's and host2's LACP hashes, fixed per run, so some cells of the sweep had
	// one run or none (EdPa, 274744 #67). host1 gets macvlan sources (addAlts()), and before each
	// fault aim() picks one whose pings and replies both go through switch1, for the step's own
	// stream, and one whose pings and replies both go through switch2, for a second stream that
	// is only recorded. When no source does, the record's paths say where each went.
	await addAlts(lab);
	PING_FROM = BOND_FROM;
	const sources: Source[] = [{ label: "host1's bond", from: BOND_FROM }, ...ALTS.map(alt => ({ label: alt.name, from: alt.ping }))];
	let aimed: { through?: Aimed | undefined; around?: Aimed | undefined } = {};
	let second: SecondStream | undefined;
	const aim = async (): Promise<string> => {
		const found = await aimAround(lab, sources, primary, "switch2", aimed);
		aimed = found;
		const { around } = found;
		// With no source through switch1, the step's stream takes another source than the
		// second's, so the two never ping from the same one; its path is as probed (or unknown).
		const main = found.through ?? found.probed.find(p => p.label !== around?.label);
		PING_FROM = main?.from ?? sources.find(src => src.label !== around?.label)?.from ?? BOND_FROM;
		lastPath = main
			? { at: main.at, tx: main.tx, txSwitch: main.txSwitch, rx: main.rx, rxSwitch: main.rxSwitch }
			: { at: performance.now(), error: "the step's stream was not path-probed" };
		second = around ? { label: around.label, from: around.from, path: { txSwitch: around.txSwitch, rxSwitch: around.rxSwitch }, probedAt: around.at } : undefined;
		return describeAim(found, primary);
	};

	// A hung primary: the guest stops (monitor `stop`, as narrowin freezes a node) while QEMU and
	// every cable keep carrier, so only LACP and MLAG's own timeouts can notice. Held for 20 s, then
	// resumed; probing goes on until MLAG is connected and both bonds are whole, then 15 s more.
	// The guest clock stops too, so RouterOS's watchdog doesn't reboot it. On macOS/HVF the first
	// pause after a boot is different (a long one crashed the guest kernel, #377), and a 1 s pause
	// first avoids it; it costs nothing elsewhere.
	// The guest clock stops while paused, so uptime only grows across both pauses; a lower
	// uptime afterwards means RouterOS rebooted (the HVF failure ends that way, and
	// continue() still succeeds), and the step would be measuring a reboot.
	// Uptime keeps growing through the recovery and observation after the pause, so a reboot
	// early in it could still end above the starting uptime. Compare against the time the guest
	// ran instead: the wall time since the first read, less every pause (measured from before
	// pause() to after continue(), so the guest's running time is underestimated, never over).
	const uptimeBeforeHang = await uptimeOf(lab[primary]);
	const hangClockStarted = performance.now();
	let pausedMs = 0;
	const timedHang = async (holdMs: number) => {
		const t = performance.now();
		await hang(lab, primary);
		await Bun.sleep(holdMs);
		await resume(lab, primary);
		pausedMs += performance.now() - t;
	};
	await timedHang(1000);
	await until("the lab to settle after a 1 s pause of switch1", labWhole, 120_000);
	console.log(`  (${await aim()})`);
	steps.push(await mlagWatched(`hung primary (${HANG_SECONDS} s)`, "—", () => timedHang(HANG_SECONDS * 1000),
		{ minSeconds: 0, settleSeconds: 15, readyDeadlineSeconds: 180, ...untilWhole, second }));
	// The clock is read before the request: RouterOS samples its uptime after this point, so
	// a slow reply cannot add its transit time to the time the guest is credited with running.
	const ranSeconds = (performance.now() - hangClockStarted - pausedMs) / 1000;
	const uptimeAfterHang = await uptimeOf(lab[primary]);
	// 5 s for uptime's whole seconds and pause/continue latency. A reboot leaves uptime at most
	// `ranSeconds`, far below this: the lab has been up for minutes by now.
	const expectedUptime = uptimeBeforeHang + ranSeconds - 5;
	observe({ switch1UptimeBefore: uptimeBeforeHang, switch1UptimeAfter: uptimeAfterHang, switch1RanSeconds: Math.round(ranSeconds) });
	if (uptimeAfterHang < expectedUptime) observe({ failedAfter: "switch1 rebooted during the hang" });
	check(uptimeAfterHang >= expectedUptime,
		`switch1 rebooted during the hang (uptime ${uptimeBeforeHang} s before, ${uptimeAfterHang} s after; without a reboot at least ${expectedUptime.toFixed(0)} s): the step measured a reboot`);
	await connected();
	await checkBonds(lab);

	// A real reboot of the primary keeps carrier on every cable, unlike the power cut below; the
	// forum's CHR reports put its cost at 2 to 3 s. Probing goes on until MLAG has reconnected and
	// both bonds are whole, then through the same 75 s observation period as power back, which
	// covers mlag-init-delay.
	// On 7.24.7 (three runs of four, #380) the rebooted primary rejoined MLAG but kept offering
	// the hosts its own LACP system ID instead of the pair's. Usually the hosts left their members
	// to it out of the bond; once host2 bonded to that ID instead and the stream stayed down. That
	// is RouterOS behavior, so the step reports a lab still not whole (and a stream still down)
	// after 4 min, and the run goes on to the power steps, whose power cycle restores the pair.
	console.log(`  (${await aim()})`);
	const rebooted = await mlagWatched("reboot of the primary", "≤ 4 s", () => reboot(lab, primary),
		{ minSeconds: 0, settleSeconds: initDelayWindowSeconds(), readyDeadlineSeconds: 240, ...untilWhole, mustSettle: false, mustRecover: false, second });
	steps.push(rebooted);
	const uptime = await uptimeOf(lab[primary]);
	observe({ switch1UptimeAfter: uptime });
	// Whole bonds with the stream still down count as broken too: the power cut then has no
	// lead-in to check either.
	const rebootBroken = !rebooted.settled || !rebooted.outage.recovered;
	if (!rebootBroken) {
		await connected();
		await checkBonds(lab);
		console.log(`✓ switch1 rebooted (uptime ${uptime.toFixed(0)} s); MLAG reconnected and both host bonds whole`);
	} else {
		console.log(`✓ switch1 rebooted (uptime ${uptime.toFixed(0)} s), but ${rebooted.settled ? "host1 could not reach host2 at the end of the step" : `the lab was not whole 4 min later: ${labSeen}`}`);
	}

	// Power loss: a power cut stops QEMU, and the far ends of its cables lose carrier, as on
	// hardware (on a socket link they would otherwise keep link-ok).
	// After a broken reboot the paths can't be probed (aim() would try every source and fail):
	// the streams stay where they were.
	console.log(`  (${rebootBroken ? "after a broken reboot the path is not probed" : await aim()})`);
	const farEnds = cablesOf(primary).flatMap(name => endsOf(name).filter(end => end.role !== primary));
	// After a reboot that left the lab broken the stream may already be down, so the power cut
	// then has no lead-in to check: it is measured as the way back.
	steps.push(await mlagWatched("power loss on the primary", "≤ 4 s", async () => {
		await tracked<unknown>(cliMode ? cli(["stop", lab[primary].name]) : lab[primary].stop());
		await setLinks(lab, farEnds, false);
	}, rebootBroken ? { ...quick, baseline: false, change: "the power cut", second, pathsFrom: "the probe before the reboot" } : { ...quick, second }, rebootBroken));
	const survivor = await mlagState(lab.switch2);
	const peerState = survivor["mlag-state"];
	observe({ switch2Mlag: survivor });
	check(peerState && peerState !== "connected", `switch2 does not report its MLAG peer gone: ${JSON.stringify(survivor)}`);
	const expected = [hostPortTo("switch2", "host1"), hostPortTo("switch2", "host2")];
	let left: Row[][] = [];
	await until("each host bond to settle on its cable to switch2", async () => {
		left = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
		return left.every((members, i) => {
			const active = members.filter(inBond);
			return active.length === 1 && active[0]?.port === expected[i];
		});
	}, 30_000).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(left)}`); });
	console.log(`✓ switch2 MLAG state "${peerState}"; each host bond runs on its cable to switch2`);
	// Not asserted: which LACP system ID the survivor presents is RouterOS behavior.
	const idsAfterLoss = await partnerIdsNow(lab);
	observe({ partnerIds: idsAfterLoss });
	compareIds("after power loss", partnerIds, idsAfterLoss);

	// Power back: boot the primary again and give its neighbors carrier. The probing goes on until
	// MLAG has reconnected and both host bonds are whole again, then a 75 s observation period
	// that restarts whenever that stops holding — longer than the default mlag-init-delay (1 min
	// from reboot, per the RouterOS 7.25 bridge reference, ending early once the peers have
	// synchronized system IDs). The thread's CHR reports see their outage when a peer comes back.
	// No rejoin within 4 min of the restart and carrier returning fails the step as inconclusive.
	// The streams stay as aimed for the power cut: with switch1 off both ran through switch2, and
	// the one aimed through switch1 goes back to it as switch1 rejoins.
	steps.push(await mlagWatched("power back on the primary", "≤ 4 s", async () => {
		checkInterrupted();
		await tracked<unknown>(cliMode ? cli(["start", lab[primary].name]) : QuickCHR.start({ name: lab[primary].name }));
		// The restart is a new QEMU process: use a handle that knows it from here on.
		const restarted = QuickCHR.get(lab[primary].name);
		check(restarted, "switch1 is gone after its restart");
		lab[primary] = restarted;
		await setLinks(lab, farEnds, true);
	}, { minSeconds: 0, settleSeconds: initDelayWindowSeconds(), readyDeadlineSeconds: 240, ...untilWhole, second, pathsFrom: "the probe before the power cut" }, true));
	const [r1, r2] = await connected();
	await checkBonds(lab);
	await until("host1 to reach host2 with switch1 back", () => reachable(lab), 30_000);
	console.log(`✓ MLAG reconnected (switch1 ${r1?.["mlag-active-role"]}, switch2 ${r2?.["mlag-active-role"]}); both host bonds whole, host1 reaches host2`);
	const idsAfterBack = await partnerIdsNow(lab);
	observe({
		switch1Mlag: r1 ?? null,
		switch2Mlag: r2 ?? null,
		partnerIds: idsAfterBack,
		switch1BootMs: lab[primary].state.lastBootMs ?? null,
	});
	compareIds("after power back", partnerIds, idsAfterBack);

	// A reboot of the primary as a hardware switch takes it (#443): its ports go down at both
	// ends once the shutdown is under way and come back once it answers again (rebootPortsDown()).
	// MikroTik's account of the 7.26rc1 reboot (274744 #67) is that a CHR keeps carrier, so the
	// hosts never learn the primary is gone; this step drops it. Last, after power back has
	// restored the pair, so it always starts whole; nothing after it would restore a pair it
	// left broken, so the run then fails, with the step recorded.
	console.log(`  (${await aim()})`);
	const ports: PortsDown = {};
	let portsFaultAt: number | undefined;
	let portsDown: Step;
	try {
		portsDown = await mlagWatched("ports-down reboot of the primary", "—", () => rebootPortsDown(lab, primary, ports),
			{ minSeconds: 0, settleSeconds: initDelayWindowSeconds(), readyDeadlineSeconds: 240, ...untilWhole, mustSettle: false, mustRecover: false, second, onFault: at => { portsFaultAt = at; } });
	} finally {
		// The step's record gets whichever milestones were reached, also when the reboot failed.
		if (record.steps.at(-1)?.name === "ports-down reboot of the primary" && ports.downAfterMs !== undefined) {
			observe({ portsDownAfterMs: ports.downAfterMs, portsDownOn: ports.downOn ?? null, ...ports.upAfterMs === undefined ? {} : { portsUpAfterMs: ports.upAfterMs } });
		}
	}
	steps.push(portsDown);
	if (ports.downAfterMs !== undefined) {
		const up = ports.upAfterMs === undefined ? "never came back" : `came back at ${(ports.upAfterMs / 1000).toFixed(1)} s`;
		console.log(`    switch1's ports went down ${(ports.downAfterMs / 1000).toFixed(1)} s after the reboot request (${ports.downOn}) and ${up}`);
	}
	// REST going quiet only triggered the cut. The data plane shows whether switch1 had stopped
	// forwarding by then: the step's stream, crossing it at least one way, must have been in a gap
	// that began after the fault, with a probe already lost (come back failed) before the cut
	// began, and still open then. Both times are on the step's clock (from the fault).
	const portsRecord = record.steps.at(-1);
	const cutAt = ports.cutStartedAt !== undefined && portsFaultAt !== undefined ? ports.cutStartedAt - portsFaultAt : undefined;
	if (portsRecord?.name === "ports-down reboot of the primary" && cutAt !== undefined) {
		// A stream that crosses switch1 either way loses probes once it stops forwarding; one
		// that doesn't cross it (or an unknown path) can't show it, and the step fails.
		if (portsRecord.path?.txSwitch === primary || portsRecord.path?.rxSwitch === primary) {
			const index = portsRecord.gaps.findIndex(([from, to], i) => {
				const lost = portsRecord.gapFirstLossMs[i];
				return from >= 0 && lost !== undefined && lost < cutAt && (to === null || to > cutAt);
			});
			if (index < 0) {
				const why = "the stream crossing switch1 had lost no probe when the cut began: the cut may have come before the shutdown";
				observe({ failedAfter: why });
				throw new Error(`switch1's ports-down reboot: ${why}`);
			}
			const lost = (portsRecord.gapFirstLossMs[index] ?? 0) / 1000;
			observe({ portsDownCheck: `the stream through switch1 had lost a probe by ${lost.toFixed(2)} s, before the cut began at ${(cutAt / 1000).toFixed(2)} s` });
		} else {
			const why = "the step's stream did not cross switch1 (or its path is unknown), so nothing shows the cut came after the shutdown";
			observe({ failedAfter: why });
			throw new Error(`switch1's ports-down reboot: ${why}`);
		}
	} else if (portsRecord?.name === "ports-down reboot of the primary" && ports.downAfterMs !== undefined) {
		const why = "the cut's time is not on the step's clock (no fault time), so nothing shows it came after the shutdown";
		observe({ failedAfter: why });
		throw new Error(`switch1's ports-down reboot: ${why}`);
	}
	if (!portsDown.settled || !portsDown.outage.recovered) {
		observe({ failedAfter: portsDown.settled ? "host1 could not reach host2 at the end of the step" : "the lab was not whole 4 min later" });
		throw new Error(`switch1 rebooted with its ports down, but ${portsDown.settled ? "host1 could not reach host2 at the end of the step" : `the lab was not whole 4 min later: ${labSeen}`}`);
	}
	await connected();
	await checkBonds(lab);
	await until("host1 to reach host2 after the ports-down reboot", () => reachable(lab), 30_000);
	console.log("✓ switch1 rebooted with its ports down; MLAG reconnected, both host bonds whole, host1 reaches host2");

	console.log("\n  step                                     gap     narrowin Small limit");
	for (const step of steps) {
		const gap = `${(step.outage.longestGapMs / 1000).toFixed(1)} s`;
		const limit = /\d/.test(step.reference) ? Number(step.reference.replace(/[^\d.]/g, "")) * 1000 : Number.POSITIVE_INFINITY;
		const over = step.outage.longestGapMs > limit ? "  (over)" : "";
		console.log(`  ${step.name.padEnd(40)} ${gap.padEnd(7)} ${step.reference}${over}${step.outage.recovered ? "" : "  (still down)"}${step.settled === false ? "  (lab not whole)" : ""}`);
	}
	finishRun(prefix);
}

/** The captures' count, and the line the smoke harness looks for at the end of a run. */
function finishRun(prefix: string): void {
	if (captureDir) {
		// One file per cable NIC per QEMU start: one per cable NIC from boot, and in the single
		// pair three more for each switch1 restart (--two-pair restarts no QEMU).
		const nicCount = ROLES.reduce((n, role) => n + cablesOf(role).length, 0);
		const files = readdirSync(captureDir).filter(f => f.startsWith(`${prefix}-`) && f.endsWith(".pcap"));
		check(files.length >= nicCount, `expected a capture file per cable NIC in ${captureDir}, found ${files.length}`);
		console.log(`\n  ${files.length} capture files in ${captureDir}, kept after the lab; each step's pcap window is above`);
	}
	console.log("\n✓ MLAG/LACP lab complete: LACP and MLAG work over quickchr socket links");
}

/**
 * --flood: host1 sends two streams of flooded frames, 10 per second each, for as long as the lab
 * runs: a ping to the subnet broadcast address and a ping to 10.0.10.99, whose static ARP entry
 * names a MAC no port has, so every switch floods it as unknown unicast (narrowin's flood
 * streams). Each frame carries its own ICMP sequence number, so a copy that comes back is the
 * same bytes; test/lab/mlag-sweep/loops.py finds them in the --capture files, and reports how
 * many of each stream it saw on host1's cables. The pings run as background jobs and end with
 * the lab. They are pinned to bond0: in --two-pair, host1's macvlan sources (addAlts()) add connected
 * routes to the same subnet, and a ping that left through one had no ARP entry for 10.0.10.99
 * and sent ARP requests instead of the unknown-unicast stream (14 of the first 26 CI runs).
 */
async function startFlood(lab: Lab): Promise<void> {
	await run(lab.host1, "/ip/arp/add address=10.0.10.99 mac-address=02:00:00:00:10:99 interface=bond0");
	await run(lab.host1, ":execute {/ping 10.0.10.255 interval=100ms count=1000000 src-address=10.0.10.1 interface=bond0}");
	await run(lab.host1, ":execute {/ping 10.0.10.99 interval=100ms count=1000000 src-address=10.0.10.1 interface=bond0}");
	console.log("✓ host1 floods a broadcast and an unknown-unicast ping stream, 10 per second each");
}

// ── Aiming two streams (#443) ─────────────────────────────────────────────────

/** A source on host1 to ping host2 from: its label, and its /ping options (PING_FROM's form). */
interface Source { label: string; from: string }
/** A source and where its path probe found its stream: host1's cables and their switches. */
interface Aimed extends Source { tx: string; txSwitch: Role; rx: string; rxSwitch: Role; at: number }

/**
 * Find a source whose pings and replies both go through `role` (else one with either way
 * through it), and one whose pings and replies both go through `other`, by path-probing each
 * source in turn. The last pick is tried first, so on a whole lab two probes usually settle it.
 */
async function aimAround(lab: Lab, sources: Source[], role: Role, other: Role,
	previous: { through?: Aimed | undefined; around?: Aimed | undefined }): Promise<{ through?: Aimed | undefined; around?: Aimed | undefined; probed: Aimed[]; tried: string[] }> {
	const first = [previous.through?.label, previous.around?.label];
	const order = [...sources.filter(s => first.includes(s.label)), ...sources.filter(s => !first.includes(s.label))];
	let full: Aimed | undefined;
	let part: Aimed | undefined;
	let around: Aimed | undefined;
	const tried: string[] = [];
	const probed: Aimed[] = [];
	for (const source of order) {
		let path: { tx: string; rx: string };
		try {
			path = await probeStreamCables(lab, source.from);
		} catch (error) {
			if (interrupt.requested) throw error;
			tried.push(`${source.label}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		const aimed: Aimed = { ...source, tx: path.tx, txSwitch: switchOf(path.tx), rx: path.rx, rxSwitch: switchOf(path.rx), at: performance.now() };
		probed.push(aimed);
		tried.push(`${source.label} out via ${aimed.txSwitch}, back via ${aimed.rxSwitch}`);
		if (aimed.txSwitch === role && aimed.rxSwitch === role) full ??= aimed;
		else if (aimed.txSwitch === role || aimed.rxSwitch === role) part ??= aimed;
		else if (aimed.txSwitch === other && aimed.rxSwitch === other) around ??= aimed;
		if (full && around) break;
	}
	return { through: full ?? part, around, probed, tried };
}

function describeAim(aimed: { through?: Aimed | undefined; around?: Aimed | undefined; tried?: string[] }, role: Role): string {
	const way = (a: Aimed) => a.txSwitch === a.rxSwitch ? `out and back via ${a.txSwitch}` : `out via ${a.txSwitch}, back via ${a.rxSwitch}`;
	const through = aimed.through ? `the stream from ${aimed.through.label}, ${way(aimed.through)}` : "no source goes through it, so the step's stream takes one that doesn't";
	const around = aimed.around ? `a second from ${aimed.around.label}, ${way(aimed.around)}` : "no source avoids it, so no second stream";
	const tried = !aimed.through || !aimed.around ? ` (tried: ${aimed.tried?.join("; ")})` : "";
	return `the fault hits ${role}: ${through}; ${around}${tried}`;
}

// ── Two pairs (--two-pair, #345) ──────────────────────────────────────────────

/** A switch's member of the inter-pair bond (one per switch), as `monitor-slaves` reports it. */
async function interPairMember(chr: ChrInstance): Promise<Row | undefined> {
	return (await monitor(chr, "/interface/bonding/monitor-slaves", { bond: "inter-pair" }))[0];
}

/** Both legs of a pair are in its inter-pair bond and see one partner: the other pair. */
function legsWhole(members: (Row | undefined)[]): boolean {
	return members.every(m => m !== undefined && inBond(m))
		&& !!members[0]?.["partner-sys-id"] && members[0]["partner-sys-id"] === members[1]?.["partner-sys-id"];
}

/** How one leg of the inter-pair bond looked from one switch during a step, in s from the fault's start. */
interface LegSummary {
	/** The far switch on that leg (the cable's other end). */
	to: Role;
	/**
	 * Each stretch the member was seen out of the bond: [first reading out, the reading that ended
	 * it, or null if none did, and what that reading was]. A stretch that ends "unreadable" says
	 * only that the member was out when last read: what it did after that wasn't seen.
	 */
	out: [number, number | null, "in" | "unreadable" | null][];
	/** Seconds seen out, to the 1 s sampling: only between two readings, never across an unreadable one; null when it was never out. */
	outSeconds: number | null;
	/** Seconds the member could not be read (that switch rebooting, paused or busy). */
	unreadableSeconds: number;
	/** Every partner system ID the member reported while it was in the bond. */
	partners: string[];
}

/**
 * Watch every switch's inter-pair member once a second while a step runs, each switch on its own
 * loop so one that is rebooting or paused doesn't hold up the others. The member is "out" when
 * monitor-slaves shows it not collecting and distributing (inBond()): out of the bond, as
 * sirbryan's "leg down" (274744 #32). Pass `onFault` to the step's window.
 */
function watchLegs(lab: Lab): { onFault: (at: number) => void; stop: () => Promise<Partial<Record<Role, LegSummary>>> } {
	let faultAt: number | undefined;
	let running = true;
	// Each reading: when it was asked (`started`), when it was answered (`at`), and what it said.
	type Sample = { started: number; at: number; in: boolean | null; partner: string | null };
	const traces = new Map<Role, Sample[]>();
	// A read still waiting for its answer, per switch: when stop() comes, that time is unreadable too.
	const pending = new Map<Role, number>();
	const loops = ROLES.filter(role => role.startsWith("switch-")).map(async role => {
		const samples: Sample[] = [];
		traces.set(role, samples);
		while (running) {
			const started = performance.now();
			pending.set(role, started);
			let state: boolean | null = null;
			let partner: string | null = null;
			try {
				const member = await interPairMember(lab[role]);
				state = member ? inBond(member) : false;
				partner = member?.["partner-sys-id"] ?? null;
			} catch {
				state = null;
			}
			// Stamped when the answer came: a read that retried through a reboot describes the
			// member as it is now, not as it was when the read started.
			samples.push({ started, at: performance.now(), in: state, partner });
			pending.delete(role);
			const wait = 1000 - (performance.now() - started);
			if (wait > 0 && running) await Bun.sleep(wait);
		}
	});
	return {
		onFault: (at: number) => { faultAt = at; },
		stop: async () => {
			running = false;
			const stoppedAt = performance.now();
			// A read stuck on a booting switch can take its full retry time; don't wait for it.
			await Promise.race([Promise.all(loops), Bun.sleep(5000)]);
			const start = faultAt ?? 0;
			const summaries: Partial<Record<Role, LegSummary>> = {};
			for (const [role, samples] of traces) {
				const leg = cablesOf(role)[1] as string;
				const to = endsOf(leg).find(end => end.role !== role)?.role ?? role;
				const out: LegSummary["out"] = [];
				let unreadable = 0;
				let seenOut = 0;
				// Unreadable time: each reading owns the time from when it was asked to when the next
				// one was (or the stop), so a read that blocked for 10 s before failing counts 10 s.
				// A read still unanswered at the stop counts from when it was asked.
				const stillPending = pending.get(role);
				const until = (i: number) => samples[i + 1]?.started ?? Math.min(stillPending ?? stoppedAt, stoppedAt);
				if (stillPending !== undefined && stillPending < stoppedAt) unreadable += (stoppedAt - stillPending) / 1000;
				for (const [i, sample] of samples.entries()) {
					const t = Math.round((sample.at - start) / 100) / 10;
					const next = samples[i + 1];
					if (sample.in === null) unreadable += Math.max(0, until(i) - sample.started) / 1000;
					// Out time counts only between two readings that both saw it.
					if (sample.in === false && next && next.in !== null) seenOut += (next.at - sample.at) / 1000;
					const open = out.at(-1);
					if (sample.in === false && (!open || open[1] !== null)) out.push([t, null, null]);
					if (sample.in !== false && open && open[1] === null) {
						open[1] = t;
						open[2] = sample.in === null ? "unreadable" : "in";
					}
				}
				summaries[role] = {
					to,
					out,
					outSeconds: out.length === 0 ? null : Math.round(seenOut * 10) / 10,
					unreadableSeconds: Math.round(unreadable * 10) / 10,
					partners: [...new Set(samples.filter(s => s.in && s.partner).map(s => s.partner as string))],
				};
			}
			return summaries;
		},
	};
}

/** One line per switch: when its inter-pair member was out of the bond. */
function describeLegs(legs: Partial<Record<Role, LegSummary>>): string[] {
	return Object.entries(legs).map(([role, leg]) => {
		const stretches = leg.out.map(([a, b, how]) => `${a.toFixed(1)}–${b === null ? "end" : `${b.toFixed(1)} s${how === "unreadable" ? " (then unreadable)" : ""}`}`).join(", ");
		const unreadable = leg.unreadableSeconds > 0 ? ` (unreadable ${leg.unreadableSeconds.toFixed(0)} s)` : "";
		return `${role}'s leg to ${leg.to}: ${leg.outSeconds === null ? "stayed in the bond" : `out ${stretches} (${leg.outSeconds.toFixed(1)} s)`}${unreadable}`;
	});
}

/**
 * Which inter-pair cable the stream crosses each way, from the four switches' ether3 byte
 * counters across a burst: requests leave pair A on one leg, replies leave pair B on one leg.
 */
async function interPairPath(lab: Lab): Promise<{ requests: string; replies: string }> {
	const roles: Role[] = [...PAIRS.A, ...PAIRS.B];
	const { tx, bytes } = await burstDeltas(lab, roles, "ether3");
	return {
		requests: busier(tx[0], tx[1], bytes, ["ab1", "ab2"], "pair A's inter-pair tx"),
		replies: busier(tx[2], tx[3], bytes, ["ab1", "ab2"], "pair B's inter-pair tx"),
	};
}

/**
 * host1's extra sources (see addAlts()): a macvlan each, with its own MAC and address, and the
 * probes' options to ping from it.
 */
const ALTS = Array.from({ length: twoPair ? 3 : 7 }, (_, i) => i + 1)
	.map(n => ({ name: `alt${n}`, address: `10.0.10.${n + 3}`, xor: n, ping: ` src-address=10.0.10.${n + 3} interface=alt${n}` }));

/**
 * More sources on host1, each with its own MAC, so the stream can be aimed. Every bond hashes on
 * MACs (layer-2, the default), so host1 → host2 takes one member at each end for the whole run.
 * Each `altN` is a macvlan on host1's bond whose MAC differs from the bond's in the last byte
 * (XOR N), with 10.0.10.(N+3). Pinging from one changes that hash at host1 (requests) and at
 * host2 (replies to it). RouterOS's hash is not a plain XOR of the last bytes: in the CI runs
 * one flipped bit left both directions on the same switch about a third of the time, so there
 * are three. aimAt() checks which source crosses the switch it is about to fault. The single
 * pair needs two sources, one through the primary and one around it, both ways each, so it
 * has seven.
 */
async function addAlts(lab: Lab): Promise<void> {
	const mac = rows(await lab.host1.rest("/interface/bonding"))[0]?.["mac-address"];
	check(mac && /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/i.test(mac), `host1's bond has no MAC: ${mac}`);
	const macs: string[] = [];
	for (const alt of ALTS) {
		const altMac = `${mac.slice(0, 15)}${(Number.parseInt(mac.slice(15), 16) ^ alt.xor).toString(16).padStart(2, "0").toUpperCase()}`;
		await run(lab.host1, `/interface/macvlan/add name=${alt.name} interface=bond0 mac-address=${altMac}`);
		await run(lab.host1, `/ip/address/add address=${alt.address}/24 interface=${alt.name}`);
		macs.push(`${alt.name} ${altMac} ${alt.address}`);
	}
	console.log(`✓ host1 has more sources to aim the stream: ${macs.join(", ")}`);
}

async function exerciseTwoPair(lab: Lab): Promise<void> {
	await addAlts(lab);
	const switches = ROLES.filter(role => role.startsWith("switch-"));
	const [primary, secondary] = PAIRS.A;
	const connected = async () => {
		let states: Row[] = [];
		await until("MLAG to connect on all four switches", async () => {
			states = await Promise.all(switches.map(role => mlagState(lab[role])));
			return states.every(s => s["mlag-state"] === "connected");
		}).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(states)}`); });
		return Object.fromEntries(switches.map((role, i) => [role, states[i] ?? {}])) as Record<Role, Row>;
	};
	const states = await connected();
	for (const pair of [PAIRS.A, PAIRS.B]) {
		check(states[pair[0]]?.["mlag-active-role"] === "primary", `${pair[0]} (mlag-priority=64) is not its pair's MLAG primary: ${JSON.stringify(states[pair[0]])}`);
	}
	// A switch that is paused or booting reads as no member (undefined), so the pair isn't whole.
	const interPairIds = async () => {
		const members = await Promise.all(switches.map(role => interPairMember(lab[role]).catch(() => undefined)));
		return { A: members.slice(0, 2), B: members.slice(2, 4) };
	};
	let legs: { A: (Row | undefined)[]; B: (Row | undefined)[] } = { A: [], B: [] };
	await until("the inter-pair bond to aggregate across all four switches", async () => {
		legs = await interPairIds();
		return legsWhole(legs.A) && legsWhole(legs.B);
	}).catch(error => { throw new Error(`${error.message}: ${JSON.stringify(legs)}`); });
	const pairIds = { A: legs.A[0]?.["partner-sys-id"] ?? "", B: legs.B[0]?.["partner-sys-id"] ?? "" };
	console.log(`✓ the inter-pair bond aggregates: pair A sees one partner (${pairIds.A}), pair B sees one (${pairIds.B})`);
	const partnerIds = await checkBonds(lab);
	await until("host1 to reach host2 across both pairs", () => reachable(lab));
	console.log("✓ MLAG connected on both pairs (switch-a1 and switch-b1 primary); host1 reaches host2");

	// MLAG connected on all four switches, both host bonds whole and the inter-pair bond whole.
	let labSeen = "nothing read yet";
	const labWhole = async () => {
		labSeen = "MLAG state unreadable";
		const mlag = await Promise.all(switches.map(role => mlagState(lab[role])));
		labSeen = `MLAG ${mlag.map((s, i) => `${switches[i]} ${s["mlag-state"] ?? "?"}`).join(", ")}`;
		if (!mlag.every(s => s["mlag-state"] === "connected")) return false;
		const members = await Promise.all([bondMembers(lab.host1), bondMembers(lab.host2)]);
		const bond = (rows: Row[]) => rows.map(m => `${m.port} ${m.flags ?? "?"} partner ${m["partner-sys-id"] ?? "none"}`).join("; ");
		labSeen += `; host1 bond ${bond(members[0] ?? [])}; host2 bond ${bond(members[1] ?? [])}`;
		const now = await interPairIds();
		labSeen += `; inter-pair ${[...now.A, ...now.B].map((m, i) => `${switches[i]} ${m?.flags ?? "?"} partner ${m?.["partner-sys-id"] ?? "none"}`).join("; ")}`;
		return members.every(bondWhole) && legsWhole(now.A) && legsWhole(now.B);
	};
	const untilWhole = { until: labWhole, explain: () => labSeen };

	// Where the stream goes: host1's cable into pair A, and the inter-pair leg each way.
	const describePath = async () => {
		let host: string;
		try {
			const p = await streamCables(lab);
			host = `pings leave host1 toward ${switchOf(p.tx)}, replies reach it from ${switchOf(p.rx)}`;
		} catch (error) {
			if (interrupt.requested) throw error;
			host = `host1's cables not determined (${error instanceof Error ? error.message : String(error)})`;
		}
		let across: string;
		try {
			const p = await interPairPath(lab);
			if (lastPath) lastPath.legs = p;
			across = `requests cross on ${p.requests}, replies on ${p.replies}`;
		} catch (error) {
			if (interrupt.requested) throw error;
			const message = error instanceof Error ? error.message : String(error);
			if (lastPath) lastPath.legs = { error: message };
			across = `inter-pair legs not determined (${message})`;
		}
		return `${host}; ${across}`;
	};

	/**
	 * Aim the stream at `role`: ping host2 from host1's bond or from an `altN`, whichever sends the
	 * requests toward `role`, gets the replies back from it, and crosses the inter-pair leg at
	 * `role` both ways, as both probes measured them. When none does (or a probe failed), the
	 * stream stays on the last source tried and the step's path record says where it went.
	 */
	const aimAt = async (role: Role): Promise<string> => {
		const tried: string[] = [];
		const leg = cablesOf(role)[1];
		for (const [label, from] of [["host1's bond", ""], ...ALTS.map(alt => [alt.name, alt.ping] as const)]) {
			PING_FROM = from;
			const description = await describePath();
			const legs = lastPath?.legs;
			const crossesLeg = !!legs && !("error" in legs) && legs.requests === leg && legs.replies === leg;
			if (lastPath?.txSwitch === role && lastPath.rxSwitch === role && crossesLeg) return `pinging from ${label}, through ${role}: ${description}`;
			tried.push(`${label}: ${description}`);
		}
		return `no source takes the stream through ${role} (${tried.join("; ")})`;
	};

	/** Run one step with the legs and every switch's MLAG state watched (#442), and keep what
	 *  they did in the step's record. */
	const watched = async (name: string, fault: () => Promise<void>, window: Window, restore = false): Promise<Step> => {
		const watch = watchLegs(lab);
		// The legs stop being read when the measurement ends, before the step's log is read.
		let legs: Promise<Partial<Record<Role, LegSummary>>> | undefined;
		let step: Step;
		try {
			step = await withMlagWatch(lab, switches, name, async (onMlagFault, ended) => {
				try {
					return await measure(lab, name, "—", fault, { ...window, onFault: at => { watch.onFault(at); onMlagFault(at); }, onProbingEnded: ended });
				} finally {
					ended();
					legs = watch.stop();
					await legs;
				}
			}, restore);
		} finally {
			const summary = await (legs ?? watch.stop());
			if (record.steps.at(-1)?.name === name) observe({ legs: summary });
			for (const line of describeLegs(summary)) console.log(`    ${line}`);
		}
		return step;
	};

	console.log("\nFaults on pair A, with host1 pinging host2 every 100 ms (ab1 = switch-a1–switch-b1, ab2 = switch-a2–switch-b2):");
	const steps: Step[] = [];

	// Hung primary of pair A: as in the single pair, 20 s with every cable keeping carrier, after a
	// 1 s pause (the macOS/HVF first-pause quirk, #377). narrowin reproduces Finding 2 this way.
	const timedHang = async (holdMs: number) => {
		await hang(lab, primary);
		await Bun.sleep(holdMs);
		await resume(lab, primary);
	};
	await timedHang(1000);
	await until("the lab to settle after a 1 s pause of switch-a1", labWhole, 120_000);
	console.log(`  (${await aimAt(primary)})`);
	steps.push(await watched(`hung primary of pair A (${HANG_SECONDS} s)`, () => timedHang(HANG_SECONDS * 1000),
		{ minSeconds: 0, settleSeconds: 15, readyDeadlineSeconds: 180, ...untilWhole, mustRecover: false }));
	await connected();

	// Reboot of pair A's primary: carrier kept on every cable (narrowin's Finding 2, 19.7–23 s
	// with STP off on 7.26beta7). Reported, not failed, when the lab is not whole 4 min later or
	// the stream is still down, as in the single pair (the 7.24.7 race, #380).
	console.log(`  (${await aimAt(primary)})`);
	const rebootedPrimary = await watched("reboot of pair A's primary", () => reboot(lab, primary),
		{ minSeconds: 0, settleSeconds: initDelayWindowSeconds(), readyDeadlineSeconds: 240, ...untilWhole, mustSettle: false, mustRecover: false });
	steps.push(rebootedPrimary);
	const primaryBroken = !rebootedPrimary.settled || !rebootedPrimary.outage.recovered;
	observe({ uptimeAfter: await uptimeOf(lab[primary]) });
	console.log(primaryBroken
		? `✓ switch-a1 rebooted, but ${rebootedPrimary.settled ? "host1 could not reach host2 at the end of the step" : `the lab was not whole 4 min later: ${labSeen}`}`
		: "✓ switch-a1 rebooted; both pairs connected and every bond whole");

	// Power loss on pair A's primary, in place: pause() stops the guest and the far end of each of
	// its cables loses carrier, as on hardware. No QEMU restarts (the single pair's stop/start
	// would): the power-on is reset() below. Held 15 s. After a reboot that left the lab broken
	// the stream may be down, and the path can't be probed.
	console.log(`  (${primaryBroken ? "after a broken reboot the path is not probed" : await aimAt(primary)})`);
	const farEnds = cablesOf(primary).flatMap(name => endsOf(name).filter(end => end.role !== primary));
	const idsBeforeLoss = { hosts: await partnerIdsNow(lab), pairs: await interPairIds() };
	const powerLoss = await watched("power loss on pair A's primary", async () => {
		await hang(lab, primary);
		await setLinks(lab, farEnds, false);
	}, { minSeconds: 15, settleSeconds: 5, mustRecover: false, ...(primaryBroken ? { baseline: false, change: "the power cut" } : {}) }, primaryBroken);
	steps.push(powerLoss);
	const survivor = await mlagState(lab[secondary]);
	observe({ survivorMlag: survivor });
	const idsAfterLoss = { hosts: await partnerIdsNow(lab), pairs: await interPairIds() };
	observe({ partnerIds: idsAfterLoss.hosts, pairBPartner: idsAfterLoss.pairs.B.map(m => m?.["partner-sys-id"] ?? null) });
	compareIds("after power loss", idsBeforeLoss.hosts, idsAfterLoss.hosts);
	console.log(`  pair B's partner ID on its leg to switch-a2 after power loss: ${idsBeforeLoss.pairs.B[1]?.["partner-sys-id"] ?? "none"} → ${idsAfterLoss.pairs.B[1]?.["partner-sys-id"] ?? "none"}`);

	// Power back: reset() cold-boots RouterOS in the same QEMU (its sockets stay up) and returns
	// once it answers REST; then the far ends get carrier back, as when the single pair's restart
	// returns. Probed until the lab is whole, then through the init-delay observation period.
	// The power cut may have left the stream down (it is reported, not failed), and then the
	// reset that can restore it must not wait for a lead-in the stream can't answer.
	steps.push(await watched("power back on pair A's primary", async () => {
		checkInterrupted();
		await tracked<unknown>(cliMode ? cli(["reset", lab[primary].name]) : lab[primary].reset());
		await setLinks(lab, farEnds, true);
	}, { minSeconds: 0, settleSeconds: initDelayWindowSeconds(), readyDeadlineSeconds: 240, ...untilWhole,
		...(powerLoss.outage.recovered ? {} : { baseline: false, change: "the reset" }) }, true));
	await connected();
	await checkBonds(lab);
	const idsAfterBack = await partnerIdsNow(lab);
	observe({ partnerIds: idsAfterBack, switchA1Uptime: await uptimeOf(lab[primary]) });
	compareIds("after power back", partnerIds, idsAfterBack);

	// Reboot of pair A's secondary (Sledge #16: a secondary reboot cost ≤ 1 s against 8–10 s for
	// the primary, RSTP on hardware). Last, so a pair it leaves broken ends the run.
	console.log(`  (${await aimAt(secondary)})`);
	const rebootedSecondary = await watched("reboot of pair A's secondary", () => reboot(lab, secondary),
		{ minSeconds: 0, settleSeconds: initDelayWindowSeconds(), readyDeadlineSeconds: 240, ...untilWhole, mustSettle: false, mustRecover: false });
	steps.push(rebootedSecondary);
	observe({ uptimeAfter: await uptimeOf(lab[secondary]) });
	// The last fault: nothing after it would restore a lab it left broken, so the run ends
	// only once the lab is whole and host1 reaches host2 again, or fails.
	if (!rebootedSecondary.settled || !rebootedSecondary.outage.recovered) {
		throw new Error(`switch-a2 rebooted, but ${rebootedSecondary.settled ? "host1 could not reach host2 at the end of the step" : `the lab was not whole 4 min later: ${labSeen}`}`);
	}
	await connected();
	await checkBonds(lab);
	await until("host1 to reach host2 with switch-a2 back", () => reachable(lab), 30_000);
	console.log("✓ switch-a2 rebooted; both pairs connected, every bond whole, host1 reaches host2");

	console.log("\n  step                                     gap");
	for (const step of steps) {
		const gap = `${(step.outage.longestGapMs / 1000).toFixed(1)} s`;
		console.log(`  ${step.name.padEnd(40)} ${gap.padEnd(7)}${step.outage.recovered ? "" : "  (still down)"}${step.settled === false ? "  (lab not whole)" : ""}`);
	}
}

if (import.meta.main) {
	await runExample(async () => {
		const prefix = exampleMachineName("mlag");
		const createdLinks: string[] = [];
		// One teardown, shared by an interrupt and the normal end: it waits until no boot,
		// restart or link create is in flight (none can start once `interrupt` is set), then
		// removes the lab.
		let teardown: Promise<void> | undefined;
		const tearDown = () => {
			teardown ??= (async () => {
				while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
				await removeLab(prefix, createdLinks);
			})();
			return teardown;
		};
		// A repeated signal waits on the same teardown instead of cutting it short.
		const finish = (outcome: RunRecord["outcome"], error?: unknown) => {
			record.outcome = interrupt.requested ? "interrupted" : outcome;
			if (error !== undefined) record.error ??= error instanceof Error ? error.message : String(error);
			record.finishedAt = new Date().toISOString();
			saveRecord();
		};
		const onSignal = async (signal: string) => {
			console.error(interrupt.requested ? `\n${signal}: still removing the lab…` : `\n${signal}: removing the lab…`);
			interrupt.requested = true;
			await tearDown();
			finish("interrupted", signal);
			process.exit(130);
		};
		process.on("SIGINT", () => void onSignal("SIGINT"));
		process.on("SIGTERM", () => void onSignal("SIGTERM"));

		let passed = false;
		let failure: unknown;
		try {
			await exercise(prefix, createdLinks);
			passed = true;
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			if (keep && passed && !interrupt.requested) {
				console.log(`  --keep: the lab stays up; remove it with: quickchr remove ${prefix}-<role>`);
				if (createdLinks.length > 0) console.log(`  …then its links: ${createdLinks.map(l => `quickchr networks sockets remove ${l}`).join("; ")}`);
			}
			else await tearDown();
			// removeLab() sets exitCode when a removal failed; the body's own error comes later.
			if (passed && process.exitCode === 1) finish("failed", "teardown failed");
			else finish(passed ? "passed" : "failed", failure);
			if (jsonFile) console.log(`  run record: ${jsonFile}`);
		}
	});
}
