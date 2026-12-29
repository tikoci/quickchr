/** Launch the machine state in `process.argv[2]` (JSON) in its own process, which a test
 *  can kill, and with a `PATH` set from the start (`which` ignores later changes). */
import { join } from "node:path";
import { buildAndSpawnQemu } from "../../../src/lib/quickchr.ts";
import type { MachineState } from "../../../src/lib/types.ts";

const state = JSON.parse(process.argv[2] as string) as MachineState;
await buildAndSpawnQemu(state, {
	arch: "x86", machineDir: state.machineDir, bootDisk: { path: join(state.machineDir, "disk.img"), format: "raw" }, mem: 256, cpu: 1,
	pciLayout: undefined, nicOptionRom: undefined,
	ports: {}, networks: [], background: true, portBase: state.portBase, accel: "tcg",
});
