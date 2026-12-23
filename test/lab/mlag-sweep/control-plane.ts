#!/usr/bin/env bun
/**
 * The control-plane tables (#442, #443): for each switch fault in examples/mlag's run records,
 * both streams' gaps and when the pair's MLAG state left "connected".
 *
 *   bun run test/lab/mlag-sweep/control-plane.ts <runs dir>
 *
 * Reads every `*.json` under the directory that is an examples/mlag single-pair run record
 * with MLAG traces (`observed.mlag`); anything else (two-pair records, other probes' records,
 * runs from before #442) is skipped and counted. Prints markdown: one row per run and step,
 * then a summary per build, variant and step.
 *
 * Columns, times in s from the fault's start:
 * - "through": the step's own stream, aimed through switch1; "around": the second stream, aimed
 *   through switch2. Each is the longest gap, with the switches its pings and replies went out
 *   and back through (s1/s2) at the path probe before the step. A path older than 20 s at the
 *   fault (power back keeps the power cut's) is marked "(old path)".
 * - "left connected": the first MLAG reading at or after the fault that was not "connected",
 *   and which switch gave it. "traffic back": the end of the through stream's longest gap.
 *   EdPa's check (274744 #67) is whether the first came before the second. A "no" rests on the
 *   switches read throughout (the rebooting, paused or powered-off one can't answer): the row
 *   names them when that is not every switch, and the summary counts those in parentheses.
 *   Restore steps (peer link back, power back) start with the pair apart: the check is n.a.
 *
 * The summary counts only steps that were measured (neither inconclusive nor failed): a failed
 * step's row is printed, marked, but adds nothing. A gap counts only when it measures what its
 * column claims: a stream that ran through (or around) switch1 both ways at a path probe made
 * for this step (not kept from before an earlier fault, `pathsFrom`) and at most 20 s before
 * it, and a second stream that wasn't itself inconclusive.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

interface Verdict {
	connectedAtFault: boolean | null;
	trafficBackMs: number | null;
	noticedMs: number | null;
	noticedBy: string | null;
	noticedState: string | null;
	noticedBeforeTrafficBack: boolean | null;
	unknown?: string | null;
	connectedAtEnd: boolean | null;
	/** The switches read throughout; a "no" rests on these alone (the others were rebooting, paused or off). */
	readThroughout?: string[];
	/** A step that undoes a fault: the before-traffic check doesn't apply (absent in older records). */
	restore?: boolean;
}
interface Path { txSwitch?: string; rxSwitch?: string; ageMs?: number; error?: string }
interface Step {
	name: string;
	longestGapMs: number;
	recovered: boolean;
	/** Older records: a step that had to recover, didn't, and kept `error: null`. */
	mustRecover?: boolean;
	inconclusive: string | null;
	error: string | null;
	path: Path | null;
	pathsFrom?: string;
	second?: { label: string; path: Path | null; longestGapMs: number; recovered: boolean; inconclusive: string | null; error: string | null };
	observed?: { mlag?: unknown; mlagVerdict?: Verdict; portsDownAfterMs?: number; portsUpAfterMs?: number; failedAfter?: string };
	settled?: boolean | null;
}
interface Run {
	example: string;
	outcome: string;
	routeros: string | null;
	options: { twoPair?: boolean; lacpStrict: boolean; lacpFallback?: boolean; noLacpFallback: boolean; mlagInitDelaySeconds: number | null };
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

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const numberOrNull = (v: unknown) => v === null || isNumber(v);
const stringOrNull = (v: unknown) => v === null || typeof v === "string";
const isPath = (v: unknown) => v === null || v === undefined || isObject(v);
function isVerdict(v: unknown): v is Verdict {
	return isObject(v) && (v.connectedAtFault === null || typeof v.connectedAtFault === "boolean") && numberOrNull(v.trafficBackMs) && numberOrNull(v.noticedMs)
		&& stringOrNull(v.noticedBy) && stringOrNull(v.noticedState) && (v.noticedBeforeTrafficBack === null || typeof v.noticedBeforeTrafficBack === "boolean")
		&& (v.connectedAtEnd === null || typeof v.connectedAtEnd === "boolean");
}
/** A step with the fields this script reads, and a verdict. */
function isStep(v: unknown): v is Step {
	if (!isObject(v) || typeof v.name !== "string" || !isNumber(v.longestGapMs) || typeof v.recovered !== "boolean" || !isPath(v.path)) return false;
	const second = v.second;
	if (second !== undefined && !(isObject(second) && typeof second.label === "string" && isNumber(second.longestGapMs)
		&& typeof second.recovered === "boolean" && isPath(second.path))) return false;
	return isObject(v.observed) && isVerdict(v.observed.mlagVerdict);
}
/** An examples/mlag single-pair run record with at least one step carrying MLAG traces. */
function usable(value: unknown): value is Run {
	if (!isObject(value) || value.example !== "mlag" || !isObject(value.options) || value.options.twoPair || !Array.isArray(value.steps)) return false;
	return value.steps.some(isStep);
}

const root = process.argv[2];
if (!root) throw new Error("usage: control-plane.ts <runs dir>");
let skipped = 0;
const runs: { id: string; run: Run }[] = [];
for (const file of walk(root)) {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		skipped++;
		continue;
	}
	if (usable(value)) runs.push({ id: relative(root, file).replace(/\.json$/, ""), run: value });
	else skipped++;
}

