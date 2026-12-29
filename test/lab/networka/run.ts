#!/usr/bin/env bun
/**
 * run — does `nw run` tell the truth? Exit codes and output for good, bad and half-bad commands.
 *
 *   bun run test/lab/networka/run.ts [--versions 7.24.8,7.25.3,7.26rc4] [--out file.jsonl]
 *
 * Every case states whether the command should count as a failure. `lie` marks the ones where the
 * exit code disagrees: "said ok" is an error reported as success, "said failed" the reverse.
 * What the router really did is read over REST, never through Networka.
 *
 * cspell:ignore prnt adress parameterisation (typed wrong on purpose)
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChrInstance } from "../../../src/index.ts";
import { argument, events, Lab, parts, recorder, withRouters, type Run } from "./nw.ts";

const record = recorder();
const versions = argument("versions", "7.24.8,7.25.3,7.26rc4").split(",");
const wants = parts(["matrix", "output", "identities", "packaged", "scaling", "patched", "sessions", "bytes", "exec"]);

/** The first reply or error of a run. */
const first = (run: Run) => { const { list: [event], noise } = events(run); return (event?.error ?? event?.output ?? noise).slice(0, 240); };

/** The same command over plain `ssh router command`, without Networka. */
async function ssh(lab: Lab, chr: ChrInstance, command: string): Promise<{ exit: number; text: string }> {
	const { ssh } = (await chr.descriptor()).services;
	if (!ssh.available) throw new Error("no SSH service");
	const run = await lab.spawn(["ssh", "-F", "none", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-p", String(ssh.port), `${ssh.auth.username}@${ssh.host}`, command], { timeout: 15_000 });
	return { exit: run.exit, text: `${run.stdout}${run.stderr}`.trim().slice(0, 200) };
}

type Case = [label: string, command: string, fails: boolean];

const CASES: Case[] = [
	// Good commands.
	["print", "/system/identity/print", false],
	["v6-style path with spaces", "/system identity print", false],
	["set, no output", "/system/clock/set time-zone-autodetect=no", false],
	["print of an empty menu", "/ip/firewall/filter/print", false],
	["several commands", ":put one; :put two; :put three", false],
	["error handled by the script", ":do { /ip/address/remove 99 } on-error={ :put handled }", false],
	// The parser refuses the line, so none of it runs.
	["unknown command", "/system/identity/prnt", true],
	["unknown menu", "/no/such/menu/print", true],
	["unknown property", "/ip/address/add adress=192.0.2.1/24 interface=ether1", true],
	["missing closing bracket", ":put [/system/identity/get name", true],
	["missing closing quote", `:put "never closed`, true],
	["missing closing brace", ":if (true) do={ :put yes", true],
	// RouterOS takes these two without a word, over plain ssh too.
	["stray closing brace", "}", false],
	["IOS habit", "show version", true],
	["unknown command after a good one", ":put before; /system/identity/prnt", true],
	// Refused values.
	["bad address", "/ip/address/add address=999.1.1.1/24 interface=ether1", true],
	["no such interface", "/ip/address/add address=192.0.2.1/24 interface=nope", true],
	["missing property", "/ip/address/add interface=ether1", true],
	["bad enum value", "/ip/firewall/filter/add chain=input action=allow", true],
	["bad yes/no", "/interface/set ether1 disabled=maybe", true],
	["MTU out of range", "/interface/set ether1 mtu=99999", true],
	["VLAN out of range", "/interface/vlan/add name=v interface=ether1 vlan-id=5000", true],
	["bad time", "/system/scheduler/add name=s interval=soon", true],
	["bad MAC", "/interface/bridge/add name=b admin-mac=zz:zz", true],
	// Runtime errors.
	["no such item", "/ip/address/remove 99", true],
	["no such item, by find", "/ip/address/set [find comment=nope] comment=x", false],
	["name already taken", "/interface/bridge/add name=ether1", true],
	["get from nothing", ":put [/ip/address/get 99 address]", true],
	[":error", `:error "deliberate"`, true],
	["script that does not exist", "/system/script/run nope", true],
	["import of a missing file", "/import file-name=nope.rsc", true],
	["import of a file with an error", "/import file-name=lab-bad.rsc", true],
	["fetch, connection refused", `/tool/fetch url="http://127.0.0.1:9/x" output=none`, true],
	["resolve a missing name", ":put [:resolve no-such-host.invalid]", true],
	["convert a bad value", ":put [:toip6 [:nothing]]", false],
	["divide by zero", ":put (1 / 0)", true],
	["call an unset global", "$nope", false],
	["ping without an answer", "/ping 192.0.2.254 count=1", false],
	// The error comes after other output, on the same line.
	["output, then no such item", ":put before; /ip/address/remove 99", true],
	["output, then a refused value", ":put before; /ip/address/add address=192.0.2.1/24 interface=nope", true],
	["output, then failure", ":put before; /interface/bridge/add name=ether1", true],
	["output, then :error", `:put before; :error "deliberate"`, true],
	["two lines, the first fails", "/interface/bridge/add name=ether1\n:put after", true],
	// Text that only looks like an error.
	["prints 'failure: …'", `:put "failure: only text"`, false],
	["prints 'no such item'", `:put "no such item in stock"`, false],
	["prints 'bad parameter'", `:put "bad parameterisation"`, false],
];

async function matrix(lab: Lab, chr: ChrInstance, version: string): Promise<void> {
	await chr.exec(`/file/add name=lab-bad.rsc contents="/system/identity/set name=lab\\n/no/such/command\\n"`);
	const queue = [...CASES.entries()];
	const done = new Map<number, Run>();
	await Promise.all([0, 1].map(async () => {
		for (let job = queue.shift(); job; job = queue.shift()) done.set(job[0], await lab.nw(["run", "r1", job[1][1], "-o", "json"]));
	}));
	for (const [i, [label, command, fails]] of CASES.entries()) {
		const run = done.get(i);
		if (!run) continue;
		const text = events(run).list.map(e => e.error ?? e.output ?? "").filter(Boolean).join(" / ");
		record("case", { version, label, command, fails, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), lie: (run.exit !== 0) === fails ? null : fails ? "said ok" : "said failed", text: text.slice(0, 260), ssh: await ssh(lab, chr, command) });
	}
}

/** What the router sends for the replies that need explaining. */
async function bytes(lab: Lab, version: string): Promise<void> {
	for (const command of ["}", "$nope", "/ip/address/add interface=ether1", ":put [/system/identity/get name", `:put "never closed`, "/system/reboot"]) {
		const { run, bytes } = await lab.tapped(["run", "r1", command, "-o", "json"], command.slice(0, 5));
		record("bytes", { version, command, exit: run.exit, text: first(run), bytes: bytes.slice(0, 12) });
		if (command === "/system/reboot") await Bun.sleep(5000);
	}
}

/** How long a `print` takes as the menu grows: at the router, and until Networka has it. */
async function scaling(chr: ChrInstance, version: string): Promise<void> {
	const lab = await Lab.open({ commandTimeout: 30 });
	try {
		await lab.inventory([{ name: "r1", chr, auth: "key" }]);
		let have = 0;
		for (const rows of [100, 2000, 4000, 4090, 4100, 5000]) {
			await chr.exec(`:for i from=${have + 1} to=${rows} do={ /ip/firewall/address-list/add list=lab address=(10.0.0.0 + $i) }`, { timeout: 120_000 });
			have = rows;
			for (const command of ["/ip/firewall/address-list/print", "/ip/firewall/address-list/print without-paging", "/ip/firewall/address-list/print terse", "/ip/firewall/address-list/export", `:for i from=1 to=${rows} do={ :put $i }`]) {
				const { run, bytes } = await lab.tapped(["run", "r1", command, "-o", "raw"], command.slice(0, 5));
				const received = bytes.filter(([, way]) => way === "received").map(([t]) => t);
				record("scaling", { version, rows, command, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), sentByRouter: Number(((received.at(-1) ?? 0) - (bytes[0]?.[0] ?? 0)).toFixed(1)), replyLines: run.stdout.split("\n").length, replyBytes: run.stdout.length, ...(run.exit ? { routerWaitsAt: bytes.filter(([, way]) => way === "received").slice(-2).map(([, , data]) => data.slice(-160)) } : {}) });
			}
		}
		await chr.exec("/ip/firewall/address-list/remove [find]", { timeout: 60_000 });
	} finally {
		await lab.close();
	}
}

