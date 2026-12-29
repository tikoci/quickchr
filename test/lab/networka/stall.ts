#!/usr/bin/env bun
/**
 * stall — the benchmark line that "did nothing for about a minute" on Networka 0.10.0.
 *
 *   bun run test/lab/networka/stall.ts [--version 7.25.3] [--out file.jsonl]
 *
 * What was seen once: a line of 30 commands, about 3,500 characters, sent with a password login,
 * ended after about a minute with nothing applied and nothing printed (`-o raw`). Candidates, each
 * tried on its own, on 0.10.0 and 0.10.1: the length of the line, a password login, and a password
 * login that RouterOS refuses because of the logins before it.
 *
 *   length   the length at which a line stops working, with a key login
 *   login    the line itself, with a key and a password, on both versions, for one router name of
 *            which that rule says that it hangs and one that it works
 *   name     the same line for router names of which the rule in wrap.ts says that it hangs or works
 *
 * --only length|login|name picks a part.
 */
import type { ChrInstance } from "../../../src/index.ts";
import { argument, Lab, parts, promptLength, reason, recorder, refusedLogin, spacesAtTheEdge, withRouters } from "./nw.ts";

const record = recorder();
const version = argument("version", "7.25.3");
const route = (i: number) => `/ip/route/add dst-address=203.0.113.${i}/32 gateway=192.0.2.1 distance=${i} scope=10 target-scope=10 comment="probe number ${i} via ISP 1"`;
const wants = parts(["length", "login", "name"]);
const LINE = Array.from({ length: 30 }, (_, i) => route(i + 1)).join("; ");

/** Two names for which the rule in wrap.ts says the same for both users: hangs, and works. */
const NAMES = ["r".repeat(12), "r".repeat(10)] as const;
const routes = async (c: ChrInstance) => Number((await c.exec("/ip/route/print count-only where static")).output.trim());

// `login` has a router for each version, so that the two can run side by side.
await withRouters(["stall", ...(wants("login") ? ["stall2"] : [])].map(role => ({ role, version })), async chrs => {
	const [chr] = chrs;
	if (!chr) throw new Error("no router");
	if (wants("length")) await length(chr);
	if (wants("name")) await names(chr);
	if (!wants("login")) return;
	// Both must end before the routers go, also when one fails.
	const ended = await Promise.allSettled(chrs.map((c, i) => login(c, i === 0 ? "0.10.0" : "0.10.1")));
	const errors = ended.flatMap(e => e.status === "rejected" ? [e.reason] : []);
	if (errors.length) throw new AggregateError(errors, errors.map(e => e instanceof Error ? e.message : String(e)).join("; "));
});

async function login(chr: ChrInstance, networka: string): Promise<void> {
	const password = crypto.randomUUID();
	await chr.exec(`/user/add name=plain group=full password="${password}"`);
	// Networka's own default timeouts: this is about how long a failure takes.
	const lab = await Lab.open({ networka, commandTimeout: 60 });
	try {
		lab.secret(password);
		// Keys first: they do not use up the budget for password logins (logins.ts, `mixed`).
		for (const auth of ["key", "password"] as const) {
			await lab.inventory([{ name: "r1", chr, auth, ...(auth === "password" ? { user: "plain", password } : {}) }]);
			const { ssh } = (await chr.descriptor()).services;
			if (!ssh.available) throw new Error("no SSH service");
			const user = auth === "password" ? "plain" : ssh.auth.username;
			const one = async (label: string, mode: string, identity: string) => {
				// Nothing before `nw`: a slow request would give RouterOS time to accept logins again.
				const run = await lab.nw(["run", "r1", LINE, "-o", mode]);
				// After refused logins the first REST request can get a 500 (logins.ts, `pace`).
				await chr.rest("/system/identity").catch(() => {});
				const prompt = promptLength(user, identity);
				record("line", { networka, auth, label, mode, identity, prompt, predicted: spacesAtTheEdge(LINE, prompt).length ? "hangs" : "works", characters: LINE.length, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), routes: await routes(chr), stdout: run.stdout.trim().slice(0, 200), stderr: run.stderr.trim().slice(0, 300), reason: reason(run) });
				await chr.exec("/ip/route/remove [find static]");
			};
			for (const identity of NAMES) {
				await chr.exec(`/system/identity/set name=${identity}`);
				await one("first login", "raw", identity);
			}
			// Use up the logins, the way a script with one `nw run` per command does.
			let marks = "";
			for (let i = 0; i < 14 && !marks.endsWith("X"); i++) marks += (await lab.nw(["run", "r1", "/system/identity/print", "-o", "raw"])).exit === 0 ? "." : "X";
			record("loop", { networka, auth, marks });
			if (auth === "key") continue;
			// Refused now: how long does nw try, and what does it say?
			for (const mode of ["raw", "default"]) {
				let refused = false;
				for (let n = 0; n < 14 && !refused; n++) refused = refusedLogin((await lab.spawn(["ssh", "-F", "/dev/null", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "PubkeyAuthentication=no", "-o", "NumberOfPasswordPrompts=1", "-p", String(ssh.port), `plain@${ssh.host}`, ":put ok"], { env: { SSH_ASKPASS_REQUIRE: "force", SSH_ASKPASS: await askpass(lab), LAB_PASSWORD: password } })).stderr);
				if (!refused) throw new Error("14 password logins and none refused: nothing to measure after the limit");
				await one("after the limit", mode, NAMES[1]);
			}
		}
	} finally {
		await lab.close();
	}
}

