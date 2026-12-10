import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { resolveAuth } from "../../src/lib/auth.ts";
import { restExecute } from "../../src/lib/exec.ts";
import { detectAccel } from "../../src/lib/platform.ts";
import { restPost } from "../../src/lib/rest.ts";
import { imageTarget } from "./image-target.ts";
import { bootTestTimeout } from "./timeouts.ts";

/**
 * Integration test — exec() against a real CHR instance.
 *
 * Requires QEMU installed. Skipped unless QUICKCHR_INTEGRATION=1.
 * All tests share a single CHR to avoid 3× boot overhead.
 */

const SKIP = !process.env.QUICKCHR_INTEGRATION;

async function cleanupMachine(name: string): Promise<void> {
	const { QuickCHR } = await import("../../src/lib/quickchr.ts");
	const existing = QuickCHR.get(name);
	if (!existing) return;
	try { await existing.stop(); } catch { /* ignore */ }
	try { await existing.remove(); } catch { /* ignore */ }
}

async function waitForExecReady(
	instance: Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>>,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const result = await instance.exec(":put ready", { timeout: 10_000 });
			if (result.via === "rest" && result.output.trim() === "ready") return;
		} catch {
			// RouterOS can accept HTTP before /rest/execute is fully ready.
		}
		await Bun.sleep(1000);
	}

	throw new Error(`Timed out waiting for /rest/execute readiness after ${timeoutMs}ms`);
}

async function waitForQgaReady(socketPath: string, timeoutMs: number): Promise<boolean> {
	const { qgaProbe } = await import("../../src/lib/qga.ts");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await qgaProbe(socketPath, 5000)) return true;
		await Bun.sleep(1000);
	}
	return false;
}

