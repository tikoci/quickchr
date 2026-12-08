#!/usr/bin/env bun
/** #258 grounding only. Run from the repo root; README.md describes the evidence. */
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createNamedSocket, QuickCHR, removeNamedSocket, type ChrInstance } from "../../../src/index.ts";
import { loadMachine } from "../../../src/lib/state.ts";
import { getInstanceCredentials } from "../../../src/lib/credentials.ts";
import { restPost, type RestResponse } from "../../../src/lib/rest.ts";
import { basicAuth, chrGet } from "../../integration/chr-rest.ts";

// cspell:ignore srcnat
const { values } = parseArgs({ options: {
	version: { type: "string", default: "7.25.2" },
	out: { type: "string" },
} });
assert.equal(process.platform, "linux", "this grounding lab targets rootless Linux");
assert.notEqual(process.getuid?.(), 0, "run as an ordinary user");
const out = resolve(values.out ?? join(homedir(), ".cache", "quickchr-lab", "dhcp-route", new Date().toISOString().replace(/[:.]/g, "-")));
mkdirSync(out, { recursive: true });
const uid = `${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
const link = `lab-258-${uid}`;
const hostToken = `LAB258-${uid}`;
const hostServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(hostToken) });
const owned = new Set<string>();
const children = new Set<ReturnType<typeof Bun.spawn>>();
let linkOwned = false;
const evidence: Record<string, unknown> = {
	started: new Date().toISOString(), version: values.version, bun: Bun.version,
	base: Bun.spawnSync(["git", "rev-parse", "HEAD"], { env: { ...process.env }, timeout: 5_000 }).stdout.toString().trim(),
	qemu: Bun.spawnSync(["qemu-system-x86_64", "--version"], { env: { ...process.env }, timeout: 5_000 }).stdout.toString().split("\n")[0],
	centrs: Bun.spawnSync(["centrs", "--version"], { env: { ...process.env }, timeout: 5_000 }).stdout.toString().trim(),
};
let interrupted: string | undefined;
const events: unknown[] = [];
evidence.events = events;
function record(label: string, data: unknown) {
	assert(!interrupted, `interrupted by ${interrupted}`);
	events.push({ at: new Date().toISOString(), label, data });
	console.log(label, JSON.stringify(data));
}
async function save() { await Bun.write(`${out}/results.json`, `${JSON.stringify(evidence, null, 2)}\n`); }
async function cleanup() {
	for (const child of children) { child.kill(); await child.exited; }
	children.clear();
	const errors: string[] = [];
	for (const name of [...owned].reverse()) {
		try {
			const chr = QuickCHR.get(name);
			if (chr) await chr.remove(); else QuickCHR.removeOrphan(name);
			owned.delete(name);
		} catch (error) { errors.push(`${name}: ${error}`); }
	}
	if (linkOwned) {
		try { removeNamedSocket(link); linkOwned = false; }
		catch (error) { errors.push(`${link}: ${error}`); }
	}
	evidence.cleanup = { remaining: [...owned], linkOwned, errors };
	assert.equal(errors.length, 0, `cleanup failed: ${errors.join("; ")}`);
}
// Let an in-flight boot settle before finally removes it. Concurrent cleanup can
// miss the QEMU process that start() has not published yet.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => { interrupted = signal; });
}
function auth(chr: ChrInstance) {
	const creds = getInstanceCredentials(chr.name);
	return basicAuth(creds?.user ?? "admin", creds?.password ?? "");
}
async function get(chr: ChrInstance, path: string) {
	const res = await chrGet(chr, `/rest${path}`, auth(chr));
	assert.equal(res.status, 200, res.body);
	return JSON.parse(res.body);
}
// Setup uses centrs validation. The measurements below deliberately use rest.ts and
// one OpenSSH process per session: no request/session retry can hide a disconnect.
async function command(chr: ChrInstance, script: string) {
	assert(!interrupted, `interrupted by ${interrupted}`);
	const creds = getInstanceCredentials(chr.name);
	// The installed centrs can load an older quickchr descriptor. Resolve this
	// checkout's credentials here and use its direct-target form for setup.
	const child = Bun.spawn(["centrs", "execute", "--host", `http://127.0.0.1:${chr.ports.http}`,
		"--username", creds?.user ?? "admin", "--via", "rest-api",
		"--yes", "--json", "--timeout", "20s", "--", script],
	{ env: { ...process.env, CENTRS_PASSWORD: creds?.password ?? "" }, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
	children.add(child);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
	]);
	children.delete(child);
	assert.equal(code, 0, `${script}\n${stdout}\n${stderr}`);
	const result = JSON.parse(stdout);
	assert.equal(result.ok, true, stdout);
}
async function post(chr: ChrInstance, path: string, body: Record<string, unknown>, authorization = auth(chr), timeout = 20_000) {
	const res = await restPost(`http://127.0.0.1:${chr.ports.http}/rest${path}`, authorization, body, timeout);
	assert.equal(res.status, 200, res.body);
	return JSON.parse(res.body);
}
async function waitFor(label: string, predicate: () => Promise<boolean>) {
	const end = Date.now() + 20_000;
	do { if (await predicate()) return; await Bun.sleep(100); } while (Date.now() < end);
	throw new Error(`condition did not converge: ${label}`);
}
async function snapshot(chr: ChrInstance, label: string) {
	const data = { clients: await get(chr, "/ip/dhcp-client"), addresses: await get(chr, "/ip/address"), routes: await get(chr, "/ip/route") };
	record(label, data);
	return data;
}
function ssh(chr: ChrInstance, script: string) {
	const key = chr.state.managedSshKey;
	assert(key?.batchVerified);
	const child = Bun.spawn(["ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes",
		"-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
		"-o", "ConnectTimeout=5", "-i", key.privateKeyPath, "-p", String(chr.sshPort),
		`${chr.state.user?.name ?? "quickchr"}@127.0.0.1`, script],
	{ env: { ...process.env }, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
	children.add(child);
	return (async () => {
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
		]);
		children.delete(child);
		return { code, stdout, stderr };
	})();
}
async function mapMacs(chr: ChrInstance) {
	const rows = await get(chr, "/interface/ethernet") as Array<Record<string, string>>;
	const persisted = loadMachine(chr.name);
	assert(persisted);
	const matches = persisted.networks.map((nic, index) => {
		const found = rows.filter(row => row["mac-address"]?.toLowerCase() === nic.mac?.toLowerCase());
		assert.equal(found.length, 1);
		return { index, mac: nic.mac, id: found[0]?.[".id"], name: found[0]?.name };
	});
	record(`${chr.name}:mac-matches`, matches);
	assert.deepEqual(matches.map(row => row.name), ["ether1", "ether2"]);
}
// Each returned line proves the user client and its connected address existed at
// that sample. Read errors abort the loop, so a missing client cannot look healthy.
const sample = ':local c [/ip/dhcp-client/find where interface="ether1"]; :local lan [/ip/dhcp-client/find where interface="ether2"]; :local lanStatus "absent"; :if ([:len $lan] > 0) do={ :set lanStatus [/ip/dhcp-client/get $lan status]; }; :put ("SAMPLE|" . [/system/resource/get uptime] . "|" . [/ip/dhcp-client/get $c status] . "|" . [/ip/dhcp-client/get $c address] . "|" . [:len [/ip/address/find where interface="ether1" and address="10.0.2.15/24"]] . "|" . [/ip/dhcp-client/get $c expires-after] . "|" . [/ip/dhcp-client/get $c default-route-distance] . "|" . $lanStatus);';
function observer(marker: string) {
	return `:log info "${marker}"; :for i from=1 to=120 do={ ${sample} :delay 100ms; }; :put "DONE-${marker}"`;
}
function checkSamples(output: string, marker: string) {
	assert(output.includes(`DONE-${marker}`), output);
	const samples = output.split(/\r?\n/).filter(line => line.startsWith("SAMPLE|"));
	assert.equal(samples.length, 120, output);
	for (const line of samples) assert.match(line, /^SAMPLE\|[^|]+\|bound\|10\.0\.2\.15\/24\|1\|/);
	assert(samples.some(line => line.split("|")[6] === "1"), "sampled initial distance 1");
	const lanBoundSamples = samples.filter(line => {
		const fields = line.split("|");
		return fields[6] === "100" && fields[7] === "bound";
	}).length;
	assert(lanBoundSamples > 0, "observer must sample ether1 at 100 with ether2 bound");
	return { samples: samples.length, lanBoundSamples };
}
async function g2(a: ChrInstance, order: "user-first" | "lan-first", trial: number) {
	await command(a, '/ip/dhcp-client/remove [find where interface="ether2"]; /ip/dhcp-client/set [find where interface="ether1"] default-route-distance=1');
	await snapshot(a, `${order}-${trial}:before`);
	const marker = `${order}-${trial}`;
	const start = Date.now();
	// Separate REST user avoids RouterOS's per-user serialization behind the held request.
	const restPending = restPost(`http://127.0.0.1:${a.ports.http}/rest/execute`, basicAuth("lab-observer", "Lab258Observer"),
		{ script: observer(`REST-${marker}`), "as-string": true }, 20_000);
	// Attach handlers immediately even if a mutation fails before we await the probes.
	const restDone = restPending.then(value => ({ value }), error => ({ error: String(error) }));
	const sshDone = ssh(a, observer(`SSH-${marker}`));
	await waitFor("both sessions running", async () => {
		const logs = await get(a, "/log") as Array<{ message: string }>;
		return ["REST", "SSH"].every(kind => logs.some(row => row.message === `${kind}-${marker}`));
	});
	record(`${marker}:sessions-armed`, { ms: Date.now() - start });
	const services = await get(a, "/ip/service") as Array<Record<string, string>>;
	const peers = services.filter(row => row.connection === "true" && ["ssh", "www"].includes(row.name ?? ""));
	for (const service of ["ssh", "www"]) {
		assert(peers.some(row => row.name === service && row.local === "10.0.2.15" && row.remote?.startsWith("10.0.2.2:")));
	}
	record(`${marker}:hostfwd-peers`, peers);
	const userStep = async () => {
		const client = (await get(a, "/ip/dhcp-client") as Array<Record<string, string>>).find(row => row.interface === "ether1");
		assert(client?.[".id"]);
		const response = await post(a, "/ip/dhcp-client/set", { numbers: client[".id"], "default-route-distance": "100" });
		record(`${marker}:user-distance-100`, { response, ms: Date.now() - start });
	};
	const lanStep = async () => {
		const response = await post(a, "/ip/dhcp-client/add", {
			interface: "ether2", "default-route-distance": "1", "add-default-route": "yes", "use-peer-dns": "no", disabled: "no",
		});
		await waitFor("LAN bound", async () => (await get(a, "/ip/dhcp-client") as Array<Record<string, string>>)
			.some(row => row.interface === "ether2" && row.status === "bound"));
		record(`${marker}:lan-bound`, { response, ms: Date.now() - start });
	};
	if (order === "user-first") {
		await userStep(); await snapshot(a, `${marker}:between`); await lanStep();
	} else {
		await lanStep(); await snapshot(a, `${marker}:between`); await userStep();
	}
	const [rest, shell] = await Promise.all([restDone, sshDone]);
	await Bun.write(`${out}/${marker}-ssh.txt`, shell.stdout);
	assert.equal(shell.code, 0, shell.stderr);
	assert("value" in rest, JSON.stringify(rest));
	const response = rest.value as RestResponse;
	await Bun.write(`${out}/${marker}-rest.json`, response.body);
	assert.equal(response.status, 200, response.body);
	const restCoverage = checkSamples((JSON.parse(response.body) as { ret: string }).ret, `REST-${marker}`);
	const sshCoverage = checkSamples(shell.stdout, `SSH-${marker}`);
	record(`${marker}:survived`, { status: response.status, sshCode: shell.code,
		restSamples: restCoverage.samples, sshSamples: sshCoverage.samples,
		restLanBoundSamples: restCoverage.lanBoundSamples, sshLanBoundSamples: sshCoverage.lanBoundSamples,
		ms: Date.now() - start });
	await snapshot(a, `${marker}:after`);
}
async function management(a: ChrInstance, label: string) {
	const resource = await get(a, "/system/resource");
	const shell = await ssh(a, ':put "SSH-HOSTFWD-OK"');
	assert.equal(shell.code, 0, shell.stderr);
	assert(shell.stdout.includes("SSH-HOSTFWD-OK"));
	const ping = await post(a, "/ping", { address: "10.0.2.2", count: "3" });
	const hostFetch = await post(a, "/tool/fetch", { url: `http://10.0.2.2:${hostServer.port}/`, output: "user", duration: "5s" });
	assert(hostFetch.some((row: Record<string, string>) => row.status === "finished" && row.data === hostToken));
	record(label, { version: resource.version, ssh: shell.stdout.trim(), ping, hostFetch });
	assert.equal(ping.length, 3);
	assert(ping.every((row: Record<string, string>) => row.received === "3" || row.time));
}
function checkFetchResponse(res: RestResponse, success: boolean) {
	const body = JSON.parse(res.body);
	if (success) {
		assert.equal(res.status, 200, res.body);
		assert(Array.isArray(body) && body.some(row => row.status === "finished"), res.body);
	} else {
		assert.equal(res.status, 400, res.body);
		assert.equal(body.error, 400, res.body);
		assert.equal(body.detail, "failure: Network unreachable", res.body);
	}
}
async function fetchInternet(a: ChrInstance, label: string, success: boolean) {
	// Literal IP excludes DNS as a confound; no account credentials or license changes.
	const started = Date.now();
	const res = await restPost(`http://127.0.0.1:${a.ports.http}/rest/tool/fetch`, auth(a), {
		url: "http://1.1.1.1/cdn-cgi/trace", output: "none", "duration": "8s", "idle-timeout": "5s",
	}, 15_000);
	const body = JSON.parse(res.body);
	record(label, { status: res.status, body, ms: Date.now() - started });
	checkFetchResponse(res, success);
}
try {
	createNamedSocket(link, { mode: "dgram" }); linkOwned = true;
	async function boot(side: string, secureLogin = false) {
		const name = `lab-258-${uid}-${side}`;
		owned.add(name);
		record("boot", { name });
		return QuickCHR.start({ name, version: values.version as string, background: true, secureLogin,
			networks: ["user", { type: "socket", name: link }] });
	}
	const b = await boot("b");
	const a = await boot("a", true);
	record("environment", { a: { name: a.name, arch: a.state.arch, accel: a.state.lastAccel, ports: a.ports },
		b: { name: b.name, arch: b.state.arch, accel: b.state.lastAccel, ports: b.ports }, link });
	await mapMacs(a); await mapMacs(b);
	await command(b, '/ip/address/add address=192.0.2.1/24 interface=ether2; /ip/pool/add name=lab258 ranges=192.0.2.100-192.0.2.110; /ip/dhcp-server/network/add address=192.0.2.0/24 gateway=192.0.2.1; /ip/dhcp-server/add name=lab258 interface=ether2 address-pool=lab258 lease-time=10m disabled=no; /ip/firewall/nat/add chain=srcnat src-address=192.0.2.0/24 out-interface=ether1 action=masquerade');
	await command(a, '/user/add name=lab-observer group=full password=Lab258Observer');
	// G2 first, both orders, three repetitions each. Reset to the same initial state.
	for (let trial = 1; trial <= 3; trial++) {
		await g2(a, "user-first", trial);
		await g2(a, "lan-first", trial);
	}
	const active = await snapshot(a, "G1:routes");
	assert(active.routes.some((row: Record<string, string>) => row["dst-address"] === "0.0.0.0/0" && row.distance === "1" && row.active === "true" && row.gateway === "192.0.2.1"));
	await management(a, "G1:management");
	await fetchInternet(a, "G3:LAN-upstream-control", true);
	// No LAN lease: user route at 100 is the only active default.
	await command(b, '/ip/dhcp-server/disable [find where name="lab258"]');
	await command(a, '/ip/dhcp-client/remove [find where interface="ether2"]; /ip/dhcp-client/add interface=ether2 default-route-distance=1 use-peer-dns=no disabled=no');
	const noLease = await snapshot(a, "G3:no-lease-routes");
	assert(noLease.clients.some((row: Record<string, string>) => row.interface === "ether2" && row.status?.startsWith("searching")));
	assert(noLease.routes.some((row: Record<string, string>) => row["dst-address"] === "0.0.0.0/0" && row.active === "true" && row.gateway === "10.0.2.2" && row.distance === "100"));
	await fetchInternet(a, "G3:no-lease-fetch", true);
	await management(a, "G3:no-lease-management");
	await command(b, '/ip/dhcp-server/enable [find where name="lab258"]');
	await waitFor("LAN rebound", async () => (await get(a, "/ip/dhcp-client") as Array<Record<string, string>>).some(row => row.interface === "ether2" && row.status === "bound"));
	await command(b, '/ip/dhcp-client/set [find where interface="ether1"] add-default-route=no');
	await waitFor("B has no default", async () => !(await get(b, "/ip/route") as Array<Record<string, string>>)
		.some(row => row["dst-address"] === "0.0.0.0/0" && row.active === "true"));
	await snapshot(b, "G3:gateway-no-default");
	const deadUpstream = await snapshot(a, "G3:dead-upstream-routes");
	assert(deadUpstream.routes.some((row: Record<string, string>) => row["dst-address"] === "0.0.0.0/0" && row.active === "true" && row.gateway === "192.0.2.1"));
	await fetchInternet(a, "G3:dead-upstream-fetch", false);
	await management(a, "G3:dead-upstream-management");
	await command(b, '/ip/dhcp-client/set [find where interface="ether1"] add-default-route=yes');
	try {
		await waitFor("B default restored", async () => (await get(b, "/ip/route") as Array<Record<string, string>>)
			.some(row => row["dst-address"] === "0.0.0.0/0" && row.active === "true" && row.gateway === "10.0.2.2"));
	} finally { await snapshot(b, "G3:gateway-restored"); }
	await fetchInternet(a, "G3:upstream-restored-control", true);
	evidence.passed = true;
} catch (error) {
	evidence.error = String(error);
	process.exitCode = 1;
	console.error(error);
} finally {
	try { await cleanup(); } catch (error) { console.error(error); process.exitCode = 1; }
	hostServer.stop(true);
	evidence.finished = new Date().toISOString();
	await save();
}
