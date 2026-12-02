/**
 * Communication channels — QEMU monitor, serial console, QGA (QEMU Guest Agent).
 *
 * Uses Unix domain sockets stored in the machine directory on POSIX. On Windows,
 * launched machines use TCP localhost endpoints derived from portBase; named pipes
 * remain only as the no-portBase fallback path.
 * QGA protocol implementation lives in qga.ts — this module provides
 * the high-level qgaCommand() wrapper with arch guards and path resolution.
 */

import { existsSync } from "node:fs";
import { join, basename } from "node:path";
import { connect } from "node:net";
import type { Arch, ChannelTcpEndpoint, QgaCommand } from "./types.ts";
import { QuickCHRError } from "./types.ts";
import { qgaProbe, qgaRawCommand } from "./qga.ts";
import { qgaKvmWarning } from "./platform.ts";
import { newMonitorPhaseTimings, summarizeMonitorPhases } from "./diagnostics.ts";

/**
 * Resolve the IPC path for a QEMU channel (monitor, serial, qga).
 * On Unix: a .sock file in machineDir.
 * On Windows: a named pipe — both QEMU and Node.js net.connect() recognize \\.\pipe\ paths.
 */
export function channelPath(machineDir: string, channel: "monitor" | "serial" | "qga"): string {
	if (process.platform === "win32") {
		return `\\\\.\\pipe\\quickchr-${basename(machineDir)}-${channel}`;
	}
	return join(machineDir, `${channel}.sock`);
}

/**
 * Resolve the IPC connection options for a QEMU channel.
 * On Windows with a portBase, returns a TCP endpoint (QEMU's Winsock bind() can't handle named pipes).
 * Otherwise returns the socket path string (Unix socket or Windows named pipe fallback).
 */
export function channelEndpoint(
	machineDir: string,
	channel: "monitor" | "serial" | "qga",
	portBase?: number,
): string | ChannelTcpEndpoint {
	if (process.platform === "win32" && portBase !== undefined) {
		const OFFSETS: Record<string, number> = { monitor: 6, serial: 7, qga: 8 };
		return { host: "127.0.0.1", port: portBase + (OFFSETS[channel] ?? 6) };
	}
	return channelPath(machineDir, channel);
}

/** Return true if the channel IPC endpoint can be checked via existsSync (Unix only). */
export function channelFileExists(path: string): boolean {
	if (process.platform === "win32") {
		// Named pipes don't appear as regular filesystem entries — let connect() fail instead.
		return true;
	}
	return existsSync(path);
}

/**
 * Monitor budgets (issue #80). Fast queries (`info status`, `info snapshots`,
 * `cont`) answer in milliseconds; snapshot operations write guest RAM plus
 * disk delta and stall on host disk/load instead. Measured on Linux/KVM x86
 * CHR 7.25 (512 MiB guest): savevm ~210–280 ms, loadvm ~170 ms, delvm ≤15 ms —
 * sub-second on a fast host — while loaded CI legs (windows-x86 TCG,
 * macos-x86 HVF) intermittently blow past 5 s with a healthy channel (command
 * accepted, partial bytes streamed, final prompt missed). The snapshot
 * budgets sit 12–24× above that 5 s failure point and inside the 180 s test
 * body headroom, so a hung op still leaves room for forensics.
 */
export const MONITOR_FAST_QUERY_TIMEOUT_MS = 5000;
export const MONITOR_SAVEVM_TIMEOUT_MS = 120_000;
export const MONITOR_LOADVM_TIMEOUT_MS = 120_000;
export const MONITOR_DELVM_TIMEOUT_MS = 60_000;
/** Per-command budget for a `fault()` / `faults()` session (#369). Each command is a
 *  millisecond-scale filter change or read, but the windows-x86 TCG leg twice gave no
 *  prompt at all within 5 s right after a two-way drop was lifted, while two CHRs
 *  renegotiated LACP (runs 46782987405, 46784568862). On an idle CHR on the same runner,
 *  102 back-to-back monitor connections and sessions all answered within 10 ms, including
 *  after that filter change (probe run 46794639948). That points at a loaded main loop,
 *  the pattern above, not at the connection. */
