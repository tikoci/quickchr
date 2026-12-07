#!/usr/bin/env bun
/**
 * ci-freshness — the PR "Integration freshness" gate, i.e. the main-health
 * check (see ci.instructions.md).
 *
 * Integration tests do not run on PRs; they run on every push to main
 * (main.yml) except pushes touching only docs (main.yml paths-ignore, #218).
 * The fast gate (ci.yml: lint, unit, Windows unit) does run on main, but a red
 * ci.yml on main used to rot unseen for weeks (#397): no PR check read it.
 * This gate makes both honest: a PR may only merge while the latest completed
 * run of EACH watched workflow on main is GREEN. A red main visibly blocks all
 * PRs until someone fixes it — the failure cannot rot quietly in the Actions
 * list.
 *
 * Verdict logic, per watched workflow (latest-first over recent completed runs
 * on main):
 *   - skip conclusion "cancelled"/"skipped" runs (superseded pushes carry no signal)
 *   - skip pull_request runs (a fork PR from a branch named "main" is not main)
 *   - first remaining run green  → PASS (warn if main tip is ahead of it — a
 *     newer run may still be in flight, or the newer push may have skipped
 *     integration as docs-only; merging is allowed either way)
 *   - first remaining run red    → FAIL with the run URL
 *   - no runs at all             → FAIL with a bootstrap hint
 * The gate passes only when every watched workflow passes.
 *
 * Env: GH_REPO (owner/name), GH_TOKEN. Optional: MAIN_WORKFLOW (default
 * main.yml), CI_WORKFLOW (default ci.yml), MAIN_BRANCH (default main), GH_API
 * and GH_RETRY_BASE_MS (overrides for tests), GITHUB_STEP_SUMMARY (markdown
 * verdict appended when set).
 */

const REPO = process.env.GH_REPO ?? "";
const TOKEN = process.env.GH_TOKEN ?? "";
const MAIN_WORKFLOW = process.env.MAIN_WORKFLOW ?? "main.yml";
const CI_WORKFLOW = process.env.CI_WORKFLOW ?? "ci.yml";
const BRANCH = process.env.MAIN_BRANCH ?? "main";
const API = process.env.GH_API ?? "https://api.github.com";
const GH_ATTEMPTS = 3;
/** Overridable only so the retry test does not sleep for seconds. */
const GH_RETRY_BASE_MS = Number(process.env.GH_RETRY_BASE_MS ?? 2000);

interface WorkflowRun {
	id: number;
	head_sha: string;
	conclusion: string | null;
	html_url: string;
	updated_at: string;
	event?: string | undefined;
}

/** One workflow the gate reads, and what to call it in the verdict. */
export interface WatchedWorkflow {
	file: string;
	/** What this workflow's result means on main, e.g. "integration". */
	label: string;
}

export const WATCHED: readonly WatchedWorkflow[] = [
	{ file: MAIN_WORKFLOW, label: "integration" },
	{ file: CI_WORKFLOW, label: "fast CI (lint/unit)" },
];

/** GET a GitHub API path. A 404 returns null — for the workflow-runs lookup it
 *  means the workflow has never been registered on the default branch, which is
 *  the same signal as "no runs yet" (the bootstrap verdict, not a crash).
 *
 *  A 5xx is retried, a bounded few times: a 502 is GitHub failing to answer, not
 *  an answer, and one used to fail this required check on every open PR (#151).
 *  Every other status, including a red `main`, stays exactly as decisive. */
