/**
 * Shared harness for the Networka lab: a private Networka install and configuration, the
 * routers it runs against, and a way to run `nw` and keep what it said.
 *
 * Nothing here touches the real `~/.config/networka`, and nothing writes to `~/.ssh`. Everything
 * lives in one temporary directory, removed by `close()`:
 *
 *   venv/      Networka, installed with uv at the version asked for
 *   config/    config.yml, devices/, groups/, sequences/ (passed with --config)
 *   home/      HOME and the XDG directories for `nw`
 *   agent.sock a private ssh-agent holding the routers' keys
 *
 * OpenSSH takes the home directory from the password database, not from $HOME, so changing HOME
 * does not hide the real `~/.ssh/config` and `known_hosts`. `ssh_config_file: false` and
 * `ssh_strict_host_key_checking: false` do. Keys come from the private agent for the same
 * reason. One thing stays: if you have a key with a default name (`~/.ssh/id_ed25519`, …), OpenSSH
 * offers it to the lab's routers too. Passwords go through NW_PASSWORD_<DEVICE>, never through
 * devices.yml, and NW_* variables from outside are dropped.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getInstanceCredentials, QuickCHR, removeNamedSocket, type ChrInstance, type StartOptions } from "../../../src/index.ts";

export const NETWORKA = "0.10.1";

export interface Run {
	exit: number;
	seconds: number;
	stdout: string;
	stderr: string;
}

export interface Router {
	name: string;
	chr: ChrInstance;
	/** `key` logs in as quickchr's managed user through the private agent; `password` sends one. */
	auth: "key" | "password";
	user?: string | undefined;
	password?: string | undefined;
	groups?: string[] | undefined;
}

export interface LabOptions {
	networka?: string | undefined;
	/** Replaces Networka's pinned scrapli, e.g. "2026.12.26". */
	scrapli?: string | undefined;
	commandTimeout?: number | undefined;
	/** Extra lines for `general:` in config.yml. */
	general?: Record<string, string | number | boolean> | undefined;
}

const openLabs = new Set<Lab>();
const children = new Set<Bun.Subprocess>();
/** Set by Ctrl-C or SIGTERM. Nothing new starts after it, or it would outlive the cleanup. */
let interrupted = false;
const goOn = () => { if (interrupted) throw new Error("interrupted"); };
/** Remember a child until it ends, so that a signal can end it. */
const tracked = <T extends Bun.Subprocess>(child: T): T => {
	children.add(child);
	void child.exited.then(() => children.delete(child));
	return child;
};

export class Lab {
	readonly dir = mkdtempSync(join(tmpdir(), "networka-lab-"));
	readonly config = join(this.dir, "config");
	readonly env: Record<string, string>;
	#agent: Bun.Subprocess | undefined;
	#secrets = new Set<string>();
	#onClose: (() => void)[] = [];
	#closing: Promise<void> | undefined;
	readonly options: LabOptions;

	private constructor(options: LabOptions) {
		this.options = options;
		openLabs.add(this);
		const home = join(this.dir, "home");
		for (const d of ["bin", "home", "config/devices", "config/groups", "config/sequences"]) mkdirSync(join(this.dir, d), { recursive: true, mode: 0o700 });
		// No NW_* from outside: NW_PASSWORD_DEFAULT, say, would give a key-only device a password.
		const inherited = Object.fromEntries(Object.entries(process.env as Record<string, string>).filter(([name]) => !name.startsWith("NW_")));
		this.env = {
			...inherited,
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
			XDG_DATA_HOME: join(home, ".local/share"),
			XDG_STATE_HOME: join(home, ".local/state"),
			PATH: [join(this.dir, "bin"), inherited.PATH ?? ""].join(delimiter),
			COLUMNS: "200",
			NO_COLOR: "1",
			SSH_AUTH_SOCK: join(this.dir, "agent.sock"),
		};
	}