export const MONITOR_FAULT_TIMEOUT_MS = 30_000;

/** Strip ANSI escapes and the monitor's per-character command echo, leaving
 *  just the response body. The echo hid real errors from callers: QEMU renders
 *  the typed command as incremental `cmd\x1b[K\x1b[D…` fragments before the
 *  first newline, so an `Error: …` response never appeared at string start and
 *  `savevm`/`loadvm` failures were silently swallowed (#31). */
export function cleanMonitorResponse(raw: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are the point
	const noAnsi = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
	const lines = noAnsi.split(/\r?\n/);
	// Everything before the first newline is the echoed command; the response
	// (possibly multi-line, possibly empty) follows.
	return lines.slice(1).join("\n").trim();
}

/** Send a command to the QEMU monitor and return the cleaned response
 *  (command echo and ANSI control sequences stripped — see cleanMonitorResponse).
 *
 *  By default a socket that closes after the command was written resolves with what
 *  arrived, because that is how `quit` ends. `requirePrompt` makes that close an error
 *  instead: for a command whose success is an empty reply (`set_link`), a close before
 *  the next `(qemu)` prompt is not evidence the command ran (#334 review). */
export async function monitorCommand(
	machineDir: string,
	command: string,
	timeoutMs: number = MONITOR_FAST_QUERY_TIMEOUT_MS,
	portBase?: number,
	options?: { requirePrompt?: boolean | undefined },
): Promise<string> {
	const socketPath = channelPath(machineDir, "monitor");
	if (!channelFileExists(socketPath)) {
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			"Monitor socket not found — is the machine running in background mode?",
		);
	}

	const endpoint = channelEndpoint(machineDir, "monitor", portBase);

	return new Promise((resolve, reject) => {
		// Per-phase timings so a timeout says *where* the round-trip stalled rather
		// than just that it did (#80). Only read on the timeout path — a successful
		// command pays nothing but a few Date.now() calls.
		const started = Date.now();
		const phases = newMonitorPhaseTimings();
		const since = () => Date.now() - started;

		const timeout = setTimeout(() => {
			socket.destroy();
			reject(new QuickCHRError(
				"BOOT_TIMEOUT",
				`Monitor command timed out after ${timeoutMs}ms: "${command}" — ${summarizeMonitorPhases(phases)}`,
			));
		}, timeoutMs);

		let buffer = "";
		let sentCommand = false;

		const socket = typeof endpoint === "string"
			? connect({ path: endpoint })
			: connect(endpoint.port, endpoint.host);

		socket.on("connect", () => { phases.connectedAtMs = since(); });

		socket.on("data", (data) => {
			phases.bytesReceived += data.length;
			phases.firstByteAtMs ??= since();
			if (sentCommand) phases.responseFirstByteAtMs ??= since();
			buffer += data.toString();
			// Wait for the (qemu) prompt before sending command
			if (!sentCommand && buffer.includes("(qemu)")) {
				sentCommand = true;
				phases.promptAtMs = since();
				buffer = "";
				socket.write(command + "\n");
				phases.commandWrittenAtMs = since();
			} else if (sentCommand && buffer.includes("(qemu)")) {
				// Got response — strip the prompt, the command echo, and ANSI noise
				clearTimeout(timeout);
				const response = cleanMonitorResponse(buffer.replace(/\(qemu\)\s*/g, ""));
				socket.destroy();
				resolve(response);
			}
		});

		// When the socket closes after we've already sent the command, QEMU exited.
		// This is the normal outcome for `quit` — no further (qemu) prompt is sent.
		socket.on("close", () => {
			clearTimeout(timeout);
			if (sentCommand && options?.requirePrompt) {
				reject(new QuickCHRError(
					"PROCESS_FAILED",
					`Monitor closed after "${command}" was sent, before QEMU answered — ${summarizeMonitorPhases(phases)}`,
				));
			} else if (sentCommand) {
				resolve(cleanMonitorResponse(buffer.replace(/\(qemu\)\s*/g, "")));
			} else {
				reject(new QuickCHRError(
					"MACHINE_STOPPED",
					`Monitor socket closed before command could be sent — ${summarizeMonitorPhases(phases)}`,
				));
			}
		});

		socket.on("error", (err) => {
			clearTimeout(timeout);
			const code = (err as NodeJS.ErrnoException).code;
			// ENOENT = named pipe not found (Windows); ECONNREFUSED = server not listening
			if (code === "ENOENT" || code === "ECONNREFUSED") {
				reject(new QuickCHRError("MACHINE_STOPPED", "Monitor not available — is the machine running in background mode?"));
			} else {
				reject(new QuickCHRError("PROCESS_FAILED", `Monitor connection failed: ${err.message}`));
			}
		});
	});
}

