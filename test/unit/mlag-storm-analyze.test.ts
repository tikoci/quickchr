import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LAB = join(import.meta.dir, "..", "lab", "mlag-storm");

test("mlag-storm: a storm that ended in the watch's last 10 s is not still running at its end", async () => {
	const records = readFileSync(join(LAB, "runs", "kvm.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
	const ended = records.find(r => r.id === "7.26rc4-ending-use-burst-14-2");
	const lasting = records.find(r => r.id === "7.26rc4-ending-use-burst-14-1");
	// Most of a storm's 10 s, as when the session is reset 3 s before the watch ends.
	ended.result.atEnd = 2286;
	const dir = mkdtempSync(join(tmpdir(), "mlag-storm-"));
	try {
		const set = join(dir, "set.jsonl");
		writeFileSync(set, `${JSON.stringify(ended)}\n${JSON.stringify(lasting)}\n`);
		const proc = Bun.spawn([process.execPath, join(LAB, "analyze.ts"), set], { stdout: "pipe", stderr: "pipe", timeout: 4000 });
		const started = performance.now();
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		expect([err, code], `analyze.ts after ${Math.round(performance.now() - started)} ms, output: ${out}`).toEqual(["", 0]);
		const table = out.slice(out.indexOf("| Build |")).split("\n").map(line => line.split(" | ").map(cell => cell.replace(/^\| | \|$/g, "")));
		const cell = (name: string) => table[2]?.[table[0]?.indexOf(name) ?? -1];
		expect(cell("Stormed")).toBe("2/2");
		expect(cell("Still at end")).toBe("1/2");
		expect(cell("Ended by itself, of them with a session reset")).toBe("1, 1");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
