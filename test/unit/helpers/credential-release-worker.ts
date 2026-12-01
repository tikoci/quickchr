import { mock } from "bun:test";

const real = { ...(await import("../../../src/lib/lock.ts")) };
let failRelease = true;
let acquisitions = 0;
mock.module("../../../src/lib/lock.ts", () => ({
	...real,
	acquireLockNow: (...args: Parameters<typeof real.acquireLockNow>) => {
		const held = real.acquireLockNow(...args);
		acquisitions++;
		return {
			...held,
			release() {
				if (failRelease) {
					failRelease = false;
					throw new Error("fixture release failed");
				}
				held.release();
			},
		};
	},
}));
const { secretGetSync, secretSetSync } = await import("../../../src/lib/secrets.ts");
try {
	secretSetSync("release-fixture", "first", "one");
	throw new Error("expected release to fail");
} catch (e) {
	if ((e as Error).message !== "fixture release failed") throw e;
}
secretSetSync("release-fixture", "second", "two");
if (acquisitions !== 2 || secretGetSync("release-fixture", "first") !== "one" || secretGetSync("release-fixture", "second") !== "two") {
	throw new Error("failed to recover the held lock and retain both writes");
}