/** If the screen edge is the cause, a longer or shorter router name alone decides what happens. */
async function names(chr: ChrInstance): Promise<void> {
	const prompts = Array.from({ length: 78 }, (_, i) => i + 12);
	record("prediction", { characters: LINE.length, "prompt lengths": `${prompts[0]}-${prompts.at(-1)}`, hangs: prompts.filter(p => spacesAtTheEdge(LINE, p).length).length, of: prompts.length });
	const lab = await Lab.open({ commandTimeout: 15 });
	try {
		await lab.inventory([{ name: "r1", chr, auth: "key" }]);
		const { ssh } = (await chr.descriptor()).services;
		if (!ssh.available) throw new Error("no SSH service");
		for (let n = 1; n <= 16; n++) {
			const identity = "r".repeat(n);
			await chr.exec(`/system/identity/set name=${identity}`);
			await chr.exec("/ip/route/remove [find static]");
			const predicted = spacesAtTheEdge(LINE, promptLength(ssh.auth.username, identity)).length ? "hangs" : "works";
			const run = await lab.nw(["run", "r1", LINE, "-o", "raw"]);
			record("name", { identity, predicted, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), routes: await routes(chr) });
		}
	} finally {
		await chr.exec("/ip/route/remove [find static]");
		await lab.close();
	}
}

/** Lines of growing length: the longest that works, and what passes when one does not. */
async function length(chr: ChrInstance): Promise<void> {
	const lab = await Lab.open({ commandTimeout: 8 });
	try {
		await lab.inventory([{ name: "r1", chr, auth: "key" }]);
		const works = async (kind: string, command: string) => {
			const { run, bytes, sent, received } = await lab.tapped(["run", "r1", command, "-o", "raw"], command.slice(0, 5));
			const last = bytes.filter(([, way]) => way === "received").at(-1)?.[2] ?? "";
			record("length", { kind, characters: command.length, exit: run.exit, seconds: Number(run.seconds.toFixed(1)), sent, received, returnSent: bytes.some(([, way, data]) => way === "sent" && data.endsWith("\r")), ...(run.exit ? { lastFromRouter: last.slice(-120) } : {}) });
			return run.exit === 0;
		};
		const kinds: [string, (n: number) => string][] = [
			["one long word", n => `:put "${"x".repeat(n - 7)}"`],
			["words", n => `:put "${"word ".repeat(Math.ceil(n / 5)).slice(0, n - 8)}."`],
			["many short commands", n => { let s = ":put 1"; while (s.length + 8 <= n) s += "; :put 1"; return s.padEnd(n, ";"); }],
		];
		for (const [kind, make] of kinds) {
			let good = 500;
			let bad = 8000;
			if (!(await works(kind, make(good))) || await works(kind, make(bad))) continue;
			while (bad - good > 1) {
				const middle = Math.floor((good + bad) / 2);
				if (await works(kind, make(middle))) good = middle;
				else bad = middle;
			}
			record("threshold", { kind, longestThatWorks: good, shortestThatHangs: bad });
			// The same line without Networka, on a terminal of the same size and without one.
			const { ssh } = (await chr.descriptor()).services;
			if (!ssh.available) throw new Error("no SSH service");
			const plain = await lab.spawn(["ssh", "-F", "none", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-p", String(ssh.port), `${ssh.auth.username}@${ssh.host}`, make(bad)], { timeout: 15_000 });
			record("plain-ssh", { kind, characters: bad, exit: plain.exit, seconds: Number(plain.seconds.toFixed(1)), replyCharacters: plain.stdout.trim().length });
		}
	} finally {
		await lab.close();
	}
}

async function askpass(lab: Lab): Promise<string> {
	const file = `${lab.dir}/askpass`;
	await Bun.write(file, `#!/bin/sh\nprintf '%s\\n' "$LAB_PASSWORD"\n`);
	await Bun.$`chmod 700 ${file}`.quiet();
	return file;
}
