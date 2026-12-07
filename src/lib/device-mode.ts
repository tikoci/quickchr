/**
 * RouterOS device-mode provisioning helpers.
 */

import type { DeviceModeOptions } from "./types.ts";
import { QuickCHRError } from "./types.ts";
import { shellQuote } from "./names.ts";
import { restGet, restPost } from "./rest.ts";

export const KNOWN_DEVICE_MODES = ["home", "advanced", "basic", "rose"] as const;

export const KNOWN_DEVICE_MODE_FEATURES = [
	"scheduler",
	"socks",
	"fetch",
	"pptp",
	"l2tp",
	"bandwidth-test",
	"traffic-gen",
	"sniffer",
	"ipsec",
	"romon",
	"proxy",
	"hotspot",
	"smb",
	"email",
	"zerotier",
	"container",
	"install-any-version",
	"partitions",
	"routerboard",
] as const;

const KNOWN_MODE_SET = new Set<string>(KNOWN_DEVICE_MODES);
const KNOWN_FEATURE_SET = new Set<string>(KNOWN_DEVICE_MODE_FEATURES);
const SKIP_VALUES = new Set<string>(["skip", "none", "off", "disabled"]);

type DeviceModeBool = "yes" | "no";

export interface ResolvedDeviceModeOptions {
	skip: boolean;
	mode?: string;
	features: Record<string, DeviceModeBool>;
	warnings: string[];
}

export interface DeviceModeVerification {
	ok: boolean;
	mismatches: string[];
	expected: Record<string, string>;
	actual: Record<string, string>;
}

function norm(value: string): string {
	return value.trim().toLowerCase();
}

function normalizeFeatureList(list: string[] | undefined): string[] {
	if (!list) return [];
	const values = list
		.flatMap((item) => item.split(","))
		.map((item) => norm(item))
		.filter(Boolean);
	return [...new Set(values)];
}

/** Keys `/system/device-mode` reports that are not feature flags. `mode` is the
 *  device-mode itself; the rest are status RouterOS keeps alongside it. */
export const DEVICE_MODE_NON_FEATURE_KEYS: ReadonlySet<string> = new Set([
	"mode",
	"allowed-versions",
	"attempt-count",
	"flagged",
	"flagging-enabled",
]);

/** Is this feature on, as RouterOS reports it?
 *
 *  RouterOS answers `/system/device-mode` with **strings**: `"container": "true"`, not
 *  `true`. A reader that tests `value === true` therefore finds nothing enabled, ever —
 *  which is what `quickchr get <name> device-mode` did, printing a bare mode and no
 *  feature line however many were on. Normalize before deciding. */
export function isDeviceModeFeatureEnabled(value: unknown): boolean {
	return toYesNo(value) === "yes";
}

function toYesNo(value: unknown): string {
	if (typeof value === "boolean") return value ? "yes" : "no";
	if (typeof value === "number") return value > 0 ? "yes" : "no";
	const normalized = String(value ?? "").trim().toLowerCase();
	if (["yes", "true", "on", "enabled", "1"].includes(normalized)) return "yes";
	if (["no", "false", "off", "disabled", "0"].includes(normalized)) return "no";
	return normalized;
}

export function resolveDeviceModeOptions(options?: DeviceModeOptions): ResolvedDeviceModeOptions {
	if (!options) {
		return { skip: true, features: {}, warnings: [] };
	}
	const warnings: string[] = [];
	const requestedMode = norm(options.mode ?? "auto");

	if (SKIP_VALUES.has(requestedMode)) {
		if ((options?.enable?.length ?? 0) > 0 || (options?.disable?.length ?? 0) > 0) {
			warnings.push("device-mode=skip ignores --device-mode-enable/disable values");
		}
		return { skip: true, features: {}, warnings };
	}

	let mode = requestedMode;
	if (mode === "enterprise") {
		mode = "advanced";
		warnings.push("device-mode mode 'enterprise' is legacy; using 'advanced'");
	}
	if (mode === "auto") {
		mode = "rose";
	}
	if (!KNOWN_MODE_SET.has(mode)) {
		warnings.push(`unknown device-mode '${mode}' (allowed; RouterOS will validate)`);
	}

	const enable = new Set(normalizeFeatureList(options?.enable));
	const disable = new Set(normalizeFeatureList(options?.disable));

	const conflicting: string[] = [];
	for (const feature of enable) {
		if (disable.has(feature)) {
			conflicting.push(feature);
			warnings.push(`device-mode feature '${feature}' set in both enable and disable; using disable`);
		}
	}
	for (const feature of conflicting) {
		enable.delete(feature);
	}

	const features: Record<string, DeviceModeBool> = {};
	for (const feature of enable) {
		if (!KNOWN_FEATURE_SET.has(feature)) {
			warnings.push(`unknown device-mode feature '${feature}' in enable list (allowed; RouterOS will validate)`);
		}
		features[feature] = "yes";
	}
	for (const feature of disable) {
		if (!KNOWN_FEATURE_SET.has(feature)) {
			warnings.push(`unknown device-mode feature '${feature}' in disable list (allowed; RouterOS will validate)`);
		}
		features[feature] = "no";
	}

	return {
		skip: false,
		mode,
		features,
		warnings,
	};
}

