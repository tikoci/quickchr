#!/usr/bin/env bun
/**
 * The control-plane tables (#442, #443): for each switch fault in examples/mlag's run records,
 * both streams' gaps and when the pair's MLAG state left "connected".
 *
 *   bun run test/lab/mlag-sweep/control-plane.ts <runs dir>
 *
 * Reads every `*.json` run record under the directory (single pair only) and prints markdown:
 * one row per run and step, then a summary per build, variant and step. Records from before
 * the lab read the MLAG state (no `observed.mlag`) are skipped.
 *
 * Columns, times in s from the fault's start:
 * - "through": the step's own stream, aimed through the primary; "around": the second stream,
 *   aimed through the secondary. Each is the longest gap, with the switches its pings and replies
 *   went out and back through (s1, s2), from the path probe before the fault.
 * - "left connected": the first MLAG state reading at or after the fault that was not
 *   "connected", and which switch gave it. "traffic back": the end of the through stream's
 *   longest gap. EdPa's check (274744 #67) is whether the first came before the second.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

type Trace = { changes: [number, string, string | null][]; firstNotConnectedMs: number | null; lastState: string | null };
interface Verdict {
	/** Absent in records from before it existed. */
	connectedAtFault?: boolean;
	trafficBackMs: number | null;
	noticedMs: number | null;
	noticedBy: string | null;
	noticedState: string | null;
	noticedBeforeTrafficBack: boolean | null;
	connectedAtEnd: boolean;
}
interface Step {
	name: string;
	longestGapMs: number;
	recovered: boolean;
	path: { txSwitch?: string; rxSwitch?: string } | null;
	second?: { label: string; path: { txSwitch: string; rxSwitch: string } | null; longestGapMs: number; recovered: boolean; inconclusive: string | null; error: string | null };
	observed?: { mlag?: Record<string, Trace>; mlagVerdict?: Verdict; portsDownAfterMs?: number; portsUpAfterMs?: number };
}
interface Run {
	outcome: string;
	routeros: string | null;
	options: { twoPair?: boolean; lacpStrict: boolean; noLacpFallback: boolean; mlagInitDelaySeconds: number | null };
	bridges?: Record<string, Record<string, string>>;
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
if (!root) throw new Error("usage: control-plane.ts <runs dir>");
const runs = [...walk(root)]
	.map(file => ({ id: relative(root, file), run: JSON.parse(readFileSync(file, "utf8")) as Run }))
	.filter(({ run }) => !run.options.twoPair && run.steps.some(s => s.observed?.mlag));

const build = (r: Run) => r.routeros?.split(" ")[0] ?? "?";
const variant = (r: Run) => [
	r.options.lacpStrict ? "--lacp-strict" : "",
	r.options.noLacpFallback ? "--no-lacp-fallback" : "",
	r.options.mlagInitDelaySeconds !== null ? `--mlag-init-delay ${r.options.mlagInitDelaySeconds / 60}m` : "",
].filter(Boolean).join(" ") || "defaults";
const sec = (ms: number | null | undefined) => ms === null || ms === undefined ? "–" : (ms / 1000).toFixed(1);
const short = (role: string | undefined) => role?.replace("switch", "s") ?? "?";
const way = (p: { txSwitch?: string | undefined; rxSwitch?: string | undefined } | null | undefined) => p?.txSwitch ? `${short(p.txSwitch)}/${short(p.rxSwitch)}` : "?";
const fallback = (r: Run) => [...new Set(Object.values(r.bridges ?? {}).map(b => b["mlag-lacp-fallback"] ?? "?"))].join("/") || "?";

console.log("| Run | Build | Variant (fallback) | Step | Through: gap (path) | Around: gap (path) | Left connected | Traffic back | Before? | Connected at end |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
type Key = string;
const summary = new Map<Key, { through: number[]; around: number[]; before: number; after: number; never: number; noGap: number; endOk: number; n: number }>();
for (const { id, run } of runs) {
	for (const step of run.steps) {
		const v = step.observed?.mlagVerdict;
		if (!v) continue;
		const second = step.second;
		const around = second ? `${sec(second.longestGapMs)} (${second.label}, ${way(second.path)})${second.recovered ? "" : " still down"}${second.inconclusive || second.error ? " ?" : ""}` : "–";
		const left = v.connectedAtFault === false ? "apart at the start" : v.noticedMs === null ? "never" : `${sec(v.noticedMs)} ${short(v.noticedBy ?? undefined)} ${v.noticedState}`;
		const before = v.noticedBeforeTrafficBack === null ? "–" : v.noticedBeforeTrafficBack ? "yes" : "**no**";
		const ports = step.observed?.portsDownAfterMs !== undefined ? ` (ports down ${sec(step.observed.portsDownAfterMs)}, up ${sec(step.observed.portsUpAfterMs)})` : "";
		console.log(`| ${id.replace(/\.json$/, "")} | ${build(run)} | ${variant(run)} (${fallback(run)}) | ${step.name}${ports} | ${sec(step.longestGapMs)} (${way(step.path)})${step.recovered ? "" : " still down"} | ${around} | ${left} | ${sec(v.trafficBackMs)} | ${before} | ${v.connectedAtEnd ? "yes" : "**no**"} |`);
		const key = `${build(run)}\t${variant(run)}\t${step.name}`;
		const cell = summary.get(key) ?? { through: [], around: [], before: 0, after: 0, never: 0, noGap: 0, endOk: 0, n: 0 };
		cell.n++;
		cell.through.push(step.longestGapMs);
		if (second) cell.around.push(second.longestGapMs);
		if (v.connectedAtFault === false || v.noticedBeforeTrafficBack === null) cell.noGap++;
		else if (v.noticedBeforeTrafficBack) cell.before++;
		else if (v.noticedMs === null) cell.never++;
		else cell.after++;
		if (v.connectedAtEnd) cell.endOk++;
		summary.set(key, cell);
	}
}

const range = (values: number[]) => {
	if (values.length === 0) return "–";
	const sorted = [...values].sort((a, b) => a - b);
	const median = sorted[Math.floor(sorted.length / 2)] as number;
	const low = sorted[0] as number;
	const high = sorted.at(-1) as number;
	return low === high ? `${sec(median)} n=${values.length}` : `${sec(median)} (${sec(low)}–${sec(high)}) n=${values.length}`;
};
console.log("\n| Build | Variant | Step | Through | Around | Left connected before traffic back / after / never / n.a. (no gap, or apart at the start) | Connected at end |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const [key, c] of [...summary].sort(([a], [b]) => a.localeCompare(b))) {
	const [b, v, s] = key.split("\t");
	console.log(`| ${b} | ${v} | ${s} | ${range(c.through)} | ${range(c.around)} | ${c.before} / ${c.after} / ${c.never} / ${c.noGap} | ${c.endOk}/${c.n} |`);
}
