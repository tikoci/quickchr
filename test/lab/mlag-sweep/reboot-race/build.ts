/**
 * Builds the reboot-race harness (#380): examples/mlag/mlag.ts up to the point where its lab is
 * whole, followed by loop.ts.part, which reboots switch1 N times and records each one. Written to
 * .scratch/mlag-reboot-race/race.ts, two levels below the repo root like mlag.ts, so the lab's
 * relative imports resolve.
 *
 *   bun run test/lab/mlag-sweep/reboot-race/build.ts
 *   bun run .scratch/mlag-reboot-race/race.ts --version 7.24.7 --iterations 10 \
 *     [--shield host|peer] [--capture <dir>] --race-json <file>
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../../..");
const lines = readFileSync(join(root, "examples/mlag/mlag.ts"), "utf8").split("\n");
const cut = lines.findIndex(l => l.startsWith("\t// switch1 is the primary (mlag-priority)"));
const main = lines.findIndex(l => l.startsWith("if (import.meta.main)"));
if (cut < 0 || main < cut) throw new Error("mlag.ts no longer has the splice points this build expects");
const part = readFileSync(join(import.meta.dir, "loop.ts.part"), "utf8");
// mlag.ts refuses options it doesn't know, so the loop's own are added to its lists.
const flags = 'const FLAGS = ["--cli", "--keep", "--no-lacp-fallback", "--lacp-strict"';
const operands = 'const OPERANDS = ["--version", "--channel", "--mlag-init-delay", "--capture", "--json", "--socket-mode"';
const head = lines.slice(0, cut).join("\n");
if (!head.includes(flags) || !head.includes(operands)) throw new Error("mlag.ts's option lists changed; update build.ts");
const out = `${head.replace(flags, `${flags}, "--hang-first"`).replace(operands, `${operands}, "--iterations", "--observe", "--race-json", "--shield"`)}\n${part}${lines.slice(main).join("\n")}`
	.replace('"../lib.ts"', '"../../examples/lib.ts"');
const dir = join(root, ".scratch/mlag-reboot-race");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "race.ts"), out);
console.log(`wrote ${join(dir, "race.ts")}`);
