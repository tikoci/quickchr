import { describe, expect, test } from "bun:test";
import {
	foldTestedVersions,
	parseTimingFile,
	resolvedTargetVersion,
	type TestedVersions,
	metricsFileName,
} from "../../scripts/ci-metrics.ts";

// Anchor tests for the CI metrics pipeline (scripts/ci-metrics.ts, issue #30):
// the timing-file parser and the tested-versions rollup the ros-versions
// scheduler consumes.

describe("parseTimingFile", () => {
	test("parses the workflow's '<file> <n>s <outcome>' lines, ignoring noise", () => {
		const parsed = parseTimingFile(
			["start-stop.test.ts 247s pass", "exec.test.ts 121s fail", "", "garbage line", "weird 12x pass"].join("\n"),
		);
		expect(parsed).toEqual([
			{ file: "start-stop.test.ts", duration_s: 247, status: "pass", outcome: "pass" },
			// legacy `fail` normalizes to the widened vocabulary (#77 B4)
			{ file: "exec.test.ts", duration_s: 121, status: "fail", outcome: "test-failure" },
		]);
	});

	test("watchdog outcomes keep `status` binary so historical ci-data stays comparable", () => {
		// tested-versions.json and every stored runs/*.ndjson are built on
		// pass/fail. Widening the vocabulary must add detail, not reclassify a
		// year of results — so anything that is not a pass is still a fail.
		const parsed = parseTimingFile(
			["provisioning.test.ts 1200s file-watchdog-timeout", "license.test.ts 0s not-run"].join("\n"),
		);
		expect(parsed).toEqual([
			{ file: "provisioning.test.ts", duration_s: 1200, status: "fail", outcome: "file-watchdog-timeout" },
			{ file: "license.test.ts", duration_s: 0, status: "fail", outcome: "not-run" },
		]);
	});

	test("an outcome token cannot resolve through Object.prototype", () => {
		// The token regex accepts `constructor`, and an object-literal alias table
		// would hand back `Object` for it — a function where a string belongs.
		const parsed = parseTimingFile("exec.test.ts 5s constructor");
		expect(parsed[0]?.outcome).toBe("constructor");
		expect(typeof parsed[0]?.outcome).toBe("string");
		expect(parsed[0]?.status).toBe("fail");
	});

	test("an unrecognized outcome is kept as a failure, never dropped", () => {
		// Dropping the line would remove a file from the rollup entirely — a
		// parser/loop drift would then read as a shorter suite that still passed.
		const parsed = parseTimingFile("exec.test.ts 12s something-new");
		expect(parsed).toEqual([{ file: "exec.test.ts", duration_s: 12, status: "fail", outcome: "something-new" }]);
	});
});

function metricsNdjson(over: {
	version?: string;
	boots?: string[]; // boot versions, in order — overrides `version`
	target?: string;
	platform?: string;
	scope?: string;
	conclusion?: string;
	run_id?: string;
	ts?: string;
}): string {
	const platform = over.platform ?? "linux-x86";
	const run_id = over.run_id ?? "100";
	const ts = over.ts ?? "2026-07-04T10:00:00Z";
	const boots = over.boots ?? [over.version ?? "7.22.1"];
	return [
		...boots.map((version) =>
			JSON.stringify({
				kind: "boot",
				run_id,
				ts,
				platform,
				version,
				arch: "x86",
				accel: "kvm",
				boot_ms: 61000,
			}),
		),
		JSON.stringify({
			kind: "suite",
			run_id,
			ts,
			platform,
			scope: over.scope ?? "full",
			conclusion: over.conclusion ?? "pass",
			target: over.target ?? "stable",
			files: 8,
			failed: 0,
		}),
	].join("\n");
}

