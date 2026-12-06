// Module spies stay in this subprocess so they cannot affect other unit tests.
// A hardware-accelerated boot that misses REST is respawned once. When the wedged QEMU
// will not stop, the respawn must not launch a second QEMU over its disk and ports, and
// the machine must stay recorded as running with the old pid (#145).
import { expect, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as platform from "../../../src/lib/platform.ts";
import * as qemu from "../../../src/lib/qemu.ts";
import * as images from "../../../src/lib/images.ts";
import * as disks from "../../../src/lib/disk.ts";
// Routing is under test, not the host's free space (#193).
import "./ample-storage.ts";
import { getCacheDir, loadMachine } from "../../../src/lib/state.ts";
import { QuickCHRError } from "../../../src/lib/types.ts";

const name = "respawn-stop-worker";
mkdirSync(getCacheDir(), { recursive: true });
const factory = join(getCacheDir(), "chr-7.24.5.img");
writeFileSync(factory, "factory-disk");
spyOn(platform, "requireQemu").mockReturnValue("qemu");
spyOn(platform, "detectPlatform").mockResolvedValue({ os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: ["kvm", "tcg"] });
spyOn(platform, "detectAccel").mockResolvedValue("kvm");
spyOn(images, "ensureCachedImage").mockResolvedValue(factory);
spyOn(disks, "ensureConfiguredDisks").mockImplementation(async (dir) => ({ bootDisk: { path: join(dir, "disk.img"), format: "raw" } }));
spyOn(qemu, "buildQemuArgs").mockResolvedValue([]);
const spawn = spyOn(qemu, "spawnQemu").mockResolvedValue({ pid: 99999999 });
spyOn(qemu, "stopQemu").mockRejectedValue(new QuickCHRError("PROCESS_FAILED", "QEMU (PID 99999999) was still running 5000 ms after SIGKILL; it was not stopped."));
spyOn(qemu, "waitForBoot").mockResolvedValue(false);
const { QuickCHR } = await import("../../../src/lib/quickchr.ts");

let err: unknown;
try {
	await QuickCHR.start({ name, version: "7.24.5", arch: "x86", secureLogin: false });
} catch (e) {
	err = e;
}
expect((err as Error | undefined)?.constructor.name).toBe("SpawnedQemuStillRunning");
expect((err as QuickCHRError).code).toBe("BOOT_TIMEOUT");
expect((err as Error).message).toContain("respawn was skipped");
// One QEMU only: no second launch over the one that would not stop.
expect(spawn).toHaveBeenCalledTimes(1);
const after = loadMachine(name);
expect(after?.status).toBe("running");
expect(after?.pid).toBe(99999999);
