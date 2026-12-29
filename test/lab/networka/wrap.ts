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
import { argument, Lab, recorder, withRouters } from "./nw.ts";

const record = recorder();
const version = argument("version", "7.25.3");
const COLUMNS = 511;
const only = argument("only", "");
const wants = (section: string) => !only || only.split(",").includes(section);

/** The spaces after which the router breaks the line: their positions in the command. */
function spacesAtTheEdge(command: string, prompt: number): number[] {
	const at: number[] = [];
	for (let i = COLUMNS - prompt - 1; i < command.length - 1; i += COLUMNS) if (command[i] === " ") at.push(i);
	return at;
}

await withRouters([{ role: "wrap", version }], async ([chr]) => {
	if (!chr) throw new Error("one router expected");
	const lab = await Lab.open({ commandTimeout: 6 });
	try {
		await lab.inventory([{ name: "r1", chr, auth: "key" }]);
		const { ssh } = (await chr.descriptor()).services;
		if (!ssh.available) throw new Error("no SSH service");
		const promptOf = (identity: string) => `[${ssh.auth.username}@${identity}] > `.length;
		const run = (command: string) => lab.nw(["run", "r1", command, "-o", "raw"]);

		if (wants("rule")) {
			// One space in 600 characters, moved past the edge one column at a time, for two identities.
			for (const identity of ["lab", "lab-1"]) {
				await chr.exec(`/system/identity/set name=${identity}`);
				const edge = COLUMNS - promptOf(identity) - 1;
				for (let shift = -3; shift <= 3; shift++) {
					const body = "x".repeat(edge + shift - 6);
					const command = `:put "${body} ${"y".repeat(600 - body.length - 8)}"`;
					const result = await run(command);
					record("one-space", { version, identity, column: COLUMNS + shift, characters: command.length, predicted: spacesAtTheEdge(command, promptOf(identity)).length ? "hangs" : "works", exit: result.exit, seconds: Number(result.seconds.toFixed(1)) });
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

		// The same hanging command and a long print with other terminal sizes, patched into Networka.
		await chr.exec("/system/identity/set name=lab");
		const edge = COLUMNS - promptOf("lab") - 1;
		const hanging = `:put "${"x".repeat(edge - 6)} ${"y".repeat(100)}"`;
		if (wants("terminal")) await chr.exec(":for i from=1 to=4200 do={ /ip/firewall/address-list/add list=lab address=(10.0.0.0 + $i) }", { timeout: 120_000 });
		const patient = await Lab.open({ commandTimeout: 30 });
		await patient.inventory([{ name: "r1", chr, auth: "key" }]);
		for (const suffix of wants("terminal") ? ["+ct511w4098h", "+ct512w4098h", "+ct4000w4098h", "+ct511w8000h", "+ct4000w8000h"] : []) {
			const code = `import sys\nfrom network_toolkit.transport import scrapli_sync as t\nt._ROUTEROS_SUFFIX = ${JSON.stringify(suffix)}\nfrom network_toolkit.cli import app\nsys.argv[0] = "nw"\nsys.exit(app())`;
			for (const [label, command] of [["space at column 511", hanging], ["print of 4,200 rows", "/ip/firewall/address-list/print"]] as const) {
				const result = await patient.spawn([patient.python, "-c", code, "run", "r1", command, "-o", "raw", "--config", patient.config]);
				record("terminal", { version, suffix, label, exit: result.exit, seconds: Number(result.seconds.toFixed(1)), replyLines: result.stdout.trim().split("\n").length });
			}
		}

		await patient.close();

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
