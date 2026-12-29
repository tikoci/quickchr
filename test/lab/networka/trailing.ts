#!/usr/bin/env bun
/**
 * trailing — what happens to a command that ends in white space, and what else upsets the echo.
 *
 *   bun run test/lab/networka/trailing.ts [--version 7.25.3 | --channel stable] [--runs 3] [--out file.jsonl]
 *                                         [--networka 0.10.1] [--scrapli 2026.12.26]
 *
 * One router with a key login. Each command is run by its own `nw run`; then the bytes of one
 * good and one hanging call are captured; then a command that changes something shows whether the
 * router ran it; then a sequence and a group show what a hang does to the rest.
 */
import { join } from "node:path";
import type { Channel } from "../../../src/index.ts";
import { argument, Lab, reason, recorder, withRouters, type Run } from "./nw.ts";

const record = recorder();
const runs = Number(argument("runs", "3"));
const version = argument("version", "");
const target = version ? { version } : { channel: argument("channel", "stable") as Channel };
const scrapli = argument("scrapli", "");
const TIMEOUT = 8;

const ID = "/system/identity/print";
const COMMANDS: [label: string, command: string][] = [
	["plain", ID],
	["ends in ;", `${ID};`],
	["starts with a space", ` ${ID}`],
	["ends in a space", `${ID} `],
	["ends in '; '", `${ID}; `],
	["ends in 5 spaces", `${ID}     `],
	["ends in a tab", `${ID}\t`],
	["ends in a newline", `${ID}\n`],
	["ends in CR", `${ID}\r`],
	["ends in space + newline", `${ID} \n`],
	["only a space", " "],
	["empty", ""],
	["two lines", `${ID}\n:put "second line"`],
	["tab inside", `:put\t"tab inside"`],
	["double space inside", `:put  "a  b"`],
	["600 characters, wraps", `:put "${"x".repeat(593)}"`],
	["600 characters, wraps, ends in a space", `:put "${"x".repeat(592)}" `],
	["1200 characters with spaces", `:put "${"word ".repeat(238)}end"`],
	["non-ASCII", `:put "Zürich ☂"`],
	["question mark in quotes", `:put "what?"`],
	["escaped question mark in quotes", `:put "what\\?"`],
	["question mark at the end", "/system/identity/print ?"],
	["dollar and escapes", `:put "a\\$b\\tc\\"d"`],
];

/** What `nw run` printed as the router's reply. */
const reply = (run: Run) => run.stdout.replace(/\n$/, "");

await withRouters([{ role: "trailing", ...target }, { role: "trailing2", ...target }], async ([chr, other]) => {
	if (!chr || !other) throw new Error("two routers expected");
	const lab = await Lab.open({ commandTimeout: TIMEOUT, networka: argument("networka", "") || undefined, scrapli: scrapli || undefined });
	try {
		await lab.inventory([{ name: "r1", chr, auth: "key" }, { name: "r2", chr: other, auth: "key" }], { both: ["r1", "r2"] });
		const { version: routeros } = (await chr.rest("/system/resource")) as { version: string };
		const versions = (await lab.spawn(["uv", "pip", "freeze", "--python", join(lab.dir, "venv")])).stdout.split("\n").filter(l => /^(networka|scrapli)==/.test(l));
		record("setup", { routeros, versions, python: (await lab.spawn([lab.python, "--version"])).stdout.trim(), commandTimeout: TIMEOUT });

		// Three at a time: a hang costs the whole command_timeout.
		const only = argument("only", "");
		const queue = only === "rest" ? [] : COMMANDS.flatMap(([label, command]) => Array.from({ length: runs }, () => ({ label, command })));
		const results = new Map<string, Run[]>();
		await Promise.all([0, 1, 2].map(async () => {
			for (let job = queue.shift(); job; job = queue.shift()) {
				const run = await lab.nw(["run", "r1", job.command, "-o", "raw"]);
				results.set(job.label, [...(results.get(job.label) ?? []), run]);
			}
		}));
		for (const [label, command] of COMMANDS) {
			const all = results.get(label) ?? [];
			if (!all.length) continue;
			record("command", {
				label,
				command: command.length > 80 ? `${command.slice(0, 40)}… (${command.length})` : command,
				exits: all.map(r => r.exit),
				seconds: all.map(r => Number(r.seconds.toFixed(1))),
				replies: [...new Set(all.map(r => reply(r).length > 160 ? `${reply(r).slice(0, 80)}…${reply(r).slice(-30)} (${reply(r).length})` : reply(r)))],
				stderr: [...new Set(all.map(r => r.stderr.trim().slice(0, 200)))].filter(Boolean),
			});
		}

		// The failures in the other output modes: which words do they print?
		for (const command of [`${ID} `, `:put "Zürich"`, `${ID} ?`]) {
			for (const mode of ["default", "json"]) {
				const shown = await lab.nw(["run", "r1", command, "-o", mode]);
				record("other-modes", { command, mode, exit: shown.exit, seconds: Number(shown.seconds.toFixed(1)), text: mode === "json" ? shown.stdout.trim() : reason(shown) });
			}
		}

		// The bytes.
		for (const command of [ID, `${ID} `, `${ID}\n`, `${ID}\n:put "second line"`, `:put\t"tab inside"`, `:put "Zürich"`, `${ID} ?`, `:put "${"x".repeat(593)}"`]) {
			const { run, bytes } = await lab.tapped(["run", "r1", command, "-o", "raw"], command.slice(0, 5));
			record("bytes", { command: command.slice(0, 40), exit: run.exit, bytes: bytes.slice(0, 10) });
		}

		// Does the router run it anyway?
		const identity = async (c = chr) => ((await c.rest("/system/identity")) as { name: string }).name;
		for (const [label, end] of [["no space", ""], ["space", " "], ["'; '", "; "]] as const) {
			await chr.exec("/system/identity/set name=before");
			const run = await lab.nw(["run", "r1", `/system/identity/set name=after${end}`, "-o", "raw"]);
			const now = await identity();
			await Bun.sleep(3000);
			record("applied", { label, exit: run.exit, identity: now, identity3sLater: await identity(), history: (await chr.exec(`/log/print where message~"identity"`)).output.trim().split("\n").slice(-2) });
		}

		// A sequence: the hang is its second command.
		lab.sequences({ hangs: [":put one", ":put two ", ":put three"], fine: [":put one", ":put two", ":put three"] });
		for (const [name, targetName, mode] of [["fine", "r1", "raw"], ["hangs", "r1", "raw"], ["hangs", "r1", "json"], ["hangs", "both", "json"]] as const) {
			const run = await lab.nw(["run", targetName, name, "-o", mode]);
			record("sequence", { name, target: targetName, mode, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), stdout: run.stdout.trim().split("\n"), stderr: run.stderr.trim() });
		}
		// A group: one session per device, in parallel.
		const group = await lab.nw(["run", "both", `${ID} `, "-o", "json"]);
		record("group", { exit: group.exit, seconds: Number(group.seconds.toFixed(1)), stdout: group.stdout.trim().split("\n") });
		// And the next call after a hang.
		const next = await lab.nw(["run", "r1", ID, "-o", "raw"]);
		record("next-call", { exit: next.exit, seconds: Number(next.seconds.toFixed(1)), stdout: next.stdout.trim() });
	} finally {
		await lab.close();
	}
});