const FRESH_MS = 20_000;
const build = (r: Run) => r.routeros?.split(" ")[0] ?? "?";
const variant = (r: Run) => [
	r.options.lacpStrict ? "--lacp-strict" : "",
	r.options.lacpFallback ? "--lacp-fallback" : "",
	r.options.noLacpFallback ? "--no-lacp-fallback" : "",
	r.options.mlagInitDelaySeconds !== null ? `--mlag-init-delay ${r.options.mlagInitDelaySeconds / 60}m` : "",
].filter(Boolean).join(" ") || "defaults";
const sec = (ms: number | null | undefined) => ms === null || ms === undefined ? "–" : (ms / 1000).toFixed(1);
const short = (role: string | null | undefined) => role?.replace("switch", "s") ?? "?";
const way = (p: Path | null | undefined) => p?.txSwitch ? `${short(p.txSwitch)}/${short(p.rxSwitch)}` : "path ?";
const fresh = (p: Path | null | undefined) => p?.ageMs !== undefined && p.ageMs <= FRESH_MS;
/** Both ways through `role`, at a fresh probe. */
const via = (p: Path | null | undefined, role: string) => fresh(p) && p?.txSwitch === role && p.rxSwitch === role;
const fallback = (r: Run) => [...new Set(Object.values(r.bridges ?? {}).map(b => b["mlag-lacp-fallback"] ?? "?"))].join("/") || "?";