describe("foldTestedVersions", () => {
	test("full-scope pass marks the booted version tested on that platform", () => {
		const tested = foldTestedVersions({}, metricsNdjson({ version: "7.22.1" }));
		expect(tested["7.22.1"]?.["linux-x86"]?.conclusion).toBe("pass");
		expect(tested["7.22.1"]?.["linux-x86"]?.run_id).toBe("100");
	});

	test("filtered/smoke runs never mark a version tested", () => {
		const tested = foldTestedVersions({}, metricsNdjson({ scope: "filtered" }));
		expect(tested).toEqual({});
	});

	test("a fail is recorded (so the scheduler can re-flag it), not dropped", () => {
		const tested = foldTestedVersions({}, metricsNdjson({ conclusion: "fail" }));
		expect(tested["7.22.1"]?.["linux-x86"]?.conclusion).toBe("fail");
	});

	test("a newer run supersedes; an older run never overwrites a newer record", () => {
		let tested: TestedVersions = {};
		tested = foldTestedVersions(tested, metricsNdjson({ ts: "2026-07-04T10:00:00Z", conclusion: "fail", run_id: "100" }));
		tested = foldTestedVersions(tested, metricsNdjson({ ts: "2026-07-05T10:00:00Z", conclusion: "pass", run_id: "200" }));
		expect(tested["7.22.1"]?.["linux-x86"]?.conclusion).toBe("pass");
		// Replaying the older file must not regress the rollup.
		tested = foldTestedVersions(tested, metricsNdjson({ ts: "2026-07-04T10:00:00Z", conclusion: "fail", run_id: "100" }));
		expect(tested["7.22.1"]?.["linux-x86"]?.conclusion).toBe("pass");
	});

	test("platforms accumulate independently under one version", () => {
		let tested: TestedVersions = {};
		tested = foldTestedVersions(tested, metricsNdjson({ platform: "linux-x86" }));
		tested = foldTestedVersions(tested, metricsNdjson({ platform: "linux-arm64", run_id: "101" }));
		expect(Object.keys(tested["7.22.1"] ?? {}).sort()).toEqual(["linux-arm64", "linux-x86"]);
	});

	// Attribution guard: a run marks ONLY its target's version. Upgrade and
	// pinned-channel tests boot other versions incidentally; crediting those
	// suppressed the scheduler for versions no full suite ever targeted
	// (run 28748268691 targeted 7.20.8 but credited 7.23.1 and 7.20.7).
	test("incidental boots of other versions are never credited", () => {
		const tested = foldTestedVersions(
			{},
			metricsNdjson({ target: "7.20.8", boots: ["7.20.8", "7.20.8", "7.20.7", "7.23.1"] }),
		);
		expect(Object.keys(tested)).toEqual(["7.20.8"]);
	});

	test("a channel target resolves to the modal boot version", () => {
		const tested = foldTestedVersions(
			{},
			metricsNdjson({ target: "stable", boots: ["7.20.8", "7.20.8", "7.20.8", "7.20.7"] }),
		);
		expect(Object.keys(tested)).toEqual(["7.20.8"]);
	});

	test("a channel target with no boot records marks nothing", () => {
		const suiteOnly = metricsNdjson({ target: "stable", boots: [] });
		expect(foldTestedVersions({}, suiteOnly)).toEqual({});
	});
});

describe("resolvedTargetVersion", () => {
	const parse = (ndjson: string) =>
		ndjson
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { kind: string });

	test("a version-shaped target is itself, regardless of boots", () => {
		const records = parse(metricsNdjson({ target: "7.24beta2", boots: ["7.20.7", "7.20.7"] }));
		expect(resolvedTargetVersion(records)).toBe("7.24beta2");
	});

	test("a channel target is the modal boot version", () => {
		const records = parse(metricsNdjson({ target: "testing", boots: ["7.23.1", "7.20.7", "7.23.1"] }));
		expect(resolvedTargetVersion(records)).toBe("7.23.1");
	});
});

describe("metricsFileName: artifact fields never steer the ci-data write (#279)", () => {
	const suite = { kind: "suite", run_id: "123", platform: "linux-x86", target: "7.25.2" };
	// The override applies to every record, so these tests reach the identity
	// guards themselves, not the mixed-record guard.
	const leg = (over: Record<string, unknown> = {}) => [{ kind: "boot", run_id: "123", platform: "linux-x86", ...over }, { ...suite, ...over }];

	test("a normal leg names runs/<run>-<platform>-<target>.ndjson", () => {
		expect(metricsFileName(leg(), "123")).toEqual({ ok: true, file: "123-linux-x86-7.25.2.ndjson" });
	});

	test("a record from another run is refused when the folded run is known", () => {
		const r = metricsFileName(leg({ run_id: "999" }), "123");
		expect(r.ok).toBe(false);
	});

	test("a path separator in run_id or platform is refused", () => {
		expect(metricsFileName(leg({ run_id: "../x" })).ok).toBe(false);
		expect(metricsFileName(leg({ platform: "../../etc" })).ok).toBe(false);
		expect(metricsFileName(leg({ platform: "a/b" })).ok).toBe(false);
		expect(metricsFileName(leg({ platform: ".." })).ok).toBe(false);
	});

	test("a local run (no expected run id) still folds", () => {
		expect(metricsFileName(leg({ run_id: "local" }))).toEqual({ ok: true, file: "local-linux-x86-7.25.2.ndjson" });
	});

	test("a later record from another run or platform is refused, not just the first", () => {
		const forged = [{ kind: "boot", run_id: "123", platform: "linux-x86" }, { ...suite, run_id: "999" }];
		expect(metricsFileName(forged, "123").ok).toBe(false);
		const otherPlatform = [{ kind: "boot", run_id: "123", platform: "linux-x86" }, { ...suite, platform: "macos-arm64" }];
		expect(metricsFileName(otherPlatform, "123").ok).toBe(false);
	});

	test("a non-object or untyped line is refused, not thrown on", () => {
		for (const bad of [false, 0, "", null, [1]]) {
			expect(metricsFileName([...leg(), bad], "123").ok).toBe(false);
		}
		expect(metricsFileName([null], "123").ok).toBe(false);
		expect(metricsFileName([{ kind: "boot", run_id: 123, platform: "linux-x86" }]).ok).toBe(false);
	});

	test("no records → refused", () => {
		expect(metricsFileName([]).ok).toBe(false);
	});
});
