/** Preload for CLI subprocess tests of `networks` (PR #422 review): on a macOS host,
 *  report the platform as Linux, so `detectSocketVmnet()` finds nothing to probe and
 *  `detectPhysicalInterfaces()` runs no `networksetup`. The test then never connects to
 *  a socket_vmnet service installed on the developer's Mac. Other hosts have no such
 *  services and keep their real platform (a faked Linux would change Windows paths). */
if (process.platform === "darwin") {
	Object.defineProperty(process, "platform", { value: "linux" });
}