describe.skipIf(SKIP)("exec — shared CHR instance", () => {
	const MACHINE = "integration-exec-1";
	let instance: Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>> | undefined;
	let machineArch: string | undefined;
	let isQgaAvailable = false;

	beforeAll(async () => {
		await cleanupMachine(MACHINE);
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		instance = await QuickCHR.start({
			...imageTarget(),
			background: true,
			name: MACHINE,
		});

		expect(instance).toBeDefined();
		if (!instance) {
			throw new Error("Failed to start integration CHR instance");
		}
		// _launchNew() returns immediately for non-provisioning starts; wait explicitly.
		const booted = await instance.waitForBoot(120_000);
		expect(booted).toBe(true);
		await waitForExecReady(instance, 60_000);

		// Capture arch for transport-specific gating.
		machineArch = instance.state.arch;

		// Detect QGA availability once (x86 only; RouterOS CHR may not implement QGA).
		if (machineArch === "x86") {
			const qgaSockPath = join(instance.state.machineDir, "qga.sock");
			isQgaAvailable = await waitForQgaReady(qgaSockPath, 30_000);
			// Under KVM (Linux x86_64 with a writable /dev/kvm, or a forced accel)
			// RouterOS runs its guest agent, so an unreachable QGA is a quickchr
			// bug, not an environment gap. A silent skip here hid #324.
			if ((await detectAccel("x86")) === "kvm") {
				expect(isQgaAvailable).toBe(true);
			}
			if (!isQgaAvailable) {
				console.warn(
					`[exec.test] QGA not available on ${process.platform}/${process.arch} within 30s. ` +
					`RouterOS CHR guest agent requires KVM — expected on macOS (HVF) and Windows. ` +
					`QGA tests will be skipped.`,
				);
			}
		}
	}, bootTestTimeout());

	afterAll(async () => {
		if (instance) {
			try { await instance.stop(); } catch { /* ignore */ }
			try { await instance.remove(); } catch { /* ignore */ }
		}
	});

	test("exec /system/identity/print returns identity text", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec("/system/identity/print");
		expect(result.via).toBe("rest");
		expect(typeof result.output).toBe("string");
		// With as-string, we get CLI-formatted text like "  name: MikroTik"
		expect(result.output).toContain("name:");
	}, 30_000);

	test("exec with :serialize returns parseable JSON", async () => {
		expect(instance).toBeDefined();
		// Caller wraps in :serialize — exec passes command through as-is
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec(
			":local r [/system/resource/print as-value]; :put [:serialize to=json $r]",
		);
		expect(result.via).toBe("rest");
		const parsed = JSON.parse(result.output);
		expect(parsed).toBeDefined();
		if (Array.isArray(parsed) && parsed.length > 0) {
			expect(parsed[0]["board-name"]).toMatch(/^CHR/);
		} else {
			expect(JSON.stringify(parsed)).toContain("board-name");
		}
	}, 30_000);

	test("exec log command completes without error", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec('/log/info message="exec-integration-test"');
		expect(result.via).toBe("rest");
		// Log commands produce no output — just verify no exception
	}, 30_000);

	test("exec :put returns the value directly", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec(":put hello");
		expect(result.via).toBe("rest");
		expect(result.output).toBe("hello");
	}, 30_000);

	// --- QGA transport (x86 only) ---

	test("QGA: probe returns true on running x86 CHR", async () => {
		if (machineArch !== "x86") return; // skip on arm64
		if (!isQgaAvailable) { console.log("[exec.test] QGA not available, skipping probe test"); return; }
		expect(instance).toBeDefined();
		const { qgaProbe } = await import("../../src/lib/qga.ts");
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const socketPath = join(instance!.state.machineDir, "qga.sock");
		const ready = await qgaProbe(socketPath, 10_000);
		expect(ready).toBe(true);
	}, 30_000);

	test("QGA: exec :put hello returns hello", async () => {
		if (!isQgaAvailable) return; // skip if QGA daemon not available on this host
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec(":put hello", { via: "qga", timeout: 20_000 });
		expect(result.via).toBe("qga");
		expect(result.output.trim()).toBe("hello");
	}, 30_000);

	test("QGA: exec identity query", async () => {
		if (!isQgaAvailable) return; // skip if QGA daemon not available on this host
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec(":put [/system/identity/get name]", { via: "qga", timeout: 20_000 });
		expect(result.via).toBe("qga");
		expect(result.output.trim().length).toBeGreaterThan(0);
	}, 30_000);

	test("QGA: guest-info lists supported commands", async () => {
		if (!isQgaAvailable) return; // skip if QGA daemon not available on this host
		expect(instance).toBeDefined();
		const { qgaInfo } = await import("../../src/lib/qga.ts");
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const socketPath = join(instance!.state.machineDir, "qga.sock");
		const commands = await qgaInfo(socketPath, 10_000);
		expect(commands.length).toBeGreaterThan(0);
		const names = commands.map((c) => c.name);
		expect(names).toContain("guest-exec");
		expect(names).toContain("guest-ping");
	}, 30_000);

	test("QGA: qgaPing returns true", async () => {
		if (!isQgaAvailable) return;
		expect(instance).toBeDefined();
		const { qgaPing } = await import("../../src/lib/qga.ts");
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const socketPath = join(instance!.state.machineDir, "qga.sock");
		await qgaPing(socketPath, 10_000);
		// qgaPing returns void; if we reach here, the ping succeeded
	}, 30_000);

	test("QGA: qgaGetOsInfo returns RouterOS identity", async () => {
		if (!isQgaAvailable) return;
		expect(instance).toBeDefined();
		const { qgaGetOsInfo } = await import("../../src/lib/qga.ts");
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const socketPath = join(instance!.state.machineDir, "qga.sock");
		const info = await qgaGetOsInfo(socketPath, 10_000);
		expect(info.id).toBe("routeros");
		expect(info.machine).toBe("x86_64");
		expect(typeof info.prettyName).toBe("string");
	}, 30_000);

	test("QGA: qgaGetNetworkInterfaces includes ether1", async () => {
		if (!isQgaAvailable) return;
		expect(instance).toBeDefined();
		const { qgaGetNetworkInterfaces } = await import("../../src/lib/qga.ts");
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const socketPath = join(instance!.state.machineDir, "qga.sock");
		const ifaces = await qgaGetNetworkInterfaces(socketPath, 10_000);
		expect(Array.isArray(ifaces)).toBe(true);
		const names = ifaces.map((i) => i.name);
		expect(names.some((n) => n.startsWith("ether"))).toBe(true);
	}, 30_000);

	test("QGA: qgaGetHostName returns non-empty string", async () => {
		if (!isQgaAvailable) return;
		expect(instance).toBeDefined();
		const { qgaGetHostName } = await import("../../src/lib/qga.ts");
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const socketPath = join(instance!.state.machineDir, "qga.sock");
		const hostname = await qgaGetHostName(socketPath, 10_000);
		expect(typeof hostname).toBe("string");
		expect(hostname.length).toBeGreaterThan(0);
	}, 30_000);

	test("QGA: throws on arm64", async () => {
		if (machineArch !== "arm64") return;
		expect(instance).toBeDefined();
		await expect(
			// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
			instance!.exec(":put test", { via: "qga" }),
		).rejects.toMatchObject({ code: "QGA_UNSUPPORTED" });
	}, 10_000);

	// --- Console transport ---

	test("Console: isConsoleReady returns ready or login", async () => {
		expect(instance).toBeDefined();
		const { isConsoleReady } = await import("../../src/lib/console.ts");
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const status = await isConsoleReady(instance!.state.machineDir, 10_000, instance!.state.portBase);
		expect(status === "ready" || status === "login").toBe(true);
	}, 30_000);

	test("Console: exec :put hello returns hello", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec(":put hello", { via: "console", timeout: 30_000 });
		expect(result.via).toBe("console");
		expect(result.output.trim()).toBe("hello");
	}, 60_000);

	test("Console: exec identity print returns identity text", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec("/system/identity/print", { via: "console", timeout: 30_000 });
		expect(result.via).toBe("console");
		expect(result.output).toContain("name:");
	}, 60_000);

	test("Console: multi-line output from /interface/print", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec("/interface/print", { via: "console", timeout: 30_000 });
		expect(result.via).toBe("console");
		expect(result.output).toContain("ether");
	}, 60_000);

	// #321, grounded on 7.25.2: `monitor` without `once` opens a view with a
	// `-- [Q quit|…` footer, and the typed-ahead sentinel's `Q` quits it. The exec must
	// fail clearly, not return the first screen, and leave the console usable.
	test("Console: an interactive view fails with EXEC_FAILED and leaves the console usable", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const chr = instance!;
		const failure = await chr.exec("/system/resource/monitor", { via: "console", timeout: 30_000 }).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(failure).toMatchObject({ code: "EXEC_FAILED" });
		expect((failure as Error).message).toContain("interactive RouterOS view");
		expect((failure as { installHint?: string }).installHint).toContain("once on monitor");
		// The noninteractive form of the same command, then a plain one: both answer.
		const once = await chr.exec("/system/resource/monitor once", { via: "console", timeout: 30_000 });
		expect(once.via).toBe("console");
		expect(once.output).toContain("cpu-used");
		const after = await chr.exec(":put ok", { via: "console", timeout: 30_000 });
		expect(after.output.trim()).toBe("ok");
	}, 120_000);

	// #450, grounded on 7.25.2: `/ping` without `count=` has no footer for the sentinel
	// to quit, so it runs past the timeout. The exec Ctrl-Cs it; before that, every later
	// console exec failed with "login timed out" until the machine restarted.
	test("Console: a command that runs until interrupted times out and leaves the console usable", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const chr = instance!;
		// Log in first with the normal budget: the short timeout below also caps the
		// login, and a fresh serial login takes ~11 s (CONSOLE_LOGIN_COST_MS).
		const ready = await chr.exec(":put ready", { via: "console", timeout: 30_000 });
		expect(ready.output.trim()).toBe("ready");
		const failure = await chr.exec("/ping 127.0.0.1", { via: "console", timeout: 5_000 }).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(failure).toMatchObject({ code: "BOOT_TIMEOUT" });
		expect((failure as Error).message).toContain("back at a prompt");
		const after = await chr.exec(":put ok", { via: "console", timeout: 30_000 });
		expect(after.output.trim()).toBe("ok");
	}, 120_000);

	test("exec invalid command returns error", async () => {
		expect(instance).toBeDefined();
		try {
			// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
			const result = await instance!.exec("/nonexistent/garbage", { timeout: 15_000 });
			expect(
				result.output.toLowerCase().includes("bad command") ||
				result.output.toLowerCase().includes("error") ||
				result.output.toLowerCase().includes("expected"),
			).toBe(true);
		} catch (err) {
			expect(err).toBeDefined();
		}
	}, 20_000);
});