export function shouldApplyDeviceMode(options: ResolvedDeviceModeOptions): boolean {
	return !options.skip && !!(options.mode || Object.keys(options.features).length > 0);
}

export function formatDeviceModeSelection(options: ResolvedDeviceModeOptions): string {
	if (options.skip) return "skip";
	const parts: string[] = [];
	if (options.mode) parts.push(`mode=${options.mode}`);
	for (const [name, value] of Object.entries(options.features)) {
		parts.push(`${name}=${value}`);
	}
	return parts.join(" ");
}

/** Factory credentials — `admin` with no password, as a fresh CHR ships.
 *
 *  The right auth for device-mode during *first-boot* provisioning, where it runs
 *  before any account has been created, and the wrong auth afterwards: a machine
 *  provisioned with `--disable-admin` answers 401. Post-boot callers resolve the
 *  machine's own credentials instead — see `applyDeviceMode`. */
export const FACTORY_AUTH_HEADER = `Basic ${btoa("admin:")}`;

/** Is this response body actually `/system/device-mode`, and not the post-boot race?
 *
 *  RouterOS can answer a non-resource endpoint with resource-shaped or otherwise wrong
 *  data for a short window after boot — `provisioning.instructions.md` documents this
 *  for exactly this endpoint, and `readDeviceMode()` carries a guard for it. A 2xx is
 *  therefore not proof the endpoint is ready; a body with `mode` in it is. */
function isDeviceModeBody(body: string): boolean {
	let data: unknown;
	try { data = JSON.parse(body); } catch { return false; }
	const record = Array.isArray(data) ? data[0] : data;
	if (!record || typeof record !== "object") return false;
	const keys = record as Record<string, unknown>;
	if ("board-name" in keys || "architecture-name" in keys) return false;
	return "mode" in keys;
}

/** Wait until the device-mode REST endpoint is reachable **and answering with
 *  device-mode data**.
 *
 *  Returning on a bare 2xx was a race the next line then paid for: `readDeviceMode()`
 *  rejects a resource-shaped body outright, so a guest that came back mid-race failed
 *  the whole operation instead of being waited out for one more second. This is the
 *  poll-until-the-keys-are-there pattern `provisioning.instructions.md` prescribes for
 *  every non-resource endpoint, applied where the waiting already happens.
 *
 *  `auth` defaults to factory admin, which is what a guest being provisioned for the
 *  first time has. A machine past that point needs its own credentials passed in. */
export async function waitForDeviceModeApi(
	httpPort: number,
	timeoutMs: number = 60_000,
	auth: string = FACTORY_AUTH_HEADER,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastBody = "";
	while (Date.now() < deadline) {
		try {
			const { status, body } = await restGet(
				`http://127.0.0.1:${httpPort}/rest/system/device-mode`,
				auth,
				3000,
			);

			if (status >= 200 && status < 300) {
				if (isDeviceModeBody(body)) return;
				// Answering, but not with device-mode yet — keep waiting rather than
				// handing the caller a body it will throw on.
				lastBody = body;
			}

			if (status === 401) {
				throw new QuickCHRError("PROCESS_FAILED", `Device-mode API auth failed: HTTP 401`);
			}
		} catch (error) {
			if (error instanceof QuickCHRError) {
				throw error;
			}
		}

		await Bun.sleep(1000);
	}

	throw new QuickCHRError(
		"BOOT_TIMEOUT",
		`Device-mode API did not become ready on port ${httpPort}` +
		(lastBody ? ` (last response was not device-mode data: ${lastBody.slice(0, 200)})` : ""),
	);
}