async function gh(path: string): Promise<unknown> {
	for (let attempt = 1; ; attempt++) {
		const res = await fetch(`${API}${path}`, {
			headers: {
				Authorization: `Bearer ${TOKEN}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		});
		if (res.status >= 500 && attempt < GH_ATTEMPTS) {
			console.error(`ci-freshness: GET ${path} → HTTP ${res.status}, retrying (${attempt}/${GH_ATTEMPTS})`);
			await Bun.sleep(attempt * GH_RETRY_BASE_MS);
			continue;
		}
		if (res.status === 404) return null;
		if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}`);
		return res.json();
	}
}

/** Pages fetched at most per workflow. Superseded pushes cancel on main, so a
 *  busy day can bury the last real verdict under cancelled runs; reading one
 *  short page would then report a false "bootstrap" and block every PR. */
const MAX_PAGES = 5;
const PER_PAGE = 50;

export function isSignal(r: WorkflowRun): boolean {
	return r.conclusion !== "cancelled" && r.conclusion !== "skipped" && r.event !== "pull_request";
}

/** Latest-first completed runs on the branch, paging until one carries a
 *  verdict (or the runs or the page budget run out). */
async function recentRuns(file: string): Promise<WorkflowRun[]> {
	const runs: WorkflowRun[] = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		const resp = (await gh(
			`/repos/${REPO}/actions/workflows/${file}/runs?branch=${BRANCH}&status=completed&per_page=${PER_PAGE}&page=${page}`,
		)) as { workflow_runs: WorkflowRun[] } | null;
		const batch = resp?.workflow_runs ?? [];
		runs.push(...batch);
		if (batch.some(isSignal) || batch.length < PER_PAGE) break;
	}
	return runs;
}

export interface Verdict {
	ok: boolean;
	message: string;
	run?: WorkflowRun;
}

/** Pure verdict from a latest-first run list + the branch tip sha. */
export function evaluateFreshness(
	runs: WorkflowRun[],
	tipSha: string,
	workflow: WatchedWorkflow = { file: MAIN_WORKFLOW, label: "integration" },
): Verdict {
	const signal = runs.filter(isSignal);
	const latest = signal[0];
	const what = `${BRANCH} ${workflow.label} (${workflow.file})`;
	if (!latest) {
		return {
			ok: false,
			message:
				`no completed ${workflow.file} run found on ${BRANCH} — bootstrap by dispatching ` +
				`${workflow.file} (or push to ${BRANCH}) and let it finish green once`,
		};
	}
	if (latest.conclusion !== "success") {
		return {
			ok: false,
			run: latest,
			message:
				`${what} is RED (${latest.conclusion}) at ${latest.head_sha.slice(0, 7)} — ` +
				`fix ${BRANCH} first (re-run it if the failure is a flake; ground an integration failure ` +
				`via a targeted integration.yml dispatch): ${latest.html_url}`,
		};
	}
	const stale = tipSha !== "" && latest.head_sha !== tipSha;
	return {
		ok: true,
		run: latest,
		message:
			`${what} is green at ${latest.head_sha.slice(0, 7)}: ${latest.html_url}` +
			(stale
				? ` — note: ${BRANCH} tip ${tipSha.slice(0, 7)} is newer than the last completed run`
				: ""),
	};
}

/** The gate's overall verdict: every watched workflow must pass. */
export function combineVerdicts(verdicts: readonly Verdict[]): boolean {
	return verdicts.length > 0 && verdicts.every((v) => v.ok);
}

async function main(): Promise<void> {
	if (!REPO || !TOKEN) {
		console.error("ci-freshness: GH_REPO and GH_TOKEN are required");
		process.exit(2);
	}
	const branchResp = (await gh(`/repos/${REPO}/branches/${BRANCH}`)) as {
		commit: { sha: string };
	} | null;
	const tipSha = branchResp?.commit.sha ?? "";

	const verdicts: Verdict[] = [];
	for (const workflow of WATCHED) {
		verdicts.push(evaluateFreshness(await recentRuns(workflow.file), tipSha, workflow));
	}
	const ok = combineVerdicts(verdicts);

	for (const v of verdicts) {
		console.log(`Integration freshness: ${v.ok ? "PASS" : "FAIL"} — ${v.message}`);
	}
	const summary = process.env.GITHUB_STEP_SUMMARY;
	if (summary) {
		const lines = verdicts.map((v) => `- ${v.ok ? "✅" : "❌"} ${v.message}`).join("\n");
		await Bun.write(
			summary,
			`${(await Bun.file(summary).text().catch(() => "")) ?? ""}\n## Integration freshness (main health)\n\n${lines}\n`,
		);
	}
	process.exit(ok ? 0 : 1);
}

if (import.meta.main) {
	await main();
}
