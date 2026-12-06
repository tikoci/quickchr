// Module spies stay in this subprocess so they cannot affect other unit tests.
// A relaunch that returns before the boot wait (no-wait) must still record the running
// QEMU's accelerator, which the device-mode window reads (#421, #425 review).
import { expect, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as platform from "../../../src/lib/platform.ts";
import * as qemu from "../../../src/lib/qemu.ts";
import * as images from "../../../src/lib/images.ts";
import * as disks from "../../../src/lib/disk.ts";
import "./ample-storage.ts";
import { getCacheDir, loadMachine, saveMachine } from "../../../src/lib/state.ts";

const name = "launch-accel-worker";
mkdirSync(getCacheDir(), { recursive: true });
const factory = join(getCacheDir(), "chr-7.24.5.img");
writeFileSync(factory, "factory-disk");
spyOn(platform, "requireQemu").mockReturnValue("qemu");
spyOn(platform, "detectPlatform").mockResolvedValue({ os: "linux", hostArch: "x64", packageManager: "apt", accelAvailable: ["tcg"] });
spyOn(platform, "detectAccel").mockResolvedValue("tcg");
spyOn(images, "ensureCachedImage").mockResolvedValue(factory);
spyOn(disks, "ensureConfiguredDisks").mockImplementation(async (dir) => ({ bootDisk: { path: join(dir, "disk.img"), format: "raw" } }));
spyOn(qemu, "buildQemuArgs").mockResolvedValue([]);
spyOn(qemu, "spawnQemu").mockResolvedValue({ pid: 99999999 });
const { QuickCHR } = await import("../../../src/lib/quickchr.ts");

const state = await QuickCHR.add({ name, version: "7.24.5", arch: "x86" });
// The last boot ran under KVM; this relaunch runs under TCG.
state.lastAccel = "kvm";
state.lastBootMs = 31_000;
state.lastStartedAt = "2026-12-01T00:00:00.000Z";
saveMachine(state);
// background, no provisioning, no logger, wait: false
await QuickCHR._launchExisting(structuredClone(state), true, undefined, undefined, false);
// loadMachine() drops the fake pid (no such process); the recorded fields stay.
const after = loadMachine(name);
expect(after?.lastAccel).toBe("tcg");
// A KVM boot time is not this TCG VM's.
expect(after?.lastBootMs).toBeUndefined();
