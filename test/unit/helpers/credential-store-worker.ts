import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireLockNow } from "../../../src/lib/lock.ts";
import { secretStoreLockPath } from "../../../src/lib/secrets.ts";
import { deleteInstanceCredentials, saveInstanceCredentials } from "../../../src/lib/credentials.ts";

const [mode, prefix = "writer", ready, release, countText = "1"] = process.argv.slice(2);
const dataRoot = process.env.QUICKCHR_DATA_DIR;
if (dataRoot) process.env.QUICKCHR_DATA_DIR = join(dataRoot, prefix);
if (mode === "hold") {
	const path = secretStoreLockPath("com.quickchr.instance");
	mkdirSync(dirname(path), { recursive: true });
	const lock = acquireLockNow(path, "credentials");
	try {
		if (!ready || !release) throw new Error("Missing worker barriers");
		writeFileSync(ready, "ready");
		const deadline = Date.now() + 10_000;
		while (!existsSync(release)) {
			if (Date.now() >= deadline) throw new Error("Worker barrier timed out");
			Bun.sleepSync(5);
		}
	} finally { lock.release(); }
} else if (mode === "big") {
	// Larger than the file-size limit the test runs this under: the write must throw.
	saveInstanceCredentials(`${prefix}-big`, "ops", "x".repeat(8_000));
} else {
	if (ready) writeFileSync(ready, "ready");
	if (release) {
		const deadline = Date.now() + 10_000;
		while (!existsSync(release)) {
			if (Date.now() >= deadline) throw new Error("Worker barrier timed out");
			Bun.sleepSync(5);
		}
	}
	for (let i = 0; i < Number(countText); i++) {
		saveInstanceCredentials(`${prefix}-${i}`, "ops", `password-${i}`);
		if (mode === "mixed") {
			saveInstanceCredentials(`${prefix}-deleted-${i}`, "ops", "temporary");
			deleteInstanceCredentials(`${prefix}-deleted-${i}`);
		}
	}
}
