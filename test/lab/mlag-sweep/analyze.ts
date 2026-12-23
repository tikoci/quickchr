#!/usr/bin/env bun
/**
 * The tables in REPORT.md, from the MLAG sweep's run records (examples/mlag --json, #380).
 *
 *   bun run test/lab/mlag-sweep/analyze.ts test/lab/mlag-sweep/runs
 *   bun run test/lab/mlag-sweep/analyze.ts test/lab/mlag-sweep/rc1/runs single   # the 7.26rc1 runs (#431)
 *
 * Reads `runs/sweep/<run-id>/<build>.json` (the 15 sweep dispatches) and
 * `runs/verification/*.json` (the runs that verified PR #385 before the sweep), and prints
 * markdown. A second argument names another directory to read in place of `sweep/`. Cells are "median (min–max) n"; `k*` counts runs still down when the step ended.
 *
 * The stream's path is fixed per run (host1's LACP hash picks one switch for both directions,
 * and no run in this sweep changed it), so path-dependent steps are split by it: a cable step
 * on the stream's cable or the other one, and a primary fault that the stream crossed or not.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";

interface Step {
	name: string;
	longestGapMs: number;
	recovered: boolean;
	faultMs: number;
	firstReplyAfterFaultMs: number | null;
	readyAfterFaultMs: number | null;
	settled?: boolean | null;
	inconclusive?: string | null;
	path: { txSwitch?: string; rxSwitch?: string } | null;
	observed?: { partnerIds?: string[] };
}
interface Run {
	outcome: string;
	error?: string;
	routeros: string | null;
	options: { twoPair?: boolean; lacpStrict: boolean; lacpFallback?: boolean; noLacpFallback: boolean; mlagInitDelaySeconds: number | null };
	steps: Step[];
}
interface Loaded { id: string; group: "sweep" | "verification"; run: Run }

function* walk(dir: string): Generator<string> {
	for (const entry of readdirSync(dir).sort()) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) yield* walk(path);
		else if (entry.endsWith(".json")) yield path;
	}
}

const root = process.argv[2];
if (!root) throw new Error("usage: analyze.ts <runs dir> [sweep dir name]");
const sweepDir = process.argv[3] ?? "sweep";
// Only runs/sweep and runs/verification: runs/ also holds other probes' records (lacp-system-id/).
const all: Loaded[] = (["sweep", "verification"] as const).flatMap(group => {
	const dir = join(root, group === "sweep" ? sweepDir : group);
	return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? [...walk(dir)].map(file => ({
		id: group === "sweep" ? (relative(dir, file).split(sep)[0] ?? "?") : basename(file, ".json"),
		group,
		run: JSON.parse(readFileSync(file, "utf8")) as Run,
	})) : [];
});
// The tables here are the single pair's (switch1/switch2 paths); two-pair records have their own analyzer.
const twoPair = all.filter(l => l.run.options.twoPair);
if (twoPair.length > 0) {
	throw new Error(`${twoPair.length} two-pair record(s) under ${root} (${twoPair[0]?.id}, ...): use two-pair/analyze.ts for those`);
}
const sweep = all.filter(l => l.group === "sweep");

const BUILDS = ["7.24.7", "7.25.2", "7.26beta7", "7.26beta8", "7.26rc1", "7.26rc2", "7.26rc4"];
const build = (r: Run) => r.routeros?.split(" ")[0] ?? "?";
const variant = (r: Run) => [
	r.options.lacpStrict ? "--lacp-strict" : "",
	r.options.lacpFallback ? "--lacp-fallback" : "",
	r.options.noLacpFallback ? "--no-lacp-fallback" : "",
	r.options.mlagInitDelaySeconds !== null ? `--mlag-init-delay ${r.options.mlagInitDelaySeconds / 60}m` : "",
].filter(Boolean).join(" ") || "defaults";
const step = (r: Run, prefix: string) => r.steps.find(s => s.name.startsWith(prefix));
/** The switch the stream used: fixed per run, from the first path probe. */
const pathOf = (r: Run) => r.steps.find(s => s.path?.txSwitch)?.path?.txSwitch;
const sec = (ms: number) => (ms / 1000).toFixed(1);

