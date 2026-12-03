#!/usr/bin/env bun
/**
 * The two-pair tables in ../REPORT.md, from `examples/mlag --two-pair --json` run records (#345).
 *
 *   bun run test/lab/mlag-sweep/two-pair/analyze.ts test/lab/mlag-sweep/two-pair/runs
 *
 * Reads every `<run-id>/<build>.json` under the directory and prints markdown. Cells are
 * "median (min–max) n"; `k*` counts runs still down when the step ended, `k†` runs whose lab
 * was not whole at the step's 4 min deadline.
 *
 * Every fault is on pair A, and the lab aims the stream through the faulted switch first (from
 * host1's bond or from its second source), so both directions cross the inter-pair leg at that
 * switch. A step whose stream did not cross it is counted apart.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

interface Legs { [role: string]: { to: string; out: [number, number | null][]; outSeconds: number | null; unreadableSeconds: number; partners: string[] } }
interface Step {
	name: string;
	longestGapMs: number;
	recovered: boolean;
	settled?: boolean | null;
	path: { txSwitch?: string; rxSwitch?: string } | null;
	observed?: { legs?: Legs };
}
interface Run {
	outcome: string;
	routeros: string | null;
	options: { twoPair?: boolean; lacpStrict: boolean; mlagInitDelaySeconds: number | null };
	steps: Step[];
}

function* walk(dir: string): Generator<string> {
	for (const entry of readdirSync(dir).sort()) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) yield* walk(path);
		else if (entry.endsWith(".json")) yield path;
	}
}

const root = process.argv[2];
if (!root) throw new Error("usage: analyze.ts <runs dir>");
const runs = [...walk(root)].map(file => ({ id: relative(root, file).split(sep)[0] ?? "?", run: JSON.parse(readFileSync(file, "utf8")) as Run }))
	.filter(l => l.run.options.twoPair);

const build = (r: Run) => r.routeros?.split(" ")[0] ?? "?";
const variant = (r: Run) => [
	r.options.lacpStrict ? "--lacp-strict" : "",
	r.options.mlagInitDelaySeconds !== null ? `--mlag-init-delay ${r.options.mlagInitDelaySeconds / 60}m` : "",
].filter(Boolean).join(" ") || "defaults";
const sec = (ms: number) => (ms / 1000).toFixed(1);

function cell(values: number[], marks = ""): string {
	if (values.length === 0) return "—";
	const sorted = [...values].sort((a, b) => a - b);
	const mid = sorted.length / 2;
	const median = sorted.length % 2 ? sorted[Math.floor(mid)] as number : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
	const range = sorted.length > 1 ? ` (${sec(sorted[0] as number)}–${sec(sorted.at(-1) as number)})` : "";
	return `${sec(median)}${range} n=${values.length}${marks}`;
}

const STEPS: [prefix: string, label: string, faulted: string][] = [
	["hung primary", "hung primary (20 s)", "switch-a1"],
	["reboot of pair A's primary", "reboot of the primary", "switch-a1"],
	["power loss on pair A's primary", "power loss on the primary", "switch-a1"],
	["power back on pair A's primary", "power back on the primary", "switch-a1"],
	["reboot of pair A's secondary", "reboot of the secondary", "switch-a2"],
];
/** The far pair's end of the leg at the faulted switch, and that switch's own end. */
const FAR: Record<string, string> = { "switch-a1": "switch-b1", "switch-a2": "switch-b2" };

const groups = new Map<string, Run[]>();
for (const { run } of runs) {
	const key = `${variant(run)}|${build(run)}`;
	groups.set(key, [...(groups.get(key) ?? []), run]);
}
const keys = [...groups.keys()].sort();

console.log(`## Runs\n\n| variant | build | runs | outcome |\n| --- | --- | --- | --- |`);
for (const key of keys) {
	const [v, b] = key.split("|");
	const rs = groups.get(key) ?? [];
	const outcomes = [...new Set(rs.map(r => r.outcome))].join(", ");
	console.log(`| ${v} | ${b} | ${rs.length} | ${outcomes} |`);
}

const table = (title: string, value: (s: Step, faulted: string) => { ms: number | null; mark?: string } | null) => {
	console.log(`\n## ${title}\n\n| variant | build | ${STEPS.map(s => s[1]).join(" | ")} |\n| --- | --- | ${STEPS.map(() => "---").join(" | ")} |`);
	for (const key of keys) {
		const [v, b] = key.split("|");
		const cells = STEPS.map(([prefix, , faulted]) => {
			const crossed: number[] = [], other: number[] = [];
			let marks = "";
			for (const run of groups.get(key) ?? []) {
				const s = run.steps.find(x => x.name.startsWith(prefix));
				if (!s) continue;
				const got = value(s, faulted);
				if (!got || got.ms === null) continue;
				const through = s.path?.txSwitch === faulted && s.path?.rxSwitch === faulted;
				(through || prefix.startsWith("power back") ? crossed : other).push(got.ms);
				marks += got.mark ?? "";
			}
			const counted = (ch: string) => [...marks].filter(c => c === ch).length;
			const tail = `${counted("*") ? ` ${counted("*")}*` : ""}${counted("†") ? ` ${counted("†")}†` : ""}`;
			return cell(crossed, tail) + (other.length ? `; not crossed ${cell(other)}` : "");
		});
		console.log(`| ${v} | ${b} | ${cells.join(" | ")} |`);
	}
};

/**
 * Seconds the leg was out during the step. Power back starts with the leg already out from the
 * power cut, so it counts from the reset to the leg's return instead: the end of the interval
 * that was open at the start.
 */
function legValue(s: Step, leg: Legs[string]): { ms: number; mark: string } {
	const open = leg.out.some(([, end]) => end === null) ? "*" : "";
	if (s.name.startsWith("power back")) {
		const first = leg.out.find(([start]) => start <= 0);
		if (first) return { ms: Math.max(0, first[1] ?? 0) * 1000, mark: open };
	}
	return { ms: (leg.outSeconds ?? 0) * 1000, mark: open };
}

table("Longest gap in host1's stream, s (stream through the faulted switch)", s => ({
	ms: s.longestGapMs,
	mark: `${s.recovered ? "" : "*"}${s.settled === false ? "†" : ""}`,
}));
table("The far pair's leg out of its inter-pair bond, s (switch-b1 for primary faults, switch-b2 for the secondary)", (s, faulted) => {
	const leg = s.observed?.legs?.[FAR[faulted] as string];
	return leg ? legValue(s, leg) : null;
});
table("The faulted switch's own leg out of its inter-pair bond, s (while readable)", (s, faulted) => {
	const leg = s.observed?.legs?.[faulted];
	return leg ? legValue(s, leg) : null;
});
console.log("\n`*` in the leg tables: still out when the step ended. Power back counts from the reset to the leg's return (the leg was already out since the power cut).");
