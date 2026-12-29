#!/usr/bin/env bun
/**
 * scrapli — the trailing white space without Networka, on RouterOS and on a Linux SSH server.
 *
 *   bun run test/lab/networka/scrapli.ts [--version 7.25.3] [--out file.jsonl]
 *
 * Runs scrapli_echo.py with the scrapli Networka pins and with the newest release. The Linux side
 * is an unprivileged sshd on a loopback port, with a key and a plain `bash` prompt of its own.
 */
import { chmodSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { freePort } from "../../../examples/lib.ts";
import { argument, Lab, must, recorder, withRouters } from "./nw.ts";

const record = recorder();
type Case = [command: string, handling: "fuzzy" | "exact" | "ignore", retain: boolean, close: "force" | "clean"];

async function sshd(lab: Lab): Promise<{ port: number; process: Bun.Subprocess }> {
	const port = await freePort();
	const at = (f: string) => join(lab.dir, f);
	await must(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", at("sshd_host")]);
	await must(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", at("sshd_user")]);
	await must(["ssh-add", "-q", at("sshd_user")], lab.env);
	writeFileSync(at("shell"), "#!/bin/sh\nPS1='lab$ ' exec bash --noprofile --norc -i\n");
	chmodSync(at("shell"), 0o755);
	writeFileSync(at("sshd_config"), [
		`Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${at("sshd_host")}`, `AuthorizedKeysFile ${at("sshd_user")}.pub`,
		"PidFile none", "StrictModes no", "UsePAM no", "PasswordAuthentication no", `ForceCommand ${at("shell")}`, "",
	].join("\n"));
	const process = Bun.spawn(["/usr/bin/sshd", "-D", "-f", at("sshd_config")], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	await Bun.sleep(500);
	return { port, process };
}

await withRouters([{ role: "scrapli", version: argument("version", "7.25.3") }], async ([chr]) => {
	if (!chr) throw new Error("one router expected");
	for (const scrapli of ["2026.11.12", "2026.12.26"]) {
		const lab = await Lab.open({ scrapli });
		const server = await sshd(lab);
		try {
			await lab.inventory([{ name: "r1", chr, auth: "key" }]);
			const { ssh } = (await chr.descriptor()).services;
			if (!ssh.available) throw new Error("no ssh");
			const run = async (host: [string, number, string, string], cases: Case[]) => {
				const p = Bun.spawn([lab.python, join(import.meta.dir, "scrapli_echo.py"), ...host.map(String)], { env: lab.env, stdin: new Blob([JSON.stringify(cases)]), stdout: "pipe", stderr: "pipe" });
				const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
				for (const line of out.trim().split("\n").filter(Boolean)) record("scrapli", { scrapli, on: host[3], ...(JSON.parse(line) as object) });
				if (err.trim()) record("scrapli-stderr", { scrapli, on: host[3], text: lab.redact(err).trim().slice(-600) });
			};
			const id = "/system/identity/print";
			await run([ssh.host, ssh.port, ssh.auth.username, "mikrotik_routeros"], [
				[id, "fuzzy", false, "clean"], [`${id} `, "fuzzy", false, "force"], [`${id} `, "exact", false, "force"], [`${id} `, "ignore", false, "force"],
				[id, "ignore", false, "clean"], [id, "fuzzy", true, "clean"], [`${id}\n`, "fuzzy", false, "clean"],
				[`:put "Zürich"`, "fuzzy", false, "force"], [`:put "Zürich"`, "ignore", false, "force"],
			]);
			// What does a clean close do to the line that never got its Return? It types `quit` after it.
			for (const command of ["/system/identity/set name=typed ", ":put done; /system/identity/set name=semi; "]) {
				await chr.exec("/system/identity/set name=before");
				await run([ssh.host, ssh.port, ssh.auth.username, "mikrotik_routeros"], [[command, "fuzzy", false, "clean"]]);
				await Bun.sleep(1000);
				record("clean-close", { scrapli, command, identity: ((await chr.rest("/system/identity")) as { name: string }).name });
			}
			await run(["127.0.0.1", server.port, userInfo().username, "none"], [["echo hello", "fuzzy", false, "clean"], ["echo hello ", "fuzzy", false, "force"], ["echo hello ", "exact", false, "force"], ["echo hello ", "ignore", false, "force"], ["echo Zürich", "fuzzy", false, "clean"]]);
		} finally {
			server.process.kill();
			await lab.close();
		}
	}
});
