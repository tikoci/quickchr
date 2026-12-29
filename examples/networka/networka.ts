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
 * directory that is gone afterwards. The real ~/.config/networka and ~/.ssh are not touched.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuickCHR, removeNamedSocket, type ChrInstance } from "../../src/index.ts";
import { check, exampleMachineName, runExample } from "../lib.ts";

// The version this example was checked with. The intent checks change between releases.
const NETWORKA = "networka==0.10.1";

if (import.meta.main) {
	const dir = mkdtempSync(join(tmpdir(), "examples-networka-"));
	const cable = exampleMachineName("networka-link");
	const env = {
		...process.env,
		// Networka and Python itself, if uv has to fetch one, go into the temporary directory.
		UV_CACHE_DIR: join(dir, "uv"),
		UV_PYTHON_INSTALL_DIR: join(dir, "python"),
		HOME: dir,
		SSH_AUTH_SOCK: join(dir, "agent"),
		NO_COLOR: "1",
	};
	const agent = Bun.spawn(["ssh-agent", "-D", "-a", env.SSH_AUTH_SOCK], { stdout: "ignore", stderr: "ignore" });

	/** Run a command, show what it printed, and return its exit code. */
	const run = async (argv: string[]): Promise<number> => {
		const child = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
		process.stdout.write((await new Response(child.stdout).text()).replace(/^(?=.)/gm, "    "));
		return child.exited;
	};
	const nw = (...args: string[]) => run(["uvx", "-q", "--python", ">=3.12", "--from", NETWORKA, "nw", ...args, "--config", dir]);

	try {
		await runExample(async (track) => {
			const networks = ["user" as const, { type: "socket" as const, name: cable }];
			const boot = async (role: string) => track(await QuickCHR.start({ name: exampleMachineName(`networka-${role}`), background: true, secureLogin: true, networks }));
			console.log("→ booting two linked CHRs");
			const r1 = await boot("r1");
			const r2 = await boot("r2");
			await r1.exec("/ip/address/add address=198.51.100.1/30 interface=ether2");
			await r2.exec("/ip/address/add address=198.51.100.2/30 interface=ether2");

			await writeInventory(dir, env, { r1, r2 });
			console.log("→ nw run: ask both routers for their version");
			check(await nw("run", "lab", ":put [/system/resource/get version]") === 0, "nw run failed");

			const intent = join(dir, "link.yml");
			writeFileSync(intent, JSON.stringify([
				{ name: "r1 reaches r2", device: "r1", check: "ping", params: { dest: "198.51.100.2", count: 3, interval_ms: 200 }, expected: { reachable: true } },
			]));
			// 0 = every check passes, 1 = one fails, 2 = something could not be read. A check
			// that must fail has to end with 1: with 2 it proved nothing.
			console.log("→ nw intent: the link works");
			check(await nw("intent", "run", intent, "--until-pass", "30") === 0, "the check should pass on a working link");

			console.log("→ dropping r2's end of the cable; r1 keeps its carrier");
			await r2.link("ether2", "down");
			console.log("→ nw intent: the same check must fail");
			check(await nw("intent", "run", intent) === 1, "the check should fail with the cable out");

			await r2.link("ether2", "up");
			console.log("→ cable back; nw intent waits until the check passes again");
			check(await nw("intent", "run", intent, "--until-pass", "30") === 0, "the check should pass again");
			console.log("✓ Networka saw the link work, break and come back");
		});
	} finally {
		agent.kill();
		await agent.exited;
		removeNamedSocket(cable);
		rmSync(dir, { recursive: true, force: true });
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
