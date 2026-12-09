/**
 * Shared REST plumbing for the first-boot NIC steps: DHCP clients (#258,
 * `dhcp-client.ts`) and static addresses (#448, `static-address.ts`).
 *
 * Both find each NIC by its persisted MAC in `/interface/ethernet`, read a menu,
 * apply the next change still missing and read again, so a retry after a lost
 * response never adds a row twice. Both check that a menu's answer has that menu's
 * shape before acting on it: the post-boot REST race in provisioning.instructions.md
 * can answer with another menu's data.
 */

import { restGet, restPost, type RestResponse } from "./rest.ts";
import { QuickCHRError } from "./types.ts";

export interface NicRestIo {
	post: (url: string, auth: string, body: Record<string, unknown>, timeoutMs: number) => Promise<RestResponse>;
	get: (url: string, auth: string, timeoutMs: number) => Promise<RestResponse>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
}

export const defaultNicRestIo: NicRestIo = {
	post: (url, auth, body, timeoutMs) => restPost(url, auth, body, timeoutMs),
	get: (url, auth, timeoutMs) => restGet(url, auth, timeoutMs),
	sleep: (ms) => Bun.sleep(ms),
	now: () => Date.now(),
};

export interface NicStepLog {
	status: (message: string) => void;
	warn: (message: string) => void;
}

export const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1000;
/** A change that RouterOS accepted but that does not read back is not retried forever. */
export const MAX_CHANGES_PER_NIC = 3;

export type Row = Record<string, unknown>;

/** `/interface/ethernet` rows carry this; no other menu the race returns does. */
export const ETHERNET_FIELD = "mac-address";

/** A JSON array of rows that all carry `field`, or a reason it is not one. Another
 *  menu's data answering is the post-boot REST race in provisioning.instructions.md,
 *  and it can be an array too (`/ip/address` rows also have `.id` and `interface`), so
 *  the rows are checked for a field only the asked-for menu has. Acting on such a row
 *  would `set` an `.id` from the wrong menu. */
export function parseRows(response: RestResponse, what: string, field: string): Row[] | string {
	if (response.status < 200 || response.status >= 300) return `${what}: HTTP ${response.status} ${response.body.slice(0, 200)}`;
	let data: unknown;
	try {
		data = JSON.parse(response.body);
	} catch {
		return `${what}: unreadable body ${response.body.slice(0, 120)}`;
	}
	const isMenuRow = (row: unknown) => !!row && typeof row === "object" && field in row && typeof (row as Row)[".id"] === "string";
	if (!Array.isArray(data) || !data.every(isMenuRow)) return `${what} answered another menu's data: ${response.body.slice(0, 120)}`;
	return data as Row[];
}

/** A NIC a step acts on: its position name and persisted MAC. */
export interface PlannedNicRef {
	ether: string;
	mac: string | undefined;
}

/** The interface name for each planned NIC, by MAC; a missing NIC is a retryable reason. */
export function resolveInterfaces<T extends PlannedNicRef>(planned: readonly T[], ethernet: Row[]): Map<T, string> | string {
	const byMac = new Map<string, string>();
	for (const row of ethernet) {
		if (typeof row["mac-address"] === "string" && typeof row.name === "string") byMac.set(row["mac-address"].toLowerCase(), row.name);
	}
	const names = new Map<T, string>();
	for (const nic of planned) {
		// Machines created since #154 always carry a MAC; position is the fallback only
		// for a record without one.
		const name = nic.mac ? byMac.get(nic.mac.toLowerCase()) : nic.ether;
		if (!name) return `no /interface/ethernet row has ${nic.ether}'s MAC ${nic.mac}`;
		names.set(nic, name);
	}
	return names;
}

/** What one attempt of a step reports: `undefined` when everything reads back as
 *  planned, `"progress"` after a change was applied, else why nothing could be done yet. */
export type StepOutcome = string | undefined;

/**
 * Run `step` until it reports done, retrying a reason after a short sleep and going
 * straight on after progress. A `QuickCHRError` from the step (a 4xx, a value that
 * never reads back) fails at once; anything else is a retryable reason. Throws
 * `PROCESS_FAILED` naming `what` when the budget runs out.
 */
export async function runUntilSettled(
	step: () => Promise<StepOutcome>,
	io: NicRestIo,
	deadline: number,
	budgetMs: number,
	what: string,
): Promise<void> {
	const remaining = () => deadline - io.now();
	let last = "no attempt";
	for (;;) {
		let outcome: StepOutcome;
		try {
			outcome = await step();
		} catch (e) {
			if (e instanceof QuickCHRError) throw e;
			outcome = e instanceof Error ? e.message : String(e);
		}
		if (outcome === undefined) return;
		if (remaining() <= 0) {
			throw new QuickCHRError(
				"PROCESS_FAILED",
				`${what} did not read back as planned within ${Math.round(budgetMs / 1000)} s (last: ${outcome === "progress" ? last : outcome}).`,
			);
		}
		if (outcome === "progress") continue;
		last = outcome;
		await io.sleep(Math.min(RETRY_DELAY_MS, remaining()));
	}
}
