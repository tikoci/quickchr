#!/usr/bin/env bun
/**
 * networka — run Networka (`nw`) against two CHRs, and have it notice a broken link.
 *
 *   bun run examples/networka/networka.ts
 *
 * Two linked routers. quickchr's descriptor() gives Networka its inventory, one `nw run` asks
 * both routers for their version, and one `nw intent` check (r1 can ping r2) passes, fails after
 * the example drops r2's end of the cable, and passes again once the cable is back.
 *
 * Everything Networka needs, uv's downloads and the SSH agent too, lives in one temporary
 * directory that is gone afterwards, also after Ctrl-C. The real ~/.config/networka is not used.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuickCHR, type ChrInstance } from "../../src/index.ts";
import { check, exampleMachineName, runExample } from "../lib.ts";

// The version this example was checked with. The intent checks change between releases.
const NETWORKA = "networka==0.10.1";

if (import.meta.main) {
	const dir = mkdtempSync(join(tmpdir(), "examples-networka-"));
	const names = { r1: exampleMachineName("networka-r1"), r2: exampleMachineName("networka-r2") };
	const cable = exampleMachineName("networka-link");
	const env: Record<string, string | undefined> = {
		// NW_* and XDG_* would bring in your own Networka passwords and sequences.
		...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NW|XDG)_/.test(name))),
		HOME: dir,
		// Networka and Python itself, if uv has to fetch one, go into the temporary directory.
		UV_CACHE_DIR: join(dir, "uv"),
		UV_PYTHON_INSTALL_DIR: join(dir, "python"),
		SSH_AUTH_SOCK: join(dir, "agent"),
		NO_COLOR: "1",
	};
	let agent: Bun.Subprocess | undefined;
	let child: Bun.Subprocess | undefined;
	let booting: Promise<unknown> = Promise.resolve();

	/** One step of the cleanup. If it fails, say so, fail the run, and go on with the next. */
	const attempt = async (what: string, step: () => unknown) => {
		try {
			await step();
		} catch (error) {
			console.error(`✗ cleanup of ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
			process.exitCode = 1;
		}
	};
	// By name, because a machine already runs while QuickCHR.start() waits for it to boot. The
	// link between them goes with the last one.
	const removeMachines = async () => {
		for (const name of Object.values(names)) await attempt(name, () => QuickCHR.get(name)?.remove());
	};
	let cleaning: Promise<void> | undefined;
	const cleanUp = () => (cleaning ??= (async () => {
		child?.kill();
		await child?.exited; // or uv would go on writing into the directory removed below
		agent?.kill();
		await removeMachines();
		// A boot that was interrupted ends now. Remove what it still left.
		await booting.catch(() => {});
		await removeMachines();
		await attempt(dir, () => rmSync(dir, { recursive: true, force: true }));
	})());
	/** After a signal, nothing new may start: it would outlive the cleanup. */
	const goOn = () => check(!cleaning, "interrupted");
	// `on`, not `once`: a second Ctrl-C must not cut the cleanup short.
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void cleanUp().finally(() => process.exit(130)));

	/**
	 * Run `nw`, show what it printed, and return that with its exit code. The first call downloads
	 * it. Five minutes is plenty for that, and a stuck one must not keep the routers running.
	 */
	const nw = async (...args: string[]) => {
		goOn();
		const nw = Bun.spawn(["uvx", "-q", "--python", ">=3.12", "--from", NETWORKA, "nw", ...args, "--config", dir], { env, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 300_000 });
		child = nw;
		const out = await new Response(nw.stdout).text();
		process.stdout.write(out.replace(/^(?=.)/gm, "    "));
		return { exit: await nw.exited, out };
	};
	/**
	 * Run the check and insist on this verdict. `nw` ends with 0 if every check passes, 1 if one
	 * fails, and 2 if it could not read something. The exit code alone proves too little: `uvx`
	 * ends with 1 too, when it can't install Networka.
	 */
	const intent = async (verdict: "pass" | "fail", ...options: string[]) => {
		const { exit, out } = await nw("intent", "run", join(dir, "link.yml"), ...options);
		check(exit === (verdict === "pass" ? 0 : 1) && out.includes(`Intent verdict: ${verdict}`), `expected the verdict "${verdict}", got exit code ${exit}`);
	};

	try {
		await runExample(async () => {
			agent = Bun.spawn(["ssh-agent", "-D", "-a", join(dir, "agent")], { stdout: "ignore", stderr: "ignore" });
			const networks = ["user" as const, { type: "socket" as const, name: cable }];
			const boot = (name: string) => {
				goOn();
				const start = QuickCHR.start({ name, background: true, secureLogin: true, networks });
				booting = start;
				return start;
			};
			console.log("→ booting two linked CHRs");
			const r1 = await boot(names.r1);
			const r2 = await boot(names.r2);
			await r1.exec("/ip/address/add address=198.51.100.1/30 interface=ether2");
			await r2.exec("/ip/address/add address=198.51.100.2/30 interface=ether2");

			await writeInventory(dir, env, { r1, r2 });
			console.log("→ nw run: ask both routers for their version");
			const { exit, out } = await nw("run", "lab", ":put [/system/resource/get version]");
			check(exit === 0 && out.includes("OK [r1] Success") && out.includes("OK [r2] Success"), `nw run ended with ${exit}`);

			writeFileSync(join(dir, "link.yml"), JSON.stringify([
				{ name: "r1 reaches r2", device: "r1", check: "ping", params: { dest: "198.51.100.2", count: 3, interval_ms: 200 }, expected: { reachable: true } },
			]));
			await intent("pass", "--until-pass", "30");
			console.log("✓ the check passes on a working link");

			console.log("→ dropping r2's end of the cable; r1 keeps its carrier");
			await r2.link("ether2", "down");
			await intent("fail");
			console.log("✓ the same check fails with the cable out");

			await r2.link("ether2", "up");
			await intent("pass", "--until-pass", "30");
			console.log("✓ cable back: the check passes again");
		});
	} finally {
		await cleanUp();
	}
}

/**
 * Networka's inventory, from quickchr's descriptors: one device per router, all in the group
 * `lab`. JSON is valid YAML, so the files need no YAML writer.
 */
async function writeInventory(dir: string, env: Record<string, string | undefined>, routers: Record<string, ChrInstance>): Promise<void> {
	const devices: Record<string, object> = {};
	for (const [name, chr] of Object.entries(routers)) {
		const { ssh } = (await chr.descriptor()).services;
		check(ssh.available && ssh.auth.privateKeyPath, `${chr.name} has no SSH key login`);
		// Networka has no setting for a key file: OpenSSH takes the key from the agent.
		check(await Bun.spawn(["ssh-add", "-q", ssh.auth.privateKeyPath], { env, stderr: "inherit" }).exited === 0, "ssh-add failed");
		devices[name] = { device_type: "mikrotik_routeros", host: ssh.host, port: ssh.port, user: ssh.auth.username };
	}
	const write = (file: string, data: object) => {
		mkdirSync(join(dir, file, ".."), { recursive: true });
		writeFileSync(join(dir, file), JSON.stringify(data, null, 2));
	};
	// Leave ~/.ssh/config and known_hosts alone: these routers have a new host key every time.
	write("config.yml", { general: { ssh_config_file: false, ssh_strict_host_key_checking: false } });
	write("devices/lab.yml", { devices });
	write("groups/lab.yml", { groups: { lab: { members: Object.keys(devices) } } });
	console.log(`→ inventory written from quickchr's descriptors:\n${readFileSync(join(dir, "devices/lab.yml"), "utf8")}`);
}