/** Text the router must return whole, and how much of it arrives. */
async function output(lab: Lab, chr: ChrInstance, version: string): Promise<void> {
	const check = async (label: string, command: string, right: (reply: string) => boolean, timeout?: number) => {
		const run = await lab.nw(["run", "r1", command, "-o", "raw"], timeout ? { timeout } : {});
		const reply = run.stdout.replace(/\n$/, "");
		record("output", { version, label, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), whole: right(reply), length: reply.length, lines: reply.split("\n").length, tail: reply.slice(-80) });
	};
	await check("a 3,000-character value", `:local s ""; :for i from=1 to=300 do={ :set s "$s-123456789" }; :put $s`, r => r === "-123456789".repeat(300));
	await check("5,000 lines of :put", ":for i from=1 to=5000 do={ :put $i }", r => r === Array.from({ length: 5000 }, (_, i) => `${i + 1}`).join("\n"));
	await chr.exec(":for i from=1 to=5000 do={ /ip/firewall/address-list/add list=lab address=(10.0.0.0 + $i) }", { timeout: 120_000 });
	const count = async () => Number((await chr.exec("/ip/firewall/address-list/print count-only")).output.trim());
	record("rows", { version, addressList: await count() });
	const rows = (r: string) => r.split("\n").filter(l => /^\s*\d+\s.*10\.0\./.test(l)).length;
	for (const [label, command] of [["print of 5,000 rows", "/ip/firewall/address-list/print"], ["print of 5,000 rows without-paging", "/ip/firewall/address-list/print without-paging"], ["export of 5,000 rows", "/ip/firewall/address-list/export"]] as const) {
		await check(label, command, r => rows(r) === 5000 || (r.match(/^add /gm)?.length ?? 0) === 5000);
	}
	await chr.exec("/ip/firewall/address-list/remove [find]", { timeout: 60_000 });
	// Text in the reply that looks like the prompt.
	await check("prompt look-alike in the reply", `:put "from [admin@core] here > there"; :put tail`, r => r === "from [admin@core] here > there\ntail");
	await check("prompt look-alike in a comment", `:put "a"; :put "note: [ops@nms1] > done"; :put "b"; :put "c"`, r => r === `a\nnote: [ops@nms1] > done\nb\nc`);
	lab.sequences({
		lookalike: [`:put "note: [ops@nms1] > done"; :put "b"`, ":put second", ":put third"],
		repeated: [":put [/system/clock/get time]", ":delay 2s", ":put [/system/clock/get time]"],
		short_menu: ["/ip/address", "print count-only", "/"],
		long_menu: ["/ip/firewall/filter", "print count-only", "/"],
	});
	for (const name of ["lookalike", "repeated", "short_menu", "long_menu"]) {
		const run = await lab.nw(["run", "r1", name, "-o", "json"]);
		record("sequence", { version, name, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), stdout: events(run).list.map(({ event, cmd, output, error }) => ({ event, cmd, output, error })) });
	}
}