	static async open(options: LabOptions = {}): Promise<Lab> {
		const lab = new Lab(options);
		try {
			await lab.#install();
			goOn();
			lab.#agent = Bun.spawn(["ssh-agent", "-D", "-a", lab.env.SSH_AUTH_SOCK ?? ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			const general = {
				ssh_config_file: false,
				ssh_strict_host_key_checking: false,
				command_timeout: options.commandTimeout ?? 10,
				backup_dir: join(lab.dir, "backups"),
				results_dir: join(lab.dir, "results"),
				...options.general,
			};
			writeFileSync(join(lab.config, "config.yml"), `general:\n${Object.entries(general).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}\n`).join("")}`);
			return lab;
		} catch (error) {
			await lab.close();
			throw error;
		}
	}

	async #install(): Promise<void> {
		const { networka = NETWORKA, scrapli } = this.options;
		const venv = join(this.dir, "venv");
		// The real HOME here, so uv uses its normal download cache.
		await must(["uv", "venv", "-q", "--python", ">=3.12", venv]);
		await must(["uv", "pip", "install", "-q", "--python", venv, `networka==${networka}`]);
		// Networka pins scrapli exactly, so another one goes in past the resolver.
		if (scrapli) await must(["uv", "pip", "install", "-q", "--python", venv, "--no-deps", `scrapli==${scrapli}`]);
	}

	get python(): string {
		return join(this.dir, "venv/bin/python");
	}

	/** Write the inventory for these routers, and load their keys into the private agent. */
	async inventory(routers: Router[], groups: Record<string, string[]> = {}): Promise<void> {
		let devices = "devices:\n";
		for (const r of routers) {
			const { ssh } = (await r.chr.descriptor()).services;
			if (!ssh.available) throw new Error(`${r.name}: no SSH service`);
			const login = getInstanceCredentials(r.chr.name);
			const user = r.user ?? ssh.auth.username;
			devices += `  ${r.name}:\n    host: ${ssh.host}\n    port: ${ssh.port}\n    device_type: mikrotik_routeros\n    user: ${JSON.stringify(user)}\n`;
			const variable = `NW_PASSWORD_${r.name.toUpperCase().replaceAll("-", "_")}`;
			delete this.env[variable];
			if (login?.password) this.#secrets.add(login.password);
			if (r.auth === "password") {
				const password = r.password ?? login?.password ?? "";
				this.env[variable] = password;
				if (password) this.#secrets.add(password);
			} else {
				if (!ssh.auth.privateKeyPath) throw new Error(`${r.name}: no verified key`);
				await must(["ssh-add", "-q", ssh.auth.privateKeyPath], this.env);
			}
		}
		writeFileSync(join(this.config, "devices/lab.yml"), devices, { mode: 0o600 });
		const lines = Object.entries(groups).map(([name, members]) => `  ${name}:\n    members: [${members.join(", ")}]\n`);
		writeFileSync(join(this.config, "groups/lab.yml"), lines.length ? `groups:\n${lines.join("")}` : "groups: {}\n");
	}

	/** Sequences for every platform: name → commands. */
	sequences(all: Record<string, string[]>): void {
		mkdirSync(join(this.config, "sequences/mikrotik_routeros"), { recursive: true });
		const body = Object.entries(all).map(([name, commands]) => `  ${name}:\n    description: lab\n    commands:\n${commands.map(c => `      - ${JSON.stringify(c)}\n`).join("")}`).join("");
		writeFileSync(join(this.config, "sequences/mikrotik_routeros/lab.yml"), `sequences:\n${body}`);
	}

	/** Hide every password this lab knows, and where this machine keeps things. */
	redact(text: string): string {
		let out = text;
		for (const s of this.#secrets) out = out.replaceAll(s, "***");
		return out.replaceAll(this.dir, "<lab>").replaceAll(homedir(), "~");
	}

	/** Hide one more value from everything the lab prints. */
	secret(value: string): string {
		this.#secrets.add(value);
		return value;
	}

	async spawn(argv: string[], { env = {}, timeout = 300_000, cwd, stdin }: { env?: Record<string, string>; timeout?: number; cwd?: string; stdin?: string } = {}): Promise<Run> {
		const t = performance.now();
		goOn();
		const p = tracked(Bun.spawn(argv, { cwd: cwd ?? this.dir, env: { ...this.env, ...env }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout }));
		const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		return { exit, seconds: (performance.now() - t) / 1000, stdout: this.redact(stdout), stderr: this.redact(stderr) };
	}

	/** `nw <args> --config <private config>`. */
	nw(args: string[], options: Parameters<Lab["spawn"]>[1] = {}): Promise<Run> {
		return this.spawn([join(this.dir, "venv/bin/nw"), ...args, "--config", this.config], options);
	}

	/**
	 * `nw` with every byte of its SSH session logged. Returns what passed from the first moment
	 * the text `from` was sent. That text may be spread over several reads.
	 */
	async tapped(args: string[], from: string): Promise<{ run: Run; bytes: [seconds: number, way: "sent" | "received", data: string][]; sent: number; received: number }> {
		const log = join(this.dir, "tap.jsonl");
		const wrapper = join(this.dir, "bin/ssh");
		writeFileSync(log, "");
		writeFileSync(wrapper, `#!/bin/sh\nexec "${this.python}" "${join(import.meta.dir, "tap.py")}" "$@"\n`);
		chmodSync(wrapper, 0o755);
		try {
			const run = await this.nw(args, { env: { TAP_LOG: log } });
			const all = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l) as [number, "sent" | "received", string]);
			const start = sentAt(all, from);
			if (start < 0) throw new Error(`nw never sent ${JSON.stringify(from)} (exit ${run.exit}): ${reason(run)}`);
			const since = all.slice(start);
			const count = (which: string) => since.reduce((n, [, way, data]) => n + (way === which ? data.length : 0), 0);
			return { run, sent: count("sent"), received: count("received"), bytes: since.map(([t, way, data]) => [t, way, data.length > 300 ? `${data.slice(0, 200)}…(${data.length})…${data.slice(-100)}` : data]) };
		} finally {
			rmSync(wrapper, { force: true });
		}
	}

	/** scrapli_echo.py: one JSON object per command. A hang is one of those; a crash or no login throws. */
	async scrapliEcho(host: string, port: number, user: string, platform: string, cases: unknown[]): Promise<{ results: Record<string, unknown>[]; stderr: string }> {
		const run = await this.spawn([this.python, join(import.meta.dir, "scrapli_echo.py"), host, String(port), user, platform], { stdin: JSON.stringify(cases) });
		const results = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
		if (run.exit !== 0 || results.length !== cases.length) throw new Error(`scrapli_echo.py exited ${run.exit} after ${run.seconds.toFixed(0)} s with ${results.length} of ${cases.length} results: ${run.stderr.trim().slice(-600)}`);
		return { results, stderr: run.stderr.trim() };
	}

	/** Something else to stop with this lab, also on Ctrl-C. */
	onClose(stop: () => void): void {
		this.#onClose.push(stop);
	}

	/** The same promise for every caller: on a signal, the script and the signal handler both close. */
	close(): Promise<void> {
		this.#closing ??= this.#close();
		return this.#closing;
	}

	async #close(): Promise<void> {
		for (const stop of this.#onClose.splice(0)) stop();
		this.#agent?.kill();
		await this.#agent?.exited;
		rmSync(this.dir, { recursive: true, force: true });
		// Last, so that the signal handler waits for a close that is under way.
		openLabs.delete(this);
	}
}