type Value = { ms: number; down: boolean };
function cell(values: Value[]): string {
	if (values.length === 0) return "—";
	const sorted = values.map(v => v.ms).sort((a, b) => a - b);
	const mid = sorted.length / 2;
	const median = sorted.length % 2 ? sorted[Math.floor(mid)] as number : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
	const range = sorted.length > 1 ? ` (${sec(sorted[0] as number)}–${sec(sorted.at(-1) as number)})` : "";
	const down = values.filter(v => v.down).length;
	return `${sec(median)}${range} n=${values.length}${down ? ` ${down}*` : ""}`;
}
const gap = (s: Step | undefined): Value[] => s ? [{ ms: s.longestGapMs, down: !s.recovered }] : [];

/** Did the reboot step end with the lab whole? Older records (before `settled`) infer it. */
function rebootSettled(r: Run): boolean | undefined {
	const s = step(r, "reboot");
	if (!s) return r.error?.startsWith("reboot of the primary") ? false : undefined;
	if (typeof s.settled === "boolean") return s.settled;
	if (s.inconclusive) return false;
	return s.readyAfterFaultMs !== null;
}

type Row = [string, (r: Run) => Value[]];
const primaryRows = (label: string, prefix: string, settledOnly = false): Row[] => [
	[`${label}, stream crossed it`, r => pathOf(r) === "switch1" && (!settledOnly || rebootSettled(r)) ? gap(step(r, prefix)) : []],
	[`${label}, stream did not`, r => pathOf(r) === "switch2" && (!settledOnly || rebootSettled(r)) ? gap(step(r, prefix)) : []],
];
const cableRows = (dir: "down" | "back"): Row[] => [
	[`cable ${dir}, the stream's cable`, r => gap(step(r, `cable host1–${pathOf(r) === "switch1" ? "primary" : "secondary"} ${dir}`))],
	[`cable ${dir}, the other cable`, r => gap(step(r, `cable host1–${pathOf(r) === "switch1" ? "secondary" : "primary"} ${dir}`))],
];
const ROWS: Row[] = [
	...cableRows("down"),
	...cableRows("back"),
	["silent member, switch's end", r => gap(step(r, "silent member, at switch"))],
	["…back", r => gap(step(r, "silent member at switch"))],
	["silent member, host1's end", r => gap(step(r, "silent member, at host1"))],
	["…back", r => gap(step(r, "silent member at host1"))],
	["one-way loss, host1 → switch", r => gap(r.steps.find(s => /^one-way loss, host1 → switch\d$/.test(s.name)))],
	["…cleared", r => gap(r.steps.find(s => /^one-way loss, host1 → switch\d, cleared$/.test(s.name)))],
	["one-way loss, switch → host1", r => gap(r.steps.find(s => /^one-way loss, switch\d → host1$/.test(s.name)))],
	["…cleared", r => gap(r.steps.find(s => /^one-way loss, switch\d → host1, cleared$/.test(s.name)))],
	["peer link down", r => gap(step(r, "peer link down"))],
	["peer link back", r => gap(step(r, "peer link back"))],
	...primaryRows("hung primary (20 s)", "hung primary"),
	...primaryRows("reboot of the primary (lab whole again)", "reboot", true),
	...primaryRows("power loss on the primary", "power loss"),
	...primaryRows("power back on the primary", "power back"),
];

function table(runs: Loaded[], builds: string[], rows: Row[]): void {
	console.log(`| Fault | ${builds.join(" | ")} |`);
	console.log(`| --- | ${builds.map(() => "---").join(" | ")} |`);
	for (const [label, pick] of rows) {
		const cells = builds.map(b => cell(runs.filter(l => build(l.run) === b).flatMap(l => pick(l.run))));
		if (cells.every(c => c === "—")) continue;
		console.log(`| ${label} | ${cells.join(" | ")} |`);
	}
}

const buildsOf = (runs: Loaded[]) => BUILDS.filter(b => runs.some(l => build(l.run) === b));
// The sweep's own variants in the report's order, then any other combination the records hold.
const variants = [...new Set(["defaults", "--lacp-strict", "--no-lacp-fallback", "--mlag-init-delay 1m", "--mlag-init-delay 5m", ...sweep.map(l => variant(l.run)).sort()])];