/** Run several HMP commands over one monitor connection, in turn: `fn` gets a `send`
 *  that writes one command and resolves with its cleaned reply at the next prompt.
 *  An operation that needs several commands (#369's `fault()` / `faults()`) runs them on
 *  one connection rather than reconnecting for each, and reads the prompt only at the
 *  start of the last line, so a reply that contains "(qemu)" isn't cut short.
 *
 *  Errors match `monitorCommand(…, { requirePrompt: true })`: no socket or a refused
 *  connection is `MACHINE_STOPPED`, a command with no reply within `timeoutMs` is
 *  `BOOT_TIMEOUT`, and a monitor that closes after a command was sent is `PROCESS_FAILED`. */
export async function withMonitorSession<T>(
	machineDir: string,
	portBase: number | undefined,
	timeoutMs: number,
	fn: (send: (command: string) => Promise<string>) => Promise<T>,
): Promise<T> {
	if (!channelFileExists(channelPath(machineDir, "monitor"))) {
		throw new QuickCHRError("MACHINE_STOPPED", "Monitor socket not found — is the machine running in background mode?");
	}
	const endpoint = channelEndpoint(machineDir, "monitor", portBase);
	const socket = typeof endpoint === "string" ? connect({ path: endpoint }) : connect(endpoint.port, endpoint.host);
	let buffer = "";
	let ended: QuickCHRError | undefined;
	let waiter: { command: string | undefined; resolve: (reply: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined;

	// The prompt is `(qemu) ` at the start of the last line. Matching "(qemu)" anywhere
	// would end a reply early at a filter-dump path containing it, since QEMU flushes
	// `info network` line by line.
	const PROMPT_AT_END = /(?:^|\n)\(qemu\) ?$/;
	const settle = (): void => {
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are the point
		if (!waiter || !PROMPT_AT_END.test(buffer.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ""))) return;
		const w = waiter;
		waiter = undefined;
		clearTimeout(w.timer);
		const text = buffer;
		buffer = "";
		w.resolve(cleanMonitorResponse(text.replace(/\(qemu\) ?$/, "")));
	};
	const fail = (err: QuickCHRError): void => {
		ended ??= err;
		if (!waiter) return;
		const w = waiter;
		waiter = undefined;
		clearTimeout(w.timer);
		w.reject(err);
	};
	socket.on("data", (data) => {
		buffer += data.toString();
		settle();
	});
	socket.on("close", () => {
		const command = waiter?.command;
		fail(command !== undefined
			? new QuickCHRError("PROCESS_FAILED", `Monitor closed after "${command}" was sent, before QEMU answered.`)
			: new QuickCHRError("MACHINE_STOPPED", "Monitor socket closed before a command could be sent."));
	});
	socket.on("error", (err) => {
		const code = (err as NodeJS.ErrnoException).code;
		fail(code === "ENOENT" || code === "ECONNREFUSED"
			? new QuickCHRError("MACHINE_STOPPED", "Monitor not available — is the machine running in background mode?")
			: new QuickCHRError("PROCESS_FAILED", `Monitor connection failed: ${err.message}`));
	});

	/** Wait for the next prompt, after writing `command` if one is given. */
	const next = (command: string | undefined): Promise<string> => new Promise<string>((resolve, reject) => {
		if (ended) {
			reject(ended);
			return;
		}
		const timer = setTimeout(() => {
			fail(new QuickCHRError("BOOT_TIMEOUT", `Monitor command timed out after ${timeoutMs}ms: "${command ?? "(waiting for the prompt)"}"`));
			socket.destroy();
		}, timeoutMs);
		waiter = { command, resolve, reject, timer };
		if (command === undefined) settle();
		else socket.write(`${command}\n`);
	});

	try {
		await next(undefined);
		return await fn((command) => next(command));
	} finally {
		socket.destroy();
	}
}

/** Get a readable/writable stream pair for the serial console. */
export function serialStreams(machineDir: string, portBase?: number): {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
} {
	const socketPath = channelPath(machineDir, "serial");
	if (!channelFileExists(socketPath)) {
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			"Serial socket not found — is the machine running in background mode?",
		);
	}

	const endpoint = channelEndpoint(machineDir, "serial", portBase);
	const socket = typeof endpoint === "string"
		? connect({ path: endpoint })
		: connect(endpoint.port, endpoint.host);

	const readable = new ReadableStream<Uint8Array>({
		start(controller) {
			socket.on("data", (chunk: Buffer) => {
				controller.enqueue(new Uint8Array(chunk));
			});
			socket.on("end", () => controller.close());
			socket.on("error", (err) => controller.error(err));
		},
		cancel() {
			socket.destroy();
		},
	});

	const writable = new WritableStream<Uint8Array>({
		write(chunk) {
			return new Promise((resolve, reject) => {
				socket.write(chunk, (err) => {
					if (err) reject(err);
					else resolve();
				});
			});
		},
		close() {
			socket.destroy();
		},
	});

	return { readable, writable };
}

