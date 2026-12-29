/**
 * Shared harness for the Networka lab: a private Networka install and configuration, the
 * routers it runs against, and a way to run `nw` and keep what it said.
 *
 * Nothing here touches the real `~/.config/networka` or `~/.ssh`. Everything lives in one
 * temporary directory, removed by `close()`:
 *
 *   venv/      Networka, installed with uv at the version asked for
 *   config/    config.yml, devices/, groups/, sequences/ (passed with --config)
 *   home/      HOME and the XDG directories for `nw`
 *   agent.sock a private ssh-agent holding the routers' keys
 *
 * OpenSSH takes the home directory from the password database, not from $HOME, so changing HOME
 * does not hide the real `~/.ssh/config` and `known_hosts`. `ssh_config_file: false` and
 * `ssh_strict_host_key_checking: false` do. Keys come from the private agent for the same
 * reason. Passwords go through NW_PASSWORD_<DEVICE>, never through devices.yml.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getInstanceCredentials, QuickCHR, type ChrInstance, type StartOptions } from "../../../src/index.ts";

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

export class Lab {
	readonly dir = mkdtempSync(join(tmpdir(), "networka-lab-"));
	readonly config = join(this.dir, "config");
	readonly env: Record<string, string>;
	#agent: Bun.Subprocess | undefined;
	#secrets = new Set<string>();
	readonly options: LabOptions;

	private constructor(options: LabOptions) {
		this.options = options;
		openLabs.add(this);
		const home = join(this.dir, "home");
		for (const d of ["bin", "home", "config/devices", "config/groups", "config/sequences"]) mkdirSync(join(this.dir, d), { recursive: true, mode: 0o700 });
		const { NW_CONFIG_DIR: _config, SSH_AUTH_SOCK: _agent, ...inherited } = process.env as Record<string, string>;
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

	async spawn(argv: string[], { env = {}, timeout = 300_000, cwd }: { env?: Record<string, string>; timeout?: number; cwd?: string } = {}): Promise<Run> {
		const t = performance.now();
		const p = Bun.spawn(argv, { cwd: cwd ?? this.dir, env: { ...this.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout });
		const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		return { exit, seconds: (performance.now() - t) / 1000, stdout: this.redact(stdout), stderr: this.redact(stderr) };
	}

	/** `nw <args> --config <private config>`. */
	nw(args: string[], options: Parameters<Lab["spawn"]>[1] = {}): Promise<Run> {
		return this.spawn([join(this.dir, "venv/bin/nw"), ...args, "--config", this.config], options);
	}

	/**
	 * `nw` with every byte of its SSH session logged. Returns what passed from the first moment
	 * the text `from` was sent.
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
			const start = all.findIndex(([, way, data]) => way === "sent" && data.includes(from));
			const since = all.slice(Math.max(0, start));
			const count = (which: string) => since.reduce((n, [, way, data]) => n + (way === which ? data.length : 0), 0);
			return { run, sent: count("sent"), received: count("received"), bytes: since.map(([t, way, data]) => [t, way, data.length > 300 ? `${data.slice(0, 200)}…(${data.length})…${data.slice(-100)}` : data]) };
		} finally {
			rmSync(wrapper, { force: true });
		}
	}

	async close(): Promise<void> {
		openLabs.delete(this);
		this.#agent?.kill();
		await this.#agent?.exited;
		rmSync(this.dir, { recursive: true, force: true });
	}
}

export async function must(argv: string[], env?: Record<string, string>): Promise<string> {
	const p = Bun.spawn(argv, { env: env ?? process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	if (code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} exited ${code}: ${(err || out).trim().slice(-600)}`);
	return out.trim();
}

/**
 * Start routers, run the body, and remove them whatever happened, also on Ctrl-C.
 * LAB_KEEP=1 leaves them running, for looking around after a run.
 */
export async function withRouters<T>(specs: (Omit<StartOptions, "name"> & { role: string })[], body: (chrs: ChrInstance[]) => Promise<T>): Promise<T> {
	const started: ChrInstance[] = [];
	const cleanUp = async () => {
		for (const chr of started.splice(0)) {
			if (process.env.LAB_KEEP) console.error(`kept ${chr.name}`);
			else await chr.remove().catch((e: unknown) => console.error(`could not remove ${chr.name}: ${e}`));
		}
	};
	const onSignal = () => void Promise.allSettled([cleanUp(), ...[...openLabs].map(lab => lab.close())]).finally(() => process.exit(130));
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		// One after the other: parallel first boots slow each other down and time out.
		for (const { role, ...options } of specs) {
			started.push(await QuickCHR.start({ secureLogin: true, background: true, ...options, name: `lab-networka-${role}-${process.pid}` }));
		}
		return await body([...started]);
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await cleanUp();
	}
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

/** The part of `nw run` output that says what went wrong, without the banner lines. */
export function reason(run: Run): string {
	return `${run.stdout}\n${run.stderr}`.split("\n").filter(l => /FAIL|error/i.test(l)).join(" | ").trim().slice(0, 300);
}
