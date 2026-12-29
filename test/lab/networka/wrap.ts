#!/usr/bin/env bun
/**
 * wrap — a long command hangs when the terminal wraps it right after a space.
 *
 *   bun run test/lab/networka/wrap.ts [--version 7.25.3] [--random 40] [--only rule,terminal,scrapli]
 *                                     [--out file.jsonl]
 *
 * Networka asks RouterOS for a 511-column terminal. The router echoes a longer command over
 * several rows, with a line break after column 511. The prediction tested here: the command hangs
 * if, and only if, one of those breaks follows a space, because libscrapli drops white space
 * before a line break and then waits for an echo with that space in it.
 */
import { join } from "node:path";
import { argument, Lab, parts, promptLength, recorder, spacesAtTheEdge, withRouters } from "./nw.ts";

const record = recorder();
const version = argument("version", "7.25.3");
const wants = parts(["rule", "terminal", "scrapli"]);

await withRouters([{ role: "wrap", version }], async ([chr]) => {
	if (!chr) throw new Error("one router expected");
	const lab = await Lab.open({ commandTimeout: 6 });
	try {
		await lab.inventory([{ name: "r1", chr, auth: "key" }]);
		const { ssh } = (await chr.descriptor()).services;
		if (!ssh.available) throw new Error("no SSH service");
		const promptOf = (identity: string) => promptLength(ssh.auth.username, identity);
		const run = (command: string) => lab.nw(["run", "r1", command, "-o", "raw"]);

		if (wants("rule")) {
			// One space in 600 characters, moved past the edge one column at a time, for two identities.
			for (const identity of ["lab", "lab-1"]) {
				await chr.exec(`/system/identity/set name=${identity}`);
				const edge = 510 - promptOf(identity);
				for (let shift = -3; shift <= 3; shift++) {
					const body = "x".repeat(edge + shift - 6);
					const command = `:put "${body} ${"y".repeat(600 - body.length - 8)}"`;
					const result = await run(command);
					record("one-space", { version, identity, column: 511 + shift, characters: command.length, predicted: spacesAtTheEdge(command, promptOf(identity)).length ? "hangs" : "works", exit: result.exit, seconds: Number(result.seconds.toFixed(1)) });
				}
			}

			// Random text: does the rule predict every result? A small fixed generator, so a rerun is the same.
			await chr.exec("/system/identity/set name=lab");
			let seed = 1;
			const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
			const tally = { works: { exit0: 0, exit1: 0 }, hangs: { exit0: 0, exit1: 0 } };
			for (let i = 0; i < Number(argument("random", "40")); i++) {
				const length = 480 + random(3000);
				let text = "";
				while (text.length < length) text += `${"abcdefghijkl".slice(0, 1 + random(12))} `;
				const command = `:put "${text.trimEnd()}"`;
				const predicted = spacesAtTheEdge(command, promptOf("lab")).length ? "hangs" : "works";
				const { exit } = await run(command);
				tally[predicted][exit === 0 ? "exit0" : "exit1"]++;
				if ((exit === 0) !== (predicted === "works")) record("wrong-prediction", { version, characters: command.length, predicted, exit, edges: spacesAtTheEdge(command, promptOf("lab")) });
			}
			record("random", { version, ...tally });
		}

		// The same hanging command, and prints of several lengths, with other terminal sizes.
		await chr.exec("/system/identity/set name=lab");
		const edge = 510 - promptOf("lab");
		const hanging = `:put "${"x".repeat(edge - 6)} ${"y".repeat(100)}"`;
		if (wants("terminal")) {
			const patient = await Lab.open({ commandTimeout: 60 });
			try {
				await patient.inventory([{ name: "r1", chr, auth: "key" }]);
				const patched = async (suffix: string, label: string, command: string) => {
					const code = `import sys\nfrom network_toolkit.transport import scrapli_sync as t\nt._ROUTEROS_SUFFIX = ${JSON.stringify(suffix)}\nfrom network_toolkit.cli import app\nsys.argv[0] = "nw"\nsys.exit(app())`;
					const result = await patient.spawn([patient.python, "-c", code, "run", "r1", command, "-o", "raw", "--config", patient.config]);
					record("terminal", { version, suffix, label, exit: result.exit, seconds: Number(result.seconds.toFixed(1)), replyLines: result.stdout.trim().split("\n").length, replyBytes: result.stdout.length });
				};
				const SIZES = ["+ct511w4098h", "+ct512w4098h", "+ct4000w4098h", "+ct511w8000h", "+ct4000w8000h"];
				for (const suffix of SIZES) await patched(suffix, "space at column 511", hanging);
				let rows = 0;
				for (const count of [4200, 5000, 7900, 8100]) {
					await chr.exec(`:for i from=${rows + 1} to=${count} do={ /ip/firewall/address-list/add list=lab address=(10.0.0.0 + $i) }`, { timeout: 120_000 });
					rows = count;
					for (const suffix of SIZES) if (suffix.endsWith("w8000h") || count === 4200) await patched(suffix, `print of ${count} rows`, "/ip/firewall/address-list/print");
				}
			} finally {
				await patient.close();
			}
		}

		// scrapli without Networka.
		for (const scrapli of wants("scrapli") ? ["2026.11.12", "2026.12.26"] : []) {
			const alone = await Lab.open({ scrapli });
			try {
				await alone.inventory([{ name: "r1", chr, auth: "key" }]);
				const cases = [["fuzzy", hanging], ["exact", hanging], ["ignore", hanging], ["fuzzy", hanging.replace('"x', '"xx')]].map(([handling, command]) => [command, handling, false, "force"]);
				const p = Bun.spawn([alone.python, join(import.meta.dir, "scrapli_echo.py"), ssh.host, String(ssh.port), ssh.auth.username, "mikrotik_routeros"], { env: alone.env, stdin: new Blob([JSON.stringify(cases)]), stdout: "pipe", stderr: "pipe" });
				const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
				if (err.trim()) record("scrapli-stderr", { scrapli, text: alone.redact(err).trim().slice(-500) });
				for (const line of out.trim().split("\n").filter(Boolean)) {
					const { handling, seconds, error, result, command } = JSON.parse(line) as { handling: string; seconds: number; error?: string; result?: string; command: string };
					record("scrapli", { version, scrapli, handling, predicted: spacesAtTheEdge(command, promptOf("lab")).length ? "hangs" : "works", seconds, error, replyCharacters: result?.length });
				}
			} finally {
				await alone.close();
			}
		}
	} finally {
		await lab.close();
	}
});