console.log("| Run | Build | Variant (fallback) | Step | Through: gap (path) | Around: gap (source, path) | Left connected | Traffic back | Before? | Connected at end |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
interface Cell { through: number[]; around: number[]; before: number; after: number; never: number; unknown: number; na: number; partial: number; endOk: number; endUnknown: number; n: number }
const summary = new Map<string, Cell>();
let unformatted = 0;
for (const { id, run } of runs) {
	for (const step of run.steps) {
		if (!isStep(step)) continue;
		// A record this script can't format (a field of an unexpected type) is counted, not fatal.
		try {
			const v = step.observed?.mlagVerdict as Verdict;
			const bad = step.inconclusive || step.error ? " (not measured)" : step.observed?.failedAfter ? ` (failed: ${step.observed.failedAfter})`
				: step.settled === false ? " (lab not whole after)"
				: !step.recovered && step.mustRecover !== false ? " (failed: still down at the end)" : "";
			const old = (p: Path | null | undefined) => p && step.pathsFrom ? " (path from before)" : p && !fresh(p) ? " (old path)" : "";
			const second = step.second;
			const secondBad = second && (second.inconclusive || second.error) ? " (not measured)" : "";
			const around = second ? `${sec(second.longestGapMs)} (${second.label}, ${way(second.path)})${old(second.path)}${second.recovered ? "" : " still down"}${secondBad}` : "–";
			const left = v.restore ? "restore step" : v.connectedAtFault === null ? "unknown at the start" : !v.connectedAtFault ? "apart at the start" : v.noticedMs === null ? "never" : `${sec(v.noticedMs)} ${short(v.noticedBy)} ${v.noticedState}`;
			// A "no" rests on the switches read throughout: name them when that isn't all of them.
			const readers = v.readThroughout ?? [];
			const partial = v.noticedBeforeTrafficBack === false && readers.length > 0 && readers.length < Object.keys(isObject(step.observed?.mlag) ? step.observed.mlag : {}).length;
			const before = v.noticedBeforeTrafficBack === null ? (v.unknown ? "unknown" : "–") : v.noticedBeforeTrafficBack ? "yes" : `**no**${partial ? ` (read: ${readers.map(short).join(", ")})` : ""}`;
			const end = v.connectedAtEnd === null || v.connectedAtEnd === undefined ? "unknown" : v.connectedAtEnd ? "yes" : "**no**";
			const ports = step.observed?.portsDownAfterMs !== undefined ? ` (ports down ${sec(step.observed.portsDownAfterMs)}, up ${sec(step.observed.portsUpAfterMs)})` : "";
			console.log(`| ${id} | ${build(run)} | ${variant(run)} (${fallback(run)}) | ${step.name}${ports} | ${sec(step.longestGapMs)} (${way(step.path)})${old(step.path)}${step.recovered ? "" : " still down"}${bad} | ${around} | ${left} | ${sec(v.trafficBackMs)} | ${before} | ${end} |`);
	
			// A failed or inconclusive step adds nothing: neither stream nor the verdict measured it.
			if (bad) continue;
			const key = `${build(run)}\t${variant(run)}\t${step.name}`;
			const cell = summary.get(key) ?? { through: [], around: [], before: 0, after: 0, never: 0, unknown: 0, na: 0, partial: 0, endOk: 0, endUnknown: 0, n: 0 };
			cell.n++;
			// Records from before pathsFrom existed: power back always kept the power cut's paths.
			const ownPaths = !step.pathsFrom && !step.name.startsWith("power back");
			if (ownPaths && via(step.path, "switch1")) cell.through.push(step.longestGapMs);
			if (ownPaths && second && !secondBad && via(second.path, "switch2")) cell.around.push(second.longestGapMs);
			if (v.noticedBeforeTrafficBack === true) cell.before++;
			else if (v.noticedBeforeTrafficBack === false) {
				if (v.noticedMs === null) cell.never++;
				else cell.after++;
				if (partial) cell.partial++;
			}
			else if (v.unknown) cell.unknown++;
			else cell.na++;
			if (v.connectedAtEnd === null) cell.endUnknown++;
			else if (v.connectedAtEnd) cell.endOk++;
			summary.set(key, cell);
		} catch {
			unformatted++;
		}
	}
}

const range = (values: number[]) => {
	if (values.length === 0) return "–";
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const median = sorted.length % 2 ? sorted[mid] as number : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
	const low = sorted[0] as number;
	const high = sorted.at(-1) as number;
	return low === high ? `${sec(median)} n=${values.length}` : `${sec(median)} (${sec(low)}–${sec(high)}) n=${values.length}`;
};
console.log("\n| Build | Variant | Step | Through switch1 | Around it | Left connected: before traffic back / after / never / unknown / n.a. (after or never on some switches' readings alone) | Connected at end (unknown) |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const [key, c] of [...summary].sort(([a], [b]) => a.localeCompare(b))) {
	const [b, v, s] = key.split("\t");
	console.log(`| ${b} | ${v} | ${s} | ${range(c.through)} | ${range(c.around)} | ${c.before} / ${c.after} / ${c.never} / ${c.unknown} / ${c.na}${c.partial ? ` (${c.partial})` : ""} | ${c.endOk}/${c.n}${c.endUnknown ? ` (${c.endUnknown})` : ""} |`);
}
console.log(`\n${runs.length} run records read; ${skipped} other JSON files skipped (two-pair, other probes, or no MLAG traces)${unformatted ? `; ${unformatted} steps with fields of an unexpected type skipped` : ""}.`);