/** Send a QGA (QEMU Guest Agent) command via Unix socket. x86 only.
 *  Delegates to qga.ts for protocol handling — this wrapper adds arch guard,
 *  KVM availability warning, and socket path resolution. */
export async function qgaCommand(
	machineDir: string,
	arch: Arch,
	command: QgaCommand,
	args?: object,
	timeoutMs: number = 10000,
	portBase?: number,
): Promise<unknown> {
	if (arch === "arm64") {
		throw new QuickCHRError(
			"QGA_UNSUPPORTED",
			"QEMU Guest Agent is not yet functional on ARM64 CHR — MikroTik arm64 guest agent support is planned but not yet released",
		);
	}

	const kvmWarning = qgaKvmWarning();
	if (kvmWarning) {
		console.warn(kvmWarning);
	}

	const socketPath = channelPath(machineDir, "qga");
	if (!channelFileExists(socketPath)) {
		throw new QuickCHRError(
			"MACHINE_STOPPED",
			"QGA socket not found — is the machine running in background mode?",
		);
	}

	const endpoint = channelEndpoint(machineDir, "qga", portBase);
	return qgaRawCommand(endpoint, command, args as Record<string, unknown> | undefined, timeoutMs);
}

/** Check whether QGA is available and responding for a machine. */
export function isQgaReady(
	machineDir: string,
	arch: Arch,
	portBase?: number,
): Promise<boolean> {
	if (arch === "arm64") return Promise.resolve(false);

	const socketPath = channelPath(machineDir, "qga");
	// On Unix, skip the connect attempt entirely if the socket file doesn't exist.
	if (process.platform !== "win32" && !existsSync(socketPath)) return Promise.resolve(false);

	const endpoint = channelEndpoint(machineDir, "qga", portBase);
	return qgaProbe(endpoint, 5000);
}