/** Which router names can Networka log in to? */
async function identities(chr: ChrInstance, version: string): Promise<void> {
	// One attempt per name: with the default three, each name that fails takes 101 s.
	const lab = await Lab.open({ commandTimeout: 10, general: { connection_retries: 1, timeout: 10 } });
	try {
		await lab.inventory([{ name: "r1", chr, auth: "key" }]);
		for (const definition of ["scrapli's", "ours"] as const) await names(lab, chr, version, definition);
	} finally {
		await lab.close();
	}
}

/**
 * scrapli's RouterOS definition with another prompt pattern: a whole line, any identity, and room
 * for a long menu path. Networka passes the variable through.
 */
function definition(lab: Lab): Record<string, string> {
	const dir = join(lab.dir, "definitions");
	const prompt = String.raw`'^\[[^\r\n]{1,64}@[^\r\n]{1,64}\] [^>\r\n]{0,64}> ?$'`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "mikrotik_routeros.yaml"), `---\nprompt_pattern: ${prompt}\ndefault_mode: 'cli'\nmodes:\n  - name: 'cli'\n    prompt_pattern: ${prompt}\non_close_instructions:\n  - write:\n      input: 'quit'\n`);
	return { SCRAPLI_DEFINITIONS_PATH: dir };
}

async function names(lab: Lab, chr: ChrInstance, version: string, which: "scrapli's" | "ours"): Promise<void> {
	const env = which === "ours" ? definition(lab) : {};
	for (const name of ["R1", "core-sw1.example", "R1 Zurich", "R1 (core)", "R1/core", "R1:edge", "R#1", "R1, Zürich", "Zürich", "it's R1", "R&D", "A".repeat(64), "A".repeat(65), "[R1]", "R1 >"]) {
		// REST carries UTF-8; the console may not.
		await chr.exec(`/system/identity/set name="${name}"`);
		const now = ((await chr.rest("/system/identity")) as { name: string }).name;
		const run = await lab.nw(["run", "r1", ":put ok", "-o", "json"], { env });
		const { list: [event = { event: "none" }], noise } = events(run);
		record("identity", { version, definition: which, name: now.length > 40 ? `${now.slice(0, 5)}… (${now.length})` : now, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), output: event.output, error: event.error?.slice(0, 160), noise: noise.slice(0, 200) || undefined });
	}
	await chr.exec("/system/identity/set name=lab");
	if (which !== "ours") return;
	// The other faults of the pattern, with ours in place.
	lab.sequences({ long_menu: ["/ip/firewall/filter", "print count-only", "/"] });
	for (const command of [":put \"note: [ops@nms1] > done\"; :put \"b\"", ":put \"[admin@core] >\"; :put tail", "long_menu", "/system/identity/print ", "/ip/address/print", ":put \"a>\""]) {
		const run = await lab.nw(["run", "r1", command, "-o", "json"], { env });
		record("our-definition", { version, command, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), replies: events(run).list.map(e => e.error ?? e.output).filter(r => r !== undefined) });
	}
}