describe.skipIf(SKIP)("exec — provisioned user credentials", () => {
	const MACHINE = "integration-exec-provisioned";
	let instance: Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>> | undefined;

	beforeAll(async () => {
		await cleanupMachine(MACHINE);
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		instance = await QuickCHR.start({
			...imageTarget(),
			background: true,
			name: MACHINE,
			secureLogin: true,
		});
	}, bootTestTimeout());

	afterAll(async () => {
		try { await instance?.stop(); } catch { /* ignore */ }
		try { await instance?.remove(); } catch { /* ignore */ }
	});

	// Previously skipped on arm64 for a suspected "POST returns prior GET body"
	// stale-response bug. The 2026-06-24 lab repro (test/lab/arm64-rest-ordering/)
	// could not reproduce it on RouterOS 7.23.1 / Bun 1.3.14 — the POST returned its
	// own response, never the prior GET's body (Scenario A + D 0/10). Both tests pass
	// on arm64 CI with plain restGet/restPost, so the skip is removed for good.
	test("exec as managed quickchr user succeeds", async () => {
		expect(instance).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec(":put ok", { timeout: 20_000 });
		expect(result.output.trim()).toBe("ok");
	}, 30_000);

	test("exec with explicit provisioned credentials succeeds", async () => {
		expect(instance).toBeDefined();
		const { getInstanceCredentials } = await import("../../src/lib/credentials.ts");
		const creds = await getInstanceCredentials(MACHINE);
		expect(creds).toBeDefined();
		// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
		const result = await instance!.exec(":put credtest", {
			// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
			user: creds!.user,
			// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
			password: creds!.password,
			timeout: 20_000,
		});
		expect(result.output.trim()).toBe("credtest");
	}, 30_000);

	test.each(["auto", "console"] as const)("%s exec uses reloaded stored credentials for console login", async (via) => {
		if (!instance) throw new Error("Missing CHR instance");
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		const { STORED_IN_SECRETS_PASSWORD } = await import("../../src/lib/credentials.ts");
		// Restart to force a fresh console login; an existing authenticated
		// serial session would hide a bad password.
		await instance.stop();
		instance = await QuickCHR.start({ name: MACHINE, background: true });
		const reloaded = QuickCHR.get(MACHINE);
		if (!reloaded) throw new Error("Provisioned machine did not reload");
		expect(reloaded.state.user?.password).toBe(STORED_IN_SECRETS_PASSWORD);
		try {
			if (via === "auto") {
				expect(await reloaded.monitor(`hostfwd_remove net0 tcp::${reloaded.ports.http}`)).toContain("removed");
			}
			const result = await reloaded.exec(":put stored-login-ok", { via, timeout: 30_000 });
			expect(result.via).toBe("console");
			expect(result.output.trim()).toBe("stored-login-ok");
		} finally {
			if (via === "auto") await reloaded.monitor(`hostfwd_add net0 tcp::${reloaded.ports.http}-:80`);
		}
	}, bootTestTimeout());
});

