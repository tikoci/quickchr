#!/usr/bin/env bun
/**
 * The two-pair tables in ../REPORT.md, from `examples/mlag --two-pair --json` run records (#345).
 *
 *   bun run test/lab/mlag-sweep/two-pair/analyze.ts test/lab/mlag-sweep/two-pair/runs
 *
 * Reads every `<run-id>/<build>.json` under the directory and prints markdown. Cells are
 * "median (min–max) n"; `k*` counts runs still down (gap) or still out (legs) when the step
 * ended, `k†` runs whose lab was not whole at the step's 4 min deadline, `k‡` steps that could
 * not be measured (`inconclusive` or `error` in the record), which give no number.
 *
 * Every fault is on pair A, and the lab aims the stream through the faulted switch first, so
 * both directions cross the inter-pair leg at that switch. Each step is classed by its path
 * record: "crossed" when host1's cables and both inter-pair legs put the stream through the
 * faulted switch; "not crossed" when the record says otherwise; "unknown" when a probe failed
 * or the record is stale (older than 60 s: after a broken reboot the path is not probed again).
 * Power back reuses the power cut's path (nothing can be probed while the switch is off).
 *
 * Only the far pair's legs are tabulated: they were readable throughout. The faulted switch's
 * own leg can't be read while it reboots or is paused, so its out time is not measured.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** `out` entries: [start, end or null, what ended it] (the third element since PR #389's review). */
interface Legs { [role: string]: { to: string; out: [number, number | null, string?][]; outSeconds: number | null; unreadableSeconds: number; partners: string[] } }
interface Step {
	name: string;
	longestGapMs: number;
	recovered: boolean;
	settled?: boolean | null;
	/** Set when measure() could not measure the step (a probe gap over 1 s, say): no valid numbers. */
	inconclusive?: string | null;
	error?: string | null;
	path: { txSwitch?: string; rxSwitch?: string; ageMs?: number; error?: string; legs?: { requests?: string; replies?: string; error?: string } } | null;
	observed?: { legs?: Legs };
}
interface Run {
	outcome: string;
	routeros: string | null;
	options: { twoPair?: boolean; lacpStrict: boolean; lacpFallback?: boolean; noLacpFallback?: boolean; mlagInitDelaySeconds: number | null };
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
	r.options.lacpFallback ? "--lacp-fallback" : "",
	r.options.noLacpFallback ? "--no-lacp-fallback" : "",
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
/** The far pair's end of the leg at the faulted switch, and the leg itself. */
const FAR: Record<string, string> = { "switch-a1": "switch-b1", "switch-a2": "switch-b2" };
const LEG: Record<string, string> = { "switch-a1": "ab1", "switch-a2": "ab2" };
const STALE_MS = 60_000;

type Crossing = "crossed" | "not crossed" | "unknown";
function crossing(s: Step, faulted: string): Crossing {
	const p = s.path;
	if (!p || p.error || !p.txSwitch || !p.rxSwitch || !p.legs || p.legs.error || (p.ageMs ?? 0) > STALE_MS) return "unknown";
	const leg = LEG[faulted];
	return p.txSwitch === faulted && p.rxSwitch === faulted && p.legs.requests === leg && p.legs.replies === leg ? "crossed" : "not crossed";
}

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
			const by: Record<Crossing, { values: number[]; marks: string }> = {
				crossed: { values: [], marks: "" }, "not crossed": { values: [], marks: "" }, unknown: { values: [], marks: "" },
			};
			for (const run of groups.get(key) ?? []) {
				// Power back has no path of its own: the power cut's, which aimed at the same switch.
				const s = run.steps.find(x => x.name.startsWith(prefix));
				const pathStep = prefix.startsWith("power back") ? run.steps.find(x => x.name.startsWith("power loss")) : s;
				if (!s || !pathStep) continue;
				const group = by[crossing(pathStep, faulted)];
				// A step measure() could not measure has no numbers to aggregate, only its mark.
				if (s.inconclusive || s.error) {
					group.marks += "‡";
					continue;
				}
				const got = value(s, faulted);
				if (!got) continue;
				if (got.ms !== null) group.values.push(got.ms);
				group.marks += got.mark ?? "";
			}
			const part = ({ values, marks }: { values: number[]; marks: string }) => {
				const counted = (ch: string) => [...marks].filter(c => c === ch).length;
				const tail = ["*", "†", "‡"].map(ch => counted(ch) ? ` ${counted(ch)}${ch}` : "").join("");
				return values.length ? cell(values, tail) : marks ? `—${tail}` : "—";
			};
			const empty = (g: { values: number[]; marks: string }) => g.values.length === 0 && !g.marks;
			return [
				part(by.crossed),
				...(["not crossed", "unknown"] as const).filter(k => !empty(by[k])).map(k => `${k} ${part(by[k])}`),
			].join("; ");
		});
		console.log(`| ${v} | ${b} | ${cells.join(" | ")} |`);
	}
};

/**
 * Seconds the leg was out during the step. Power back starts with the leg already out from the
 * power cut, so it counts from the reset to the leg's return instead: the end of the interval
 * that was open at the start.
 */
function legValue(s: Step, leg: Legs[string]): { ms: number | null; mark: string } {
	const open = leg.out.some(([, end]) => end === null) ? "*" : "";
	if (s.name.startsWith("power back")) {
		const first = leg.out.find(([start]) => start <= 0);
		// Never back by the end of the step, or last read out and then unreadable: no return was
		// observed, so no value. Older two-element entries end only on a reading back in.
		if (first) return first[1] === null || first[2] === "unreadable" ? { ms: null, mark: "*" } : { ms: Math.max(0, first[1]) * 1000, mark: open };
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
console.log("\n`*` in the leg table: still out when the step ended (power loss: the switch is still off). Power back counts from the reset to the leg's return (the leg was already out since the power cut); a leg not back by the end has no value, only its `*`.");