/** The read in which the text `from` begins to be sent, or -1. The text may go on in later reads. */
export function sentAt(reads: [seconds: number, way: "sent" | "received", data: string][], from: string): number {
	const at = reads.map(([, way, data]) => (way === "sent" ? data : "")).join("").indexOf(from);
	if (at < 0) return -1;
	let passed = 0;
	return reads.findIndex(([, way, data]) => {
		if (way === "sent") passed += data.length;
		return passed > at;
	});
}

/** Run a command that has to work. The time limit leaves room for a first download of Networka. */
export async function must(argv: string[], env?: Record<string, string>, timeout = 600_000): Promise<string> {
	goOn();
	const t = performance.now();
	const p = tracked(Bun.spawn(argv, { env: env ?? process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout }));
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	if (code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} exited ${code} after ${((performance.now() - t) / 1000).toFixed(0)} s: ${(err || out).trim().slice(-600)}`);
	return out.trim();
}

/**
 * Start routers, run the body, and remove everything whatever happened, also on Ctrl-C: the
 * machines, the named links between them, and every lab still open.
 * LAB_KEEP=1 leaves the machines running, for looking around after a run.
 */
export async function withRouters<T>(specs: (Omit<StartOptions, "name"> & { role: string })[], body: (chrs: ChrInstance[]) => Promise<T>): Promise<T> {
	// By name, because a machine runs before QuickCHR.start() returns its handle.
	const names: string[] = [];
	const links = new Set(specs.flatMap(s => s.networks ?? []).flatMap(n => (typeof n === "object" && n.type === "socket" && "name" in n ? [n.name] : [])));
	let starting: Promise<unknown> = Promise.resolve();
	const removeMachines = async () => {
		for (const name of names) {
			if (process.env.LAB_KEEP) console.error(`kept ${name}`);
			else await QuickCHR.get(name)?.remove().catch((e: unknown) => console.error(`could not remove ${name}: ${e}`));
		}
	};
	const cleanUp = async () => {
		await Promise.allSettled([...openLabs].map(lab => lab.close()));
		await removeMachines();
		if (!process.env.LAB_KEEP) for (const link of links) removeNamedSocket(link);
	};
	const onSignal = () => void (async () => {
		interrupted = true;
		// First, because uv or nw would write into a directory that is being removed.
		for (const child of children) child.kill();
		await Promise.all([...children].map(child => child.exited));
		await removeMachines();
		// A start that was under way fails now. What it left behind goes in the second round.
		await starting.catch(() => {});
		await cleanUp();
	})().catch((e: unknown) => console.error(String(e))).finally(() => process.exit(130));
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		const started: ChrInstance[] = [];
		// One after the other: parallel first boots slow each other down and time out.
		for (const { role, ...options } of specs) {
			const name = `lab-networka-${role}-${process.pid}`;
			goOn();
			names.push(name);
			const start = QuickCHR.start({ secureLogin: true, background: true, ...options, name });
			starting = start;
			started.push(await start);
		}
		return await body(started);
	} finally {
		await cleanUp();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

/** `--only a,b`: the parts of a script to run. A part that does not exist is an error. */
export function parts(all: string[]): (part: string) => boolean {
	const only = argument("only", all.join(",")).split(",");
	const unknown = only.filter(part => !all.includes(part));
	if (unknown.length) throw new Error(`--only ${unknown.join(",")}: there is ${all.join(", ")}`);
	return part => only.includes(part);
}

/** The width of the terminal that Networka asks RouterOS for. */
const COLUMNS = 511;

/** The length of RouterOS's prompt, which is part of the first screen row. */
export const promptLength = (user: string, identity: string): number => `[${user}@${identity}] > `.length;

/** The spaces after which the router breaks the echo of a command: their positions in it. */
export function spacesAtTheEdge(command: string, prompt: number): number[] {
	const at: number[] = [];
	for (let i = COLUMNS - prompt - 1; i < command.length - 1; i += COLUMNS) if (command[i] === " ") at.push(i);
	return at;
}

/** Print a result, and append it to `--out <file>` as one JSON line. */
export function recorder(): (event: string, data: Record<string, unknown>) => void {
	const at = process.argv.indexOf("--out");
	const file = at > 0 ? process.argv[at + 1] : undefined;
	const lines: string[] = [];
	return (event, data) => {
		const line = JSON.stringify({ event, ...data });
		console.log(line);
		if (!file) return;
		lines.push(line);
		writeFileSync(file, `${lines.join("\n")}\n`);
	};
}

export function argument(name: string, fallback: string): string {
	const at = process.argv.indexOf(`--${name}`);
	return at > 0 ? (process.argv[at + 1] ?? fallback) : fallback;
}

/**
 * The JSON events of `nw run -o json`. Networka writes its log lines to stdout too, so
 * `noise` holds whatever was not an event.
 */
export function events(run: Run): { list: { event: string; cmd?: string; output?: string; error?: string }[]; noise: string } {
	const lines = run.stdout.trim().split("\n").filter(Boolean);
	return {
		list: lines.filter(l => l.startsWith("{")).map(l => JSON.parse(l)),
		noise: lines.filter(l => !l.startsWith("{")).map(l => l.trim()).join(" "),
	};
}

/** Did the SSH server refuse the login? `ssh: connect to host …: Permission denied` is a local failure. */
export const refusedLogin = (stderr: string): boolean => /^\S+@\S+: Permission denied \([^)]*\)\.?\s*$/m.test(stderr);

/** The part of `nw run` output that says what went wrong, without the banner lines. */
export function reason(run: Run): string {
	return `${run.stdout}\n${run.stderr}`.split("\n").filter(l => /FAIL|error/i.test(l)).join(" | ").trim().slice(0, 300);
}
