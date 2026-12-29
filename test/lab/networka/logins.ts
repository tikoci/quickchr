#!/usr/bin/env bun
/**
 * logins — when does RouterOS refuse an SSH login with the right credentials?
 *
 *   bun run test/lab/networka/logins.ts [--versions 7.24.8,7.25.3,7.26rc4] [--out file.jsonl]
 *
 * One router per version, measured side by side, with OpenSSH and no Networka. Three users:
 * `keyed` has an SSH key and a password, `plain` and `other` only a password. For each
 * `/ip/ssh password-authentication` value and way in:
 *
 *   burst    log in with no pause until the first refusal, or 60 times; then see who else is refused
 *   retry    after a refusal, try again at a fixed interval until a login works
 *   silence  after a refusal, wait, then try once
 *   pace     20 logins at a fixed interval, each time from a full budget
 *   rest     does REST still answer while SSH logins are refused, and for how long does it not?
 *   mixed    once passwords are refused, are keys? And do key logins use up the password's budget?
 *   nw       after a refusal, does `nw run` get in by its own retries? (3 tries, `retry_delay` apart)
 *   both     20 `nw run` for a user with a key while Networka also has a password: a right one, or
 *            the wrong one that `nw config init` leaves in `.env`
 *
 * --only burst,silence,retry,pace,rest,mixed,nw,both picks parts. A login that fails in any other way than
 * by a refusal ends that version's run, and the script exits 1.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getInstanceCredentials, type ChrInstance } from "../../../src/index.ts";
import { argument, Lab, must, parts, reason, recorder, refusedLogin, withRouters } from "./nw.ts";

const record = recorder();
const versions = argument("versions", "7.24.8,7.25.3,7.26rc4").split(",");
const wants = parts(["burst", "silence", "retry", "pace", "rest", "mixed", "nw", "both"]);
/** Longer than any silence that was needed to be let in again. */
const COOL_MS = 30_000;
/** Until a full budget is back. 60 s was enough each time: see the `mixed` records, 10 or 11 again. */
const REFILL_MS = 120_000;
type Way = "key" | "password";