/**
 * The same router without a terminal: `ssh router 'command'`, every command on one shared
 * connection (ControlMaster). RouterOS returns an exit status here, and there is no echo or prompt.
 */
async function execChannel(lab: Lab, chr: ChrInstance, version: string): Promise<void> {
	const { ssh } = (await chr.descriptor()).services;
	if (!ssh.available) throw new Error("no SSH service");
	const options = ["-F", "none", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", `ControlPath=${join(lab.dir, "mux")}`, "-p", String(ssh.port), `${ssh.auth.username}@${ssh.host}`];
	const logins = async () => Number((await chr.exec(`:put [:len [/log/find where message~"logged in from .* via ssh"]]`)).output.trim());
	// cspell:ignore tonsec
	/** When the router started, in seconds. Only a restart moves it. */
	const startedAt = async () => performance.now() / 1000 - Number((await chr.exec(":put [:tonsec [/system/resource/get uptime]]")).output.trim()) / 1e9;
	const before = await logins();
	const master = Bun.spawn(["ssh", "-M", "-N", ...options], { env: lab.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	lab.onClose(() => master.kill());
	// ssh asks the master first. Without one it would connect on its own, and this makes that fail.
	const shared = ["ssh", "-o", "ProxyCommand=false", ...options];
	try {
		let up = false;
		for (let i = 0; i < 50 && !up; i++) {
			up = (await lab.spawn(["ssh", "-O", "check", ...options])).exit === 0;
			if (!up) await Bun.sleep(100);
		}
		if (!up) throw new Error("the shared SSH connection did not come up");
		const t = performance.now();
		let good = 0;
		for (let i = 0; i < 30; i++) good += (await lab.spawn([...shared, `:put ${i}`])).stdout.trim() === String(i) ? 1 : 0;
		const seconds = Number(((performance.now() - t) / 1000).toFixed(1));
		const used = (await logins()) - before;
		record("exec-shared", { version, commands: 30, good, seconds, logins: used });
		if (good !== 30 || used !== 1) throw new Error(`${good} of 30 commands worked, with ${used} logins`);
		const firstStart = await startedAt();
		const long = Array.from({ length: 200 }, (_, i) => `/ip/firewall/address-list/add list=lab address=10.9.${i}.1 comment="entry ${i}"`).join("; ");
		for (const [label, command] of [["trailing space", "/system/identity/print "], ["tab inside", ":put\t\"tab\""], ["non-ASCII", ":put \"Zürich ☂\""], ["two lines", ":put one\n:put two"], ["prompt look-alike", ":put \"note: [ops@nms1] > done\"; :put b"], ["missing property", "/ip/address/add interface=ether1"], [`${long.length} characters`, long], ["5,000 lines", ":for i from=1 to=5000 do={ :put $i }"], ["reboot, no question asked", "/system/reboot"]] as const) {
			const run = await lab.spawn([...shared, command], { timeout: 30_000 });
			record("exec-shared", { version, label, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), lines: run.stdout.trim().split("\n").length, text: `${run.stdout}${run.stderr}`.trim().slice(-120) });
		}
		await Bun.sleep(5000);
		await chr.waitForBoot();
		const later = await startedAt() - firstStart;
		if (!(later > 5)) throw new Error(`/system/reboot did not restart the router (its start moved by ${later} s)`);
		// The router is back and takes a new login, the master is gone: `shared` must fail now, or
		// the commands above could have logged in on their own.
		const own = await lab.spawn(["ssh", "-o", "ControlPath=none", ...options, ":put own"], { timeout: 30_000 });
		const check = await lab.spawn(["ssh", "-O", "check", ...options]);
		const without = await lab.spawn([...shared, ":put own"], { timeout: 30_000 });
		record("exec-shared", { version, label: "after the master is gone", startMovedBy: Math.round(later), ownLogin: own.stdout.trim(), masterCheck: check.exit, exit: without.exit });
		if (own.stdout.trim() !== "own" || check.exit === 0 || without.exit === 0) throw new Error("the shared connection was not the only way in");
		record("exec-shared", { version, label: "added by the long line", rows: (await chr.exec("/ip/firewall/address-list/print count-only")).output.trim() });
	} finally {
		master.kill();
	}
}

/** A user who may only read, and commands that end the session. */
async function sessions(lab: Lab, chr: ChrInstance, version: string): Promise<void> {
	const password = lab.secret(crypto.randomUUID());
	await chr.exec(`/user/add name=reader group=read password="${password}"`);
	const reader = await Lab.open({ commandTimeout: 10 });
	try {
		await reader.inventory([{ name: "r1", chr, auth: "password", user: "reader", password }]);
		for (const command of ["/system/identity/print", "/system/identity/set name=hacked", `/ip/address/add address=192.0.2.9/24 interface=ether1`, "/export"]) {
			const run = await reader.nw(["run", "r1", command, "-o", "json"]);
			record("read-only-user", { version, command, exit: run.exit, text: first(run) });
		}
		record("read-only-user-after", { version, identity: ((await chr.rest("/system/identity")) as { name: string }).name });
	} finally {
		await reader.close();
	}
	const uptime = async () => ((await chr.rest("/system/resource")) as { uptime: string }).uptime;
	for (const command of ["/quit", "/system/reboot", ":execute script=\"/system/reboot\"", ":do { /system/reboot }"]) {
		const before = await uptime();
		const run = await lab.nw(["run", "r1", command, "-o", "json"]);
		await Bun.sleep(8000);
		await chr.waitForBoot();
		record("ends-session", { version, command, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), text: first(run), uptimeBefore: before, uptimeAfter: await uptime() });
	}
}

/** The sequences that come with Networka, whole and command by command. Does each one suit a CHR? */
async function packaged(lab: Lab, chr: ChrInstance, version: string): Promise<void> {
	const [file] = new Bun.Glob("venv/lib/python*/site-packages/network_toolkit/builtin_sequences/mikrotik_routeros/common.yml").scanSync({ cwd: lab.dir, absolute: true });
	if (!file) throw new Error("no packaged sequences found");
	const { sequences } = Bun.YAML.parse(readFileSync(file, "utf8")) as { sequences: Record<string, { commands: string[] }> };
	for (const [name, { commands }] of Object.entries(sequences)) {
		const run = await lab.nw(["run", "r1", name, "-o", "json"]);
		const { list } = events(run);
		record("packaged-sequence", { version, name, commands: commands.length, replies: list.filter(e => e.event === "result").length, exit: run.exit, error: list.find(e => e.error)?.error?.slice(0, 200) });
	}
	for (const command of new Set(Object.values(sequences).flatMap(s => s.commands))) {
		const run = await lab.nw(["run", "r1", command, "-o", "json"]);
		record("packaged-command", { version, command, exit: run.exit, text: first(run).slice(0, 160) });
	}
	await chr.exec("/file/remove [find name~\"^nw-\"]");
}

/** The same commands over plain `ssh router command`, and the echo when the hang is patched away. */
async function patched(lab: Lab, version: string): Promise<void> {
	const patch = (body: string) => `import sys
from network_toolkit.transport import scrapli_sync as t
import scrapli.cli as c
${body}
from network_toolkit.cli import app
sys.argv[0] = "nw"
sys.exit(app())`;
	const variants = {
		"IGNORE": patch("o = c.Cli.send_input\nc.Cli.send_input = lambda s, i, **k: o(s, i, **{**k, 'input_handling': c.InputHandling.IGNORE})"),
		"rstrip in Networka": patch("o = t.ScrapliSyncTransport.send_command\nt.ScrapliSyncTransport.send_command = lambda s, command: o(s, command.rstrip())"),
	};
	for (const [variant, code] of Object.entries(variants)) {
		for (const command of ["/system/identity/print", "/system/identity/print ", "/system/identity/print; ", "/system/identity/print\t", "/system/identity/print\n"]) {
			const run = await lab.spawn([lab.python, "-c", code, "run", "r1", command, "-o", "raw", "--config", lab.config]);
			record("patched", { version, variant, command, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), stdout: run.stdout.replace(/\n$/, "") });
		}
	}
}

await withRouters(versions.map(version => ({ role: `run-${version.replaceAll(".", "-")}`, version })), async chrs => {
	await Promise.all(chrs.map(async (chr, i) => {
		const version = versions[i] ?? "";
		let lab: Lab | undefined;
		try {
			lab = await Lab.open({ commandTimeout: 10 });
			await lab.inventory([{ name: "r1", chr, auth: "key" }]);
			record("setup", { version, networka: (await lab.spawn([join(lab.dir, "venv/bin/nw"), "--version"])).stdout.trim() });
			if (wants("matrix")) await matrix(lab, chr, version);
			if (wants("output")) await output(lab, chr, version);
			if (wants("identities")) await identities(chr, version);
			if (wants("packaged")) await packaged(lab, chr, version);
			if (wants("scaling")) await scaling(chr, version);
			if (wants("patched")) await patched(lab, version);
			if (wants("sessions")) await sessions(lab, chr, version);
			if (wants("bytes")) await bytes(lab, version);
			if (wants("exec")) await execChannel(lab, chr, version);
		} catch (error) {
			// The other versions go on, but the run as a whole has failed.
			record("error", { version, error: String(error) });
			process.exitCode = 1;
		} finally {
			await lab?.close();
		}
	}));
});