/**
 * Fire the device-mode update request without awaiting its response.
 *
 * RouterOS blocks the HTTP connection waiting for power-cycle confirmation (up to 5 minutes).
 * The caller MUST kill the QEMU process while this request is pending to confirm the change.
 * The connection error (ECONNRESET) that results when QEMU exits is expected — suppress it.
 *
 * Uses restPost (node:http + agent:false) to bypass Bun's connection pool.
 * The 300s timeout is a safety limit — the caller is expected to kill QEMU well before then.
 */
export function startDeviceModeUpdate(
	httpPort: number,
	options: ResolvedDeviceModeOptions,
	auth: string = FACTORY_AUTH_HEADER,
): Promise<{ status: number; body: string }> {
	if (!shouldApplyDeviceMode(options)) {
		return Promise.resolve({ status: 200, body: "" });
	}

	const payload: Record<string, string> = {};
	if (options.mode) payload.mode = options.mode;
	for (const [name, value] of Object.entries(options.features)) {
		payload[name] = value;
	}

	return restPost(
		`http://127.0.0.1:${httpPort}/rest/system/device-mode/update`,
		auth,
		payload,
		300_000, // Safety timeout — QEMU kill should resolve this first
	);
}

export async function readDeviceMode(
	httpPort: number,
	auth: string = FACTORY_AUTH_HEADER,
): Promise<Record<string, string>> {
	const { status, body } = await restGet(
		`http://127.0.0.1:${httpPort}/rest/system/device-mode`,
		auth,
		30_000,
	);

	if (status < 200 || status >= 300) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			`Failed to read device-mode: HTTP ${status} - ${body}`,
		);
	}

	let data: unknown;
	try { data = JSON.parse(body); } catch {
		throw new QuickCHRError("PROCESS_FAILED", "Invalid /system/device-mode REST response (not JSON)");
	}

	const record = Array.isArray(data) ? data[0] : data;
	if (!record || typeof record !== "object") {
		throw new QuickCHRError("PROCESS_FAILED", "Invalid /system/device-mode REST response");
	}

	// Guard: /system/resource data instead of device-mode — REST startup race.
	if ("board-name" in (record as Record<string, unknown>) || "architecture-name" in (record as Record<string, unknown>)) {
		throw new QuickCHRError(
			"PROCESS_FAILED",
			"GET /rest/system/device-mode returned system resource data — REST API not fully initialized",
		);
	}

	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(record)) {
		normalized[norm(key)] = toYesNo(value);
	}
	return normalized;
}

export function verifyDeviceMode(
	options: ResolvedDeviceModeOptions,
	actual: Record<string, string>,
): DeviceModeVerification {
	const expected: Record<string, string> = {};
	if (options.mode) {
		expected.mode = norm(options.mode);
	}
	for (const [name, value] of Object.entries(options.features)) {
		expected[norm(name)] = value;
	}

	const mismatches: string[] = [];
	for (const [key, expectedValue] of Object.entries(expected)) {
		const actualValue = actual[key];
		if (!actualValue) {
			mismatches.push(`${key}: expected=${expectedValue}, actual=(missing)`);
			continue;
		}
		const actualNorm = key === "mode" ? norm(actualValue) : toYesNo(actualValue);
		if (actualNorm !== expectedValue) {
			mismatches.push(`${key}: expected=${expectedValue}, actual=${actualNorm}`);
		}
	}

	return {
		ok: mismatches.length === 0,
		mismatches,
		expected,
		actual,
	};
}

/** The `quickchr set` flags that would reproduce this selection, shell-quoted.
 *
 *  Rendered from the *resolved* options, not the raw ones, so the command it prints
 *  is the command that was actually going to run — `mode: "auto"` comes out as the
 *  `rose` it resolves to rather than as an alias the reader has to expand.
 *
 *  Quoted because `resolveDeviceModeOptions()` deliberately passes unknown modes and
 *  features through for forward compatibility (it warns, RouterOS validates), so a
 *  value with a space or a `;` in it reaches this function intact. Unquoted, the
 *  advertised command would silently become a different command. Ordinary values are
 *  returned unquoted, so the common case still reads like something a person typed. */