console.log("## Runs\n");
console.log("| Variant | Build | Runs (stream path) |");
console.log("| --- | --- | --- |");
for (const v of variants) {
	const runs = sweep.filter(l => variant(l.run) === v);
	for (const b of buildsOf(runs)) {
		const these = runs.filter(l => build(l.run) === b);
		console.log(`| ${v} | ${b} | ${these.map(l => `${l.id} (${pathOf(l.run)?.replace("switch", "s") ?? "?"}${l.run.outcome === "passed" ? "" : `, ${l.run.outcome}`})`).join(", ")} |`);
	}
}

console.log("\n## Reboot of the primary: was the lab whole again within 4 min?\n");
console.log("| Build | Sweep: not whole / runs | Verification runs: not whole / runs | Not whole, by stream path (all runs) |");
console.log("| --- | --- | --- | --- |");
for (const b of buildsOf(all)) {
	const count = (runs: Loaded[]) => {
		const known = runs.filter(l => build(l.run) === b && rebootSettled(l.run) !== undefined);
		return { known, bad: known.filter(l => rebootSettled(l.run) === false) };
	};
	const s = count(sweep);
	const v = count(all.filter(l => l.group === "verification"));
	const both = [...s.known, ...v.known];
	const byPath = ["switch1", "switch2"].map(p => {
		const on = both.filter(l => pathOf(l.run) === p);
		return `${p.replace("switch", "s")}: ${on.filter(l => rebootSettled(l.run) === false).length}/${on.length}`;
	}).join(", ");
	console.log(`| ${b} | ${s.bad.length}/${s.known.length} | ${v.bad.length}/${v.known.length} | ${byPath} |`);
}

console.log("\n## Defaults: longest gap, s\n");
const defaults = sweep.filter(l => variant(l.run) === "defaults");
table(defaults, buildsOf(defaults), ROWS);

for (const v of variants.slice(1)) {
	const runs = sweep.filter(l => variant(l.run) === v);
	console.log(`\n## ${v}: longest gap, s\n`);
	table(runs, buildsOf(runs), ROWS);
}

console.log("\n## Partner IDs after power loss on the primary (both hosts against their IDs before it)\n");
console.log("| Variant | changed | unchanged | back to the original after power back |");
console.log("| --- | --- | --- | --- |");
for (const v of variants) {
	const runs = sweep.filter(l => variant(l.run) === v);
	let changed = 0;
	let same = 0;
	let restored = 0;
	for (const { run } of runs) {
		const before = step(run, "silent member at host1")?.observed?.partnerIds;
		const lost = step(run, "power loss")?.observed?.partnerIds;
		const back = step(run, "power back")?.observed?.partnerIds;
		if (!before || !lost || !back) continue;
		if (lost.every((id, i) => id !== before[i])) changed++;
		else if (lost.every((id, i) => id === before[i])) same++;
		if (back.every((id, i) => id === before[i])) restored++;
	}
	console.log(`| ${v} | ${changed} | ${same} | ${restored} of ${changed + same} |`);
}

console.log("\n## Lab whole again after switch1 answered REST, s (reboot) / after its restart returned (power back)\n");
console.log("| Variant | Reboot | Power back | switch1's restart (boot), power back |");
console.log("| --- | --- | --- | --- |");
const after = (s: Step | undefined): Value[] => s && s.readyAfterFaultMs !== null && s.settled !== false ? [{ ms: s.readyAfterFaultMs - s.faultMs, down: false }] : [];
for (const v of variants) {
	const runs = sweep.filter(l => variant(l.run) === v);
	const reboot = runs.flatMap(l => after(step(l.run, "reboot")));
	const back = runs.flatMap(l => after(step(l.run, "power back")));
	const boot = runs.flatMap(l => { const s = step(l.run, "power back"); return s ? [{ ms: s.faultMs, down: false }] : []; });
	console.log(`| ${v} | ${cell(reboot)} | ${cell(back)} | ${cell(boot)} |`);
}
