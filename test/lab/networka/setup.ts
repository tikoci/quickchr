#!/usr/bin/env bun
/**
 * setup — from a fresh quickchr machine to a working `nw run`, the way a newcomer goes.
 *
 *   bun run test/lab/networka/setup.ts [--version 7.25.3] [--out file.jsonl]
 *
 * Networka runs with its own defaults here, not with the lab's configuration. bubblewrap puts an
 * empty directory over the home directory, for OpenSSH too, so `~/.ssh` and `~/.config/networka`
 * start out empty and the real ones are never read or written. Linux only, for that reason.
 */
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { argument, Lab, recorder, withRouters } from "./nw.ts";

const record = recorder();
const version = argument("version", "7.25.3");

await withRouters([{ role: "setup", version, secureLogin: false }], async ([chr]) => {
	if (!chr) throw new Error("one router expected");
	const lab = await Lab.open();
	const home = join(lab.dir, "newcomer");
	mkdirSync(join(home, ".ssh"), { recursive: true, mode: 0o700 });
	const log = join(lab.dir, "tap.jsonl");
	const wrapper = join(lab.dir, "bin/ssh");
	// A copy, because the checkout is under the home directory that the steps cannot see.
	copyFileSync(join(import.meta.dir, "tap.py"), join(lab.dir, "tap.py"));
	const port = String(chr.ports.ssh);
	let login: Record<string, string> = {};

	/**
	 * One step of the newcomer: `nw …` in the empty home. `tap` also records what the router showed.
	 * Not for password logins: Networka hands `ssh` the password through a helper, and the tap's
	 * extra terminal breaks that.
	 */
	const step = async (label: string, args: string[], tap = false) => {
		writeFileSync(log, "");
		if (tap) writeFileSync(wrapper, `#!/bin/sh\nexec "${lab.python}" "${join(lab.dir, "tap.py")}" "$@"\n`, { mode: 0o755 });
		else rmSync(wrapper, { force: true });
		const run = await lab.spawn(["bwrap", "--dev-bind", "/", "/", "--bind", home, homedir(), "--tmpfs", "/etc/ssh", "--chdir", homedir(), join(lab.dir, "venv/bin/nw"), ...args], {
			env: { HOME: homedir(), XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", XDG_STATE_HOME: "", SSH_AUTH_SOCK: "", TAP_LOG: log, ...login },
			timeout: 400_000,
		});
		// The end of what the router showed, for the steps that wait for something.
		const shown = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as [number, string, string]).filter(([, way]) => way === "received").map(([, , data]) => data).join("");
		record("step", { version, label, command: `nw ${args.join(" ")}`, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), stdout: run.stdout.trim().split("\n").slice(-14), stderr: run.stderr.trim().split("\n").slice(-6), ...(run.exit && tap ? { routerShowed: lab.redact(shown).slice(-400) } : {}) });
		return run;
	};
	const byAddress = ["run", "127.0.0.1", "/system/identity/print", "--platform", "mikrotik_routeros", "--port", port];

	try {
		// quickchr's default machine: admin, no password.
		await step("no credentials at all", byAddress);
		login = { NW_USER_DEFAULT: "admin", NW_PASSWORD_DEFAULT: "" };
		await step("admin with an empty password, host key unknown", byAddress);
		// "Log in once with OpenSSH and accept its host key", as the guide says. The login itself may fail.
		await lab.spawn(["/usr/bin/ssh", "-F", "none", "-o", `UserKnownHostsFile=${join(home, ".ssh/known_hosts")}`, "-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes", "-p", port, "admin@127.0.0.1", ":put ok"]);
		record("known-hosts", { lines: readFileSync(join(home, ".ssh/known_hosts"), "utf8").trim().split("\n").length });
		await step("admin with an empty password, host key known", byAddress, true);
		await step("the same again", byAddress, true);

		const password = lab.secret(crypto.randomUUID());
		await chr.exec(`/user/add name=lab group=full password="${password}"`);
		login = { NW_USER_DEFAULT: "lab", NW_PASSWORD_DEFAULT: password };
		await step("a user with a password", byAddress);
		await step("the same again, a packaged sequence", ["run", "127.0.0.1", "system_info", "--platform", "mikrotik_routeros", "--port", port]);
		login = { NW_USER_DEFAULT: "lab", NW_PASSWORD_DEFAULT: "wrong" };
		await step("a wrong password", byAddress);

		// An inventory.
		login = {};
		await step("config init", ["config", "init", "--yes"]);
		const config = join(home, ".config/networka");
		record("files", { files: readdirSync(config, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => `${f.parentPath.slice(config.length + 1)}/${f.name}`).slice(0, 40), env: readFileSync(join(config, ".env"), "utf8").split("\n").filter(l => /^\s*\w+=/.test(l)), configYml: readFileSync(join(config, "config.yml"), "utf8").split("\n").filter(l => l.trim() && !l.trim().startsWith("#")) });
		writeFileSync(join(config, "devices/router1.yml"), `devices:\n  router1:\n    host: 127.0.0.1\n    port: ${port}\n    device_type: mikrotik_routeros\n`);
		await step("inventory, .env as init wrote it", ["run", "router1", "/system/identity/print"]);
		writeFileSync(join(config, ".env"), `NW_USER_DEFAULT=lab\nNW_PASSWORD_DEFAULT=${password}\n`, { mode: 0o600 });
		await step("inventory, .env filled in", ["run", "router1", "/system/identity/print"]);
		await step("config validate", ["config", "validate"]);

		// quickchr's managed key login.
		await chr.setSecureLogin();
		const { ssh } = (await chr.descriptor()).services;
		if (!ssh.available || !ssh.auth.privateKeyPath) throw new Error("no managed key");
		copyFileSync(ssh.auth.privateKeyPath, join(home, ".ssh/lab_key"));
		chmodSync(join(home, ".ssh/lab_key"), 0o600);
		writeFileSync(join(config, "devices/router1.yml"), `devices:\n  router1:\n    host: router1.invalid\n    device_type: mikrotik_routeros\n    user: ${ssh.auth.username}\n`);
		// `.invalid` never resolves (RFC 6761), so this can't reach somebody's real router1.
		await step("key: a name OpenSSH does not know", ["run", "router1", "/system/identity/print"]);
		writeFileSync(join(home, ".ssh/config"), `Host router1.invalid\n  HostName 127.0.0.1\n  Port ${port}\n  User ${ssh.auth.username}\n  IdentityFile ~/.ssh/lab_key\n`, { mode: 0o600 });
		await step("key: named in ~/.ssh/config", ["run", "router1", "/system/identity/print"]);
		writeFileSync(join(config, ".env"), "");
		await step("key: ~/.ssh/config and no password anywhere", ["run", "router1", "/system/identity/print"]);
		writeFileSync(join(config, "devices/router1.yml"), "devices:\n  router1:\n    host: router1.invalid\n    device_type: mikrotik_routeros\n");
		await step("key: the user only in ~/.ssh/config", ["run", "router1", "/system/identity/print"]);
		record("router", { log: (await chr.exec(`/log/print where message~"ssh"`)).output.trim().split("\n").slice(-6) });
	} finally {
		await lab.close();
	}
});
