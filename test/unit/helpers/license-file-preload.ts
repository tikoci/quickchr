import { QuickCHR } from "../../../src/lib/quickchr.ts";
import type { ChrInstance, LicenseOptions } from "../../../src/lib/types.ts";

// Subprocess-only seam: exercise real CLI credential resolution without activating a trial.
QuickCHR.get = (name: string) => ({
	state: { name, status: "running", version: "7.25.2" },
	license: async (options: LicenseOptions) => {
		const path = process.env.QUICKCHR_TEST_LICENSE_RESULT;
		if (!path) throw new Error("Missing test result path");
		await Bun.write(path, JSON.stringify(options));
	},
}) as ChrInstance;