async function measure(chr: ChrInstance, version: string, lab: Lab): Promise<void> {
	const { ssh } = (await chr.descriptor()).services;
	if (!ssh.available) throw new Error("no ssh");
	const key = join(lab.dir, `key-${version}`);
	const password = lab.secret(crypto.randomUUID());
	await must(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "lab", "-f", key]);
	for (const name of ["keyed", "plain", "other"]) await chr.exec(`/user/add name=${name} group=full password="${password}"`);
	await chr.exec(`/user/ssh-keys/add user=keyed key="${readFileSync(`${key}.pub`, "utf8").trim()}"`);
	const askpass = join(lab.dir, "askpass");
	writeFileSync(askpass, `#!/bin/sh\nprintf '%s\\n' "$LAB_PASSWORD"\n`);
	chmodSync(askpass, 0o700);

	const base = ["ssh", "-F", "/dev/null", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10", "-p", String(ssh.port)];
	const login = async (way: Way, user: string) => {
		const auth = way === "key"
			? ["-o", "PreferredAuthentications=publickey", "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none", "-o", "BatchMode=yes", "-i", key]
			: ["-o", "PreferredAuthentications=password", "-o", "PubkeyAuthentication=no", "-o", "NumberOfPasswordPrompts=1"];
		const run = await lab.spawn([...base, ...auth, `${user}@${ssh.host}`, ":put ok"], { env: { SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: "force", LAB_PASSWORD: password } });
		const ok = run.exit === 0 && run.stdout.includes("ok");
		const text = run.stderr.trim();
		// A timeout or a lost connection is not a refusal.
		if (!ok && !refusedLogin(text)) throw new Error(`${way} login of ${user}: exit ${run.exit}, ${text || "no message"}`);
		return { ok, text };
	};
	const burst = async (way: Way, user: string, most = 60) => {
		const t = performance.now();
		for (let n = 0; n < most; n++) {
			const one = await login(way, user);
			if (!one.ok) return { accepted: n, seconds: (performance.now() - t) / 1000, refused: one.text };
		}
		return { accepted: most, seconds: (performance.now() - t) / 1000, refused: null };
	};
	/** Log in until the router refuses. Without a refusal there is no recovery to measure. */
	const refusal = async (way: Way, user: string, before: string) => {
		const { accepted, refused } = await burst(way, user);
		if (refused === null) record("inconclusive", { version, way, before, accepted, why: "no login was refused" });
		return refused === null ? undefined : { accepted };
	};
	const seconds = (n: number) => Number(n.toFixed(1));
	const { http } = chr.ports;
	const rest = getInstanceCredentials(chr.name);
	if (!rest) throw new Error("no credentials for REST");
	// Once and as is: quickchr's own client tries some failures again.
	const Authorization = `Basic ${btoa(`${rest.user}:${rest.password}`)}`;
	const request = async (path: string, body?: object) => {
		const reply = await fetch(`http://127.0.0.1:${http}/rest/${path}`, { method: body ? "POST" : "GET", headers: { Authorization, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10_000) });
		const text = await reply.text();
		return reply.ok ? "ok" : `${reply.status} ${text.slice(0, 120)}`;
	};
	const ask = async () => {
		const failed = (e: unknown) => `no answer: ${e}`;
		return { get: await request("system/identity").catch(failed), execute: await request("execute", { script: ":put ok", "as-string": true }).catch(failed) };
	};
	/** Ask for 20 s, and keep each change of the answer. */
	const watchRest = async () => {
		const t = performance.now();
		const all: { at: number; get: string; execute: string }[] = [];
		while (performance.now() - t < 20_000) {
			all.push({ at: seconds((performance.now() - t) / 1000), ...(await ask()) });
			await Bun.sleep(1000);
		}
		return all.filter((now, i) => now.get !== all[i - 1]?.get || now.execute !== all[i - 1]?.execute);
	};
	record("setup", { version, routeros: ((await chr.rest("/system/resource")) as { version: string }).version, ssh: await chr.rest("/ip/ssh") });

	if (wants("rest")) {
		await chr.exec("/ip/ssh/set password-authentication=yes-if-no-key");
		for (let round = 1; round <= 3; round++) {
			await Bun.sleep(REFILL_MS);
			const start = await refusal("password", "plain", "rest");
			if (!start) continue;
			// Refused SSH logins without a pause, with two REST requests after each: a menu and a command.
			const during: { ssh: "let in" | "refused"; get: string; execute: string }[] = [];
			for (let i = 0; i < 15; i++) {
				const ssh = (await login("password", "plain")).ok ? "let in" : "refused";
				during.push({ ssh, ...(await ask()) });
			}
			record("rest", { version, round, accepted: start.accepted, during, "after the last SSH try, each change": await watchRest() });
		}
	}
	if (wants("mixed")) {
		await chr.exec("/ip/ssh/set password-authentication=yes-if-no-key");
		for (let round = 1; round <= 3; round++) {
			await Bun.sleep(2 * COOL_MS);
			const start = await refusal("password", "plain", "mixed");
			if (!start) continue;
			let marks = "";
			for (let i = 0; i < 5; i++) {
				marks += (await login("key", "keyed")).ok ? "k" : "K";
				marks += (await login("password", "plain")).ok ? "p" : "P";
			}
			let keys = "";
			for (let i = 0; i < 10; i++) keys += (await login("key", "keyed")).ok ? "k" : "K";
			await Bun.sleep(2 * COOL_MS);
			await burst("key", "keyed", 40);
			record("mixed", { version, round, accepted: start.accepted, "after the refusal (k p: let in, K P: refused)": marks, "then keys only": keys, "passwords after 40 key logins": (await burst("password", "plain")).accepted });
		}
	}
	if (wants("nw")) {
		for (const delay of [5, 10]) {
			const nw = await Lab.open({ general: { retry_delay: delay } });
			nw.secret(password);
			try {
				await nw.inventory([{ name: "r1", chr, auth: "password", user: "plain", password }]);
				for (let round = 1; round <= 4; round++) {
					await Bun.sleep(COOL_MS);
					if (!(await refusal("password", "plain", `nw run, retry_delay ${delay}`))) continue;
					const run = await nw.nw(["run", "r1", "/system/identity/print"]);
					record("nw", { version, retry_delay: delay, round, exit: run.exit, seconds: seconds(run.seconds), reason: reason(run), stderr: run.stderr.trim().split("\n").slice(-3) });
				}
				// The usual way in: one `nw run` per command, from a script.
				await Bun.sleep(2 * COOL_MS);
				const took: number[] = [];
				let marks = "";
				for (let i = 0; i < 20; i++) {
					const run = await nw.nw(["run", "r1", "/system/identity/print"]);
					marks += run.exit === 0 ? "." : "X";
					took.push(seconds(run.seconds));
				}
				record("nw-loop", { version, retry_delay: delay, marks, seconds: took });
			} finally {
				await nw.close();
			}
		}
	}
	if (wants("both")) {
		await chr.exec("/ip/ssh/set password-authentication=yes-if-no-key");
		const failures = async () => Number((await chr.exec(`:put [:len [/log/find where message~"login failure"]]`)).output.trim());
		for (const [label, configured] of [["none", ""], ["wrong", "your_password_here"], ["right", password]] as const) {
			const nw = await Lab.open();
			nw.secret(password);
			try {
				await nw.inventory([{ name: "r1", chr, auth: "key", user: "keyed" }]);
				await must(["ssh-add", "-q", "-D"], nw.env);
				await must(["ssh-add", "-q", key], nw.env);
				if (configured) nw.env.NW_PASSWORD_R1 = configured;
				await Bun.sleep(2 * COOL_MS);
				const before = await failures();
				const took: number[] = [];
				let marks = "";
				for (let i = 0; i < 20; i++) {
					const run = await nw.nw(["run", "r1", "/system/identity/print"]);
					marks += run.exit === 0 ? "." : "X";
					took.push(seconds(run.seconds));
				}
				record("both", { version, password: configured ? label : "none", marks, seconds: took, "login failures in the log": (await failures()) - before, "another password user right after": (await login("password", "plain")).ok });
			} finally {
				await nw.close();
			}
		}
	}
	const CASES: [setting: string, way: Way, user: string][] = [
		["yes-if-no-key", "password", "plain"],
		["yes-if-no-key", "key", "keyed"],
		["yes", "password", "plain"],
		["yes", "key", "keyed"],
		["no", "key", "keyed"],
	];
	for (const [setting, way, user] of CASES) {
		await chr.exec(`/ip/ssh/set password-authentication=${setting}`);
		await Bun.sleep(COOL_MS);
		for (let round = 1; wants("burst") && round <= 3; round++) {
			const { accepted, seconds: took, refused } = await burst(way, user);
			const whileRefused = refused === null || round > 1 ? undefined : {
				"other password user": (await login("password", "other")).ok,
				"key user": (await login("key", "keyed")).ok,
				rest: await chr.rest("/system/identity").then(() => true, () => false),
				sshSessions: ((await chr.rest("/user/active")) as { via: string }[]).filter(u => u.via === "ssh").length,
			};
			record("burst", { version, setting, way, round, accepted, seconds: seconds(took), refused, whileRefused });
			await Bun.sleep(COOL_MS);
		}
		// Only these are ever refused, as the bursts show.
		if (way === "key" && setting !== "yes") continue;
		for (const silence of wants("silence") ? [2, 4, 6, 8, 10] : []) {
			const start = await refusal(way, user, `silence of ${silence} s`);
			if (!start) continue;
			await Bun.sleep(silence * 1000);
			record("silence", { version, setting, way, accepted: start.accepted, silence, thenOk: (await login(way, user)).ok });
			await Bun.sleep(COOL_MS);
		}
		// The rest once is enough: the setting only decides who is counted.
		if (setting !== "yes-if-no-key") continue;
		for (const interval of wants("retry") ? [1, 2, 5] : []) {
			const start = await refusal(way, user, `retry every ${interval} s`);
			if (!start) continue;
			const t = performance.now();
			let tries = 0;
			let ok = false;
			while (!ok && performance.now() - t < 120_000) {
				await Bun.sleep(interval * 1000);
				tries++;
				ok = (await login(way, user)).ok;
			}
			record("retry", { version, setting, way, accepted: start.accepted, interval, tries, letInAfter: ok ? seconds((performance.now() - t) / 1000) : null });
			await Bun.sleep(COOL_MS);
		}
		// No REST request until the last one is done: in one run the next request then got a 500.
		for (const interval of wants("pace") ? [0.5, 1, 2] : []) {
			await Bun.sleep(REFILL_MS);
			let marks = "";
			for (let i = 0; i < 20; i++) {
				const t = performance.now();
				marks += (await login(way, user)).ok ? "." : "X";
				await Bun.sleep(Math.max(0, interval * 1000 - (performance.now() - t)));
			}
			record("pace", { version, setting, way, interval, silenceBefore: REFILL_MS / 1000, marks });
		}
		if (wants("pace")) record("rest-after-pace", { version, "each change": await watchRest() });
	}
	record("log", { version, lines: (await chr.exec(`/log/print where message~"login failure|denied|ssh" and !(message~"logged")`)).output.trim().split("\n").slice(-3) });
}

await withRouters(versions.map(version => ({ role: `logins-${version.replaceAll(".", "-")}`, version })), async chrs => {
	const lab = await Lab.open();
	try {
		await Promise.all(chrs.map((chr, i) => measure(chr, versions[i] ?? "", lab).catch((e: unknown) => {
			// The other versions go on, but the run as a whole has failed.
			record("error", { version: versions[i], error: String(e) });
			process.exitCode = 1;
		})));
	} finally {
		await lab.close();
	}
});