export function formatDeviceModeFlags(options: ResolvedDeviceModeOptions): string {
	if (options.skip) return "";
	const parts: string[] = [];
	if (options.mode) parts.push(`--device-mode ${shellQuote(options.mode)}`);
	const enable = Object.entries(options.features).filter(([, v]) => v === "yes").map(([k]) => k);
	const disable = Object.entries(options.features).filter(([, v]) => v === "no").map(([k]) => k);
	if (enable.length > 0) parts.push(`--device-mode-enable ${shellQuote(enable.sort().join(","))}`);
	if (disable.length > 0) parts.push(`--device-mode-disable ${shellQuote(disable.sort().join(","))}`);
	return parts.join(" ");
}

/** What a device-mode update would change, read against the guest's current record.
 *
 *  Only the differences — a change that costs a power cycle should say which settings
 *  it is buying, and `expected == actual` rows are noise. Empty means nothing would
 *  move, which is the caller's cue that no power cycle is needed. */
export function describeDeviceModeChange(
	options: ResolvedDeviceModeOptions,
	actual: Record<string, string>,
): string[] {
	// `verifyDeviceMode` stays the single judge of what counts as a mismatch — only the
	// key is read back out of its message, and the values come from the maps it returns.
	const { expected, mismatches } = verifyDeviceMode(options, actual);
	const changed = new Set(mismatches.map((mismatch) => mismatch.split(":")[0]));
	return Object.entries(expected)
		.filter(([key]) => changed.has(key))
		.map(([key, want]) => `${key}: ${actual[key] ?? "(unset)"} -> ${want}`);
}

/** Fold an applied device-mode selection into what `machine.json` already records.
 *
 *  `setDeviceMode()` used to overwrite `state.deviceMode` with the request, so
 *  `set <name> --device-mode-enable container` on a machine provisioned with
 *  `ipsec=yes` left the record claiming ipsec had never been asked for. The guest
 *  still had it: device-mode updates are cumulative, and only the settings named in
 *  a request move. The record has to be cumulative too, or it describes a machine
 *  that does not exist — and `classifyProvisioningRequest()` reads it. */
export function mergeDeviceModeOptions(
	current: DeviceModeOptions | undefined,
	applied: ResolvedDeviceModeOptions,
): DeviceModeOptions {
	if (applied.skip) return current ?? {};
	const enable = new Set(normalizeFeatureList(current?.enable));
	const disable = new Set(normalizeFeatureList(current?.disable));
	for (const [feature, value] of Object.entries(applied.features)) {
		// A feature only ever sits on one side: the newest instruction for it wins.
		enable.delete(feature);
		disable.delete(feature);
		(value === "yes" ? enable : disable).add(feature);
	}
	return {
		mode: applied.mode ?? current?.mode,
		enable: enable.size > 0 ? [...enable].sort() : undefined,
		disable: disable.size > 0 ? [...disable].sort() : undefined,
	};
}

/**
 * How long `applyDeviceMode()` watches the blocking `/system/device-mode/update` request
 * before it cuts the power (#421). A request still open at the end of the window is taken
 * as RouterOS waiting for the power-cycle; any answer inside it (a rejection, an early
 * 2xx, a transport error) is handled as an answer. The window was 2 s. A slow Windows TCG
 * guest (72 s first boot) lost the change when QEMU was killed ~4 s after the POST, so
 * "still open" can just mean RouterOS is still handling the request: the window is 4 s
 * with hardware acceleration and 8 s under TCG. It is one window rather than a race
 * followed by a blind settle sleep, so an answer that arrives late is never cut off by
 * the power cut. RouterOS holds the request open ~5 min, so the wait costs seconds
 * only; it narrows the race, and the post-reboot verification still decides the result.
 * Nothing here retries the update: `attempt-count` survives reboots.
 *
 * `accel` is the running VM's accelerator (`MachineState.lastAccel`), not the host's.
 */
export function deviceModeConfirmWindowMs(accel: string): number {
	return accel === "tcg" ? 8000 : 4000;
}
