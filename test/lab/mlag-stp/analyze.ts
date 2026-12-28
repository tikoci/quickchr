#!/usr/bin/env bun
/**
 * Tables from the mlag-stp lab's run records (#432).
 *
 *   bun run test/lab/mlag-stp/analyze.ts <runs dir>
 *
 * Reads every run.json below the directory. One row per run and step, then one per lab (mlag or
 * plain), protocol, build, fallback setting and step. Records from before --protocol are RSTP. Times are s from the reboot request (or the first cable pull).
 *
 * - "worst gap": the longest stretch without a reply on any of the four streams. "no traffic"
 *   means no stream sent a single ping: host2 never resolved host1, because the uplink had not
 *   forwarded since the lab was configured.
 * - "uplink blocked": how long the access switch read its uplink as not forwarding, from its
 *   own 250 ms readings (so ±0.25 s), summed over the step. Time it was unreadable (its own
 *   reboot) or had no carrier doesn't count. With MSTP it is the worst of the CIST and the MSTIs. The plain lab has
 *   two uplinks, one of them always blocked: there it is the time neither forwarded.
 * - "wrong root": how long a switch read the wrong bridge as root, from the same readings. With
 *   the pair as root, the access switch reading itself; with the access switch as root, either
 *   MLAG switch reading the pair's own ID (while the access switch reboots or its uplink is
 *   out, that is right, so the row gives the time after it came back too).
 * - "roots the pair sent": the root IDs in the switches' BPDUs: "pair" is the ID both switches
 *   had before the step. With MSTP that covers the MSTIs' roots, which have the CIST root's MAC. "port IDs" are the ones in those BPDUs; more than one means it changed.
 * - "BPDU silence": the longest time neither cable carried a BPDU from the pair (pair as root:
 *   the hello time is 2 s, and the access switch gives a root up after three missed hellos).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Bpdu, Gap } from "./wire.ts";

interface Step {
	name: string; error?: string; seconds: number; settled: boolean;
	reboot?: { resetMs?: number; restMs?: number; portsMs?: Record<string, number> };
	streams: { stream: string; sent: number; gaps: Gap[]; upAtEnd: boolean }[];
	bpduSilence?: number;
	changes: Record<string, { ms: number; value: string }[]>;
	bpdus: Record<string, Bpdu[]>;
}
interface Run { version: string; lab?: "mlag" | "plain"; protocol?: string; root: "pair" | "access"; fallback: string; outcome: string; error: string; ids: Record<string, string>; initial: { uplinkForwards?: boolean; wire?: { bpdus: Record<string, Bpdu[]> } }; steps: Step[] }

const dir = process.argv[2];
if (!dir) throw new Error("usage: analyze.ts <runs dir>");
const files: string[] = [];
const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f === "run.json") files.push(p); } };
walk(dir);
const runs = files.map(f => ({ id: relative(dir, f).replace(/\/run\.json$/, ""), run: JSON.parse(readFileSync(f, "utf8")) as Run }))
	.sort((a, b) => a.id.localeCompare(b.id));
const sec = (ms: number) => (ms / 1000).toFixed(1);

/** Each stretch after the fault in which a reading had a value `test` accepts: [from, to] in ms. */
function spansOf(step: Step, key: string, test: (value: string) => boolean): [number, number][] {
	const list = step.changes[key] ?? [];
	return list.flatMap((c, i): [number, number][] => {
		const to = list[i + 1]?.ms ?? step.seconds * 1000;
		return test(c.value) && to > 0 ? [[Math.max(0, c.ms), to]] : [];
	});
}
/** ms the access switch read no uplink of an instance as forwarding, less the time it could not be read or no uplink had a role (cables out): the worst instance's. */
function blocked(step: Step): number {
	const instances = new Map<string, string[]>();
	for (const key of Object.keys(step.changes)) {
		const uplink = key.match(/^access (?!root$)\S+(?: msti (\d+))?$/);
		if (uplink) instances.set(uplink[1] ?? "", [...instances.get(uplink[1] ?? "") ?? [], key]);
	}
	const unreadable = spansOf(step, "access root", v => v === "unreadable");
	const overlap = (spans: [number, number][], [from, to]: [number, number]) => spans.flatMap(([a, b]): [number, number][] => Math.min(to, b) > Math.max(from, a) ? [[Math.max(from, a), Math.min(to, b)]] : []);
	const length = (spans: [number, number][]) => spans.reduce((sum, [from, to]) => sum + to - from, 0);
	return Math.max(0, ...[...instances.values()].map(keys => {
		const all = (test: (value: string) => boolean) => keys.map(key => spansOf(step, key, test)).reduce((both, spans) => both.flatMap(span => overlap(spans, span)));
		const down = all(v => /forwarding=(false|\?)/.test(v)), noRole = all(v => /^(\?|none|unreadable) /.test(v));
		return length(down) - length(down.flatMap(span => overlap(unreadable, span))) - length(noRole.flatMap(span => overlap(down, span)));
	}));
}
/** Each stretch a switch read `id` as root: [from, to] in ms, from the fault on. */
function readsRoot(step: Step, role: string, id: string | undefined): [number, number][] {
	return spansOf(step, `${role} root`, v => v === id);
}
function wrongRoot(run: Run, step: Step): { ms: number; text: string } {
	const spans = run.root === "pair" ? readsRoot(step, "access", run.ids.access)
		: [...readsRoot(step, "switch1", run.ids.switch1), ...readsRoot(step, "switch2", run.ids.switch1)];
	const merged: [number, number][] = [];
	for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
		const last = merged.at(-1);
		if (last && from <= last[1]) last[1] = Math.max(last[1], to);
		else merged.push([from, to]);
	}
	return { ms: merged.reduce((n, [a, b]) => n + b - a, 0), text: merged.map(([a, b]) => `${sec(a)}–${sec(b)}`).join(", ") || "no" };
}
function wire(run: Run, step: Step) {
	const all = Object.values(step.bpdus).flat().filter(b => b.to >= 0);
	const own = run.ids.access;
	const mine = all.filter(b => b.bridge === own);
	const pair = all.filter(b => b.bridge !== own);
	const macOf = (bridge: string | undefined) => bridge?.split(".")[1];
	const nameOf = (mac: string | undefined) => mac === macOf(run.ids.switch1) ? "pair" : mac === macOf(own) ? "access" : "other";
	return {
		roots: [...new Set(pair.flatMap(b => [b.root === run.ids.switch1 ? "pair" : b.root === own ? "access" : "other", ...(b.mstp?.mstis ?? []).map(m => nameOf(macOf(m.root)))]))],
		bridges: [...new Set(pair.map(b => b.bridge === run.ids.switch1 ? "pair" : "other"))],
		ports: [...new Set(pair.map(b => b.port))],
		agreements: pair.filter(b => b.flags.includes("agreement")).reduce((n, b) => n + b.count, 0),
		proposals: mine.filter(b => b.flags.includes("proposal")).reduce((n, b) => n + b.count, 0),
	};
}
const cells = new Map<string, { gap: string[]; blocked: number[]; wrong: string[]; down: number; other: number; ports: number; agreements: number[]; proposals: number[]; n: number; failed: number }>();
console.log("| Run | Step | Worst gap per stream, s | When (s from the fault) | Uplink blocked, s | Wrong root read | Roots / bridge IDs / port IDs the pair sent | Agreements from the pair | BPDU silence, s | Settled |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const { id, run } of runs) {
	for (const step of run.steps) {
		const w = wire(run, step);
		const longest = step.streams.map(s => s.gaps.reduce<Gap | undefined>((a, g) => !a || g.ms > a.ms ? g : a, undefined));
		const worst = longest.reduce<Gap | undefined>((a, g) => g && (!a || g.ms > a.ms) ? g : a, undefined);
		const down = step.streams.some(s => !s.upAtEnd);
		const silent = step.streams.every(s => s.sent === 0);
		const gapText = silent ? "no traffic" : sec(worst?.ms ?? 0);
		console.log(`| ${id} | ${step.name}${step.error ? ` (failed: ${step.error})` : ""} | ${silent ? "no traffic" : longest.map(g => g ? sec(g.ms) : "0.0").join(" / ")}${down ? " **down at end**" : ""} | ${worst ? `${sec(worst.from)}–${worst.to === null ? "end" : sec(worst.to)}` : "–"} | ${sec(blocked(step))} | ${wrongRoot(run, step).text} | ${w.roots.join("+")} / ${w.bridges.join("+")} / ${w.ports.join(" ")} | ${w.agreements} | ${run.root !== "pair" || run.lab === "plain" ? "–" : step.bpduSilence === undefined ? "?" : sec(step.bpduSilence)} | ${step.settled ? "yes" : "**no**"} |`);
		const key = [run.lab ?? "mlag", run.root, step.name, run.fallback, run.protocol ?? "rstp", run.version].join("\t");
		const c = cells.get(key) ?? { gap: [], blocked: [], wrong: [], down: 0, other: 0, ports: 0, agreements: [], proposals: [], n: 0, failed: 0 };
		cells.set(key, c);
		if (step.error) { c.failed++; continue; }
		c.n++;
		c.gap.push(gapText);
		c.blocked.push(blocked(step));
		c.wrong.push(wrongRoot(run, step).text);
		if (down) c.down++;
		if (w.roots.includes("other") || w.bridges.includes("other")) c.other++;
		if (w.ports.length > 1) c.ports++;
		c.agreements.push(w.agreements);
		c.proposals.push(w.proposals);
	}
}
const list = (v: number[]) => v.map(sec).join(", ");
console.log("\n| Lab | Root | Step | Fallback | Protocol | Build | Worst gap in each run, s | Still down at end | Uplink blocked, s | Wrong root read (s from the fault) | Pair sent another root or bridge ID | Pair's port ID changed | Proposals to / agreements from the pair |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const [key, c] of [...cells].sort(([a], [b]) => a.localeCompare(b))) {
	const [lab] = key.split("\t");
	// In the plain lab switch2 is a bridge of its own, so "another root or bridge ID" says nothing there.
	const plain = lab === "plain";
	console.log(`| ${key.split("\t").join(" | ")} | ${c.gap.join(", ")}${c.failed ? ` (${c.failed} failed)` : ""} | ${c.down}/${c.n} | ${list(c.blocked)} | ${c.wrong.join("; ")} | ${plain ? "–" : `${c.other}/${c.n}`} | ${plain ? "–" : `${c.ports}/${c.n}`} | ${c.proposals.join(", ")} / ${c.agreements.join(", ")} |`);
}
console.log("\n| Lab | Root | Fallback | Protocol | Build | Uplink forwards within 45 s (MLAG runs: of MLAG connecting) | Proposals to / agreements from the pair |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
const starts = new Map<string, string[][]>();
for (const { run } of runs) {
	const key = [run.lab ?? "mlag", run.root, run.fallback, run.protocol ?? "rstp", run.version].join("\t");
	const w = run.initial.wire ? wire(run, { name: "", seconds: 0, settled: true, streams: [], changes: {}, bpdus: run.initial.wire.bpdus }) : undefined;
	starts.set(key, [...starts.get(key) ?? [], [run.initial.uplinkForwards === undefined ? "?" : run.initial.uplinkForwards ? "yes" : "**no**", `${w?.proposals ?? "?"} / ${w?.agreements ?? "?"}`]]);
}
for (const [key, v] of [...starts].sort(([a], [b]) => a.localeCompare(b))) console.log(`| ${key.split("\t").join(" | ")} | ${v.map(x => x[0]).join(", ")} | ${v.map(x => x[1]).join(", ")} |`);
console.log(`\n${runs.length} runs, ${runs.filter(r => r.run.outcome === "complete").length} complete${runs.filter(r => r.run.outcome !== "complete").map(r => `; ${r.id}: ${r.run.outcome} ${r.run.error}`).join("")}.`);