/** A TCP port the OS considers free right now, from its ephemeral range: far
 *  from quickchr's port blocks. */
async function freeTcpPort(): Promise<number> {
	const server = createTcpServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "0.0.0.0", resolve);
	});
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (!address || typeof address === "string") throw new Error("no TCP port from the OS");
	return address.port;
}

// Own machine: these tests temporarily remove the host REST forward.
describe.skipIf(SKIP)("exec — auto transport fallback", () => {
	const MACHINE = "integration-exec-fallback";
	let instance: Awaited<ReturnType<typeof import("../../src/lib/quickchr.ts").QuickCHR.start>> | undefined;

	beforeAll(async () => {
		await cleanupMachine(MACHINE);
		const { QuickCHR } = await import("../../src/lib/quickchr.ts");
		instance = await QuickCHR.start({
			...imageTarget(),
			background: true,
			name: MACHINE,
			// An explicit host port keeps the upstream independent of the block layout
			// (before #407 an auto extra landed on +6, QEMU's monitor on Windows).
			extraPorts: [{ name: "exec-upstream", host: await freeTcpPort(), guest: 80, proto: "tcp" }],
		});
		expect(instance).toBeDefined();
		if (!instance) {
			throw new Error("Failed to start integration CHR instance");
		}
		const booted = await instance.waitForBoot(120_000);
		expect(booted).toBe(true);
		await waitForExecReady(instance, 60_000);
	}, bootTestTimeout());

	afterAll(async () => {
		if (instance) {
			try { await instance.stop(); } catch { /* ignore */ }
			try { await instance.remove(); } catch { /* ignore */ }
		}
	});

	test("auto falls back only on a refused connection and returns to REST (#135)", async () => {
		if (!instance) throw new Error("Missing CHR instance");
		const chr = instance;
		expect((await chr.exec(":put baseline")).via).toBe("rest");

		// Removing the listener gives ECONNREFUSED. Disabling www instead gives
		// ECONNRESET, which cannot prove a command was never executed.
		try {
			expect(await chr.monitor(`hostfwd_remove net0 tcp::${chr.ports.http}`)).toContain("removed");
			const fallback = await chr.exec(":put fallback-ok");
			expect(fallback.via).toBe("console");
			expect(fallback.output.trim()).toBe("fallback-ok");
		} finally {
			await chr.monitor(`hostfwd_add net0 tcp::${chr.ports.http}-:80`);
		}
		const recovered = await chr.exec(":put rest-ok");
		expect(recovered.via).toBe("rest");
		expect(recovered.output.trim()).toBe("rest-ok");
	}, 60_000);

	test("auto surfaces a reset after a real guest mutation without replay", async () => {
		if (!instance) throw new Error("Missing CHR instance");
		const chr = instance;
		const auth = resolveAuth(chr.state);
		const upstream = `http://127.0.0.1:${chr.ports.execUpstream}`;
		await chr.exec(":global review222ResetCount 0", { via: "rest" });
		let requests = 0;
		let upstreamStatus: number | undefined;
		let proxyError: unknown;
		const server = createServer(async (req, _res) => {
			requests++;
			try {
				let body = "";
				for await (const chunk of req) body += chunk.toString();
				// Let the real router finish the script, then lose its response.
				const response = await restPost(`${upstream}/rest/execute`, auth.header, JSON.parse(body));
				upstreamStatus = response.status;
			} catch (error) {
				proxyError = error;
			} finally {
				req.socket.destroy();
			}
		});
		try {
			expect(await chr.monitor(`hostfwd_remove net0 tcp::${chr.ports.http}`)).toContain("removed");
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(chr.ports.http, "127.0.0.1", resolve);
			});
			await expect(chr.exec(
				":global review222ResetCount; :set review222ResetCount ($review222ResetCount + 1); :put done",
			)).rejects.toMatchObject({ code: "EXEC_FAILED", cause: { code: "ECONNRESET" } });
			expect(proxyError).toBeUndefined();
			expect(upstreamStatus).toBe(200);
			expect(requests).toBe(1);
			const count = await restExecute(upstream, auth, ":put $review222ResetCount");
			expect(count.output.trim()).toBe("1");
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await chr.monitor(`hostfwd_add net0 tcp::${chr.ports.http}-:80`);
		}
	}, 60_000);

	test("auto surfaces a timeout after a real guest mutation without console replay", async () => {
		if (!instance) throw new Error("Missing CHR instance");
		const chr = instance;
		await chr.exec(":global review222TimeoutCount 0", { via: "rest" });
		await expect(chr.exec(
			":global review222TimeoutCount; :set review222TimeoutCount ($review222TimeoutCount + 1); :delay 2s; :put done",
			{ timeout: 300 },
		)).rejects.toMatchObject({ code: "EXEC_FAILED", cause: { message: expect.stringContaining("restPost timeout") } });
		const count = await chr.exec(":put $review222TimeoutCount", { via: "rest" });
		expect(count.output.trim()).toBe("1");
	}, 20_000);
});
