/**
 * QMP for the MLAG labs: when a guest resets, and when RouterOS opens each of its ports after it.
 * Start the machine with `qemuArgs: ["-qmp", "unix:<path>,server=on,wait=off"]`.
 */
import { connect, type Socket } from "node:net";
import { check } from "../../../examples/lib.ts";

/** Not `x-query-virtio-status`, the obvious source: it aborts QEMU 11.1.2 (assert in visit_type_VirtioDeviceFeatures). */
export class Qmp {
	#socket: Socket;
	#waiters: { done: (reply: { return?: unknown; error?: { desc: string } }) => void; fail: (error: Error) => void }[] = [];
	#onReset: (() => void)[] = [];
	private constructor(socket: Socket) {
		this.#socket = socket;
		let buffer = "";
		socket.on("data", data => {
			buffer += data;
			for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
				const message = JSON.parse(buffer.slice(0, at));
				buffer = buffer.slice(at + 1);
				if (message.QMP) continue;
				if (message.event) {
					if (message.event === "RESET") for (const resolve of this.#onReset.splice(0)) resolve();
				} else this.#waiters.shift()?.done(message);
			}
		});
		socket.on("error", () => {});
		socket.on("close", () => { for (const { fail } of this.#waiters.splice(0)) fail(new Error("QMP connection closed")); });
	}
	static async open(path: string): Promise<Qmp> {
		const socket = connect(path);
		await new Promise<void>((done, fail) => { socket.once("connect", () => done()); socket.once("error", fail); });
		const qmp = new Qmp(socket);
		await qmp.command("qmp_capabilities");
		return qmp;
	}
	async command(execute: string): Promise<unknown> {
		const reply = await new Promise<{ return?: unknown; error?: { desc: string } }>((done, fail) => {
			if (this.#socket.destroyed) return fail(new Error("QMP connection closed"));
			// Replies carry no ID here, so after a timeout the connection can't be used again.
			const timer = setTimeout(() => this.#socket.destroy(), 5000);
			this.#waiters.push({ done: r => { clearTimeout(timer); done(r); }, fail: e => { clearTimeout(timer); fail(e); } });
			this.#socket.write(`${JSON.stringify({ execute })}\n`);
		});
		check(!reply.error, `QMP ${execute}: ${reply.error?.desc}`);
		return reply.return;
	}
	nextReset(): Promise<void> { return new Promise(done => this.#onReset.push(done)); }
	/** The cable ports (ether2 up) whose driver has opened them since the reset. */
	async openPorts(): Promise<string[]> {
		const nics = await this.command("query-rx-filter") as { name: string; "multicast-table": string[] }[];
		return nics.flatMap(nic => {
			const index = Number(nic.name.match(/^virtio-net-pci\.(\d+)$/)?.[1]);
			check(Number.isInteger(index), `unexpected NIC name ${nic.name}`);
			return index > 0 && nic["multicast-table"].length > 0 ? [`ether${index + 1}`] : [];
		});
	}
	close(): void { this.#socket.destroy(); }
}
