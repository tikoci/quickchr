# DHCP route distance grounding (#258)

This lab investigates the Grounding section of
[#258](https://github.com/tikoci/quickchr/issues/258), including the 2026-12-07
triage comment. It changes disposable guests only. It does not implement the
DHCP plan, NIC options, or provisioning steps. The triage distance **100** takes
precedence over the older Grounding text's distance 10.

## Reproduce

From the checkout root, as an ordinary Linux user with Bun, QEMU, OpenSSH,
and `centrs` on PATH:

```sh
bun run test/lab/dhcp-route/probe.ts --version 7.25.2 --out .cache/lab/dhcp-route-7.25.2
```

The probe boots and removes its own uniquely named guests and named link. It
uses `finally` for cleanup, including a failed boot's orphan directory. SIGINT
and SIGTERM request cleanup after the current operation settles, so cleanup
does not race a boot publishing its QEMU process. Forced process termination
cannot run cleanup; names are printed in the log if manual removal is needed.
Outputs are `results.json` and one REST response and SSH transcript per G2 trial.
Use a different output directory for each run; omitting `--out` creates a
timestamped directory under `~/.cache/quickchr-lab/dhcp-route/`.

The link is `socket::<unique-name>`, explicitly using the Linux `dgram` mode
(Unix datagram sockets). The library form is `{ type: "socket", name }`. Both
CHRs have `user` on ether1 and the socket link on ether2. CHR-B's extra user NIC
provides its management path and the controllable upstream:

```text
hostfwd -- SLiRP -- A ether1 10.0.2.15/24 (distance 1 -> 100)
                  A ether2 192.0.2.100-110/24 (DHCP, distance 1)
                       |
                  socket:: link
                       |
                  B ether2 192.0.2.1/24 (DHCP server + gateway)
                  B ether1 10.0.2.15/24 -- separate SLiRP -- internet
```

B leases from 192.0.2.100–110, advertises gateway 192.0.2.1, and masquerades the
link subnet out ether1. No TAP, bridge, root service, host route, or sudo is used.
The guests' identical user-mode addresses live in separate SLiRP networks.

## Measurements

**G2 runs first.** Each order runs three times, resetting A to its initial user
client at distance 1 with no ether2 client before every trial:

1. **User first:** set ether1's client to 100, then add ether2's client at 1.
2. **LAN first:** add ether2's client at 1 and wait until bound, then set ether1
   to 100. This includes a brief interval with both configured distances at 1;
   the intermediate snapshots do not demonstrate active ECMP.

Before either change, the probe starts one synchronous REST `/execute` request
and one OpenSSH command. Each stays open for 120 iterations with a 100 ms delay.
Distinct RouterOS users prevent a held REST request from serializing the
mutations behind it. A log marker from each command confirms both have begun
before mutation. Each command samples user-client status, address, the presence
of `10.0.2.15/24` on ether1, lease expiry, route distance, and ether2's client
status (`absent` before addition). It must return all 120 samples and its
completion marker; each observer must sample the initial distance 1 and the
final state with ether1 at 100 **and ether2 bound**. A session that finishes
before LAN binding fails the trial, with no extension of the sampling window.
The trial summary records each transport's count of final-state samples.
A missing address, non-bound user status, lost connection, missing sample,
or unsuccessful mutation also fails the run. Snapshots capture the clients,
addresses and routes before, between and after the changes.

Measurement HTTP uses the repo's `rest.ts`, without connection retries or
reuse; regular reads use `chrGet()` for failure forensics. SSH uses one process
per session with batch key authentication. Setup uses centrs validation. Its
direct-target form receives this checkout's resolved credentials through the
environment, since an installed centrs may load an older quickchr descriptor.
The extra observer account exists only on the disposable A guest.

**G1** checks an active default through 192.0.2.1 at distance 1, REST and a fresh
SSH login over hostfwd, three guest pings to 10.0.2.2, and a guest fetch from an ephemeral loopback
HTTP listener on the host. The fetch must return this run's unique token.

**G3** uses fresh `/tool/fetch` calls to
`http://1.1.1.1/cdn-cgi/trace`, with a literal IPv4 destination to exclude DNS
from the route experiment. The guest's fetch has an 8 s duration and 5 s idle
timeout; HTTP has a 15 s deadline. Cases:

- Working B upstream: positive control through the preferred LAN route.
- No LAN lease: disable B's DHCP server, recreate A's LAN client, verify
  `searching...`, then fetch with the user default still at 100.
- Bound LAN with no upstream: restore DHCP, wait for A's lease, remove B's
  default route using `add-default-route=no` on its user client, then fetch.
  B retains its link address and connected management network.
  This negative control must return HTTP 400 with error 400 and
  `failure: Network unreachable`; an unrelated failure does not pass. Positive
  controls require HTTP 200 and a `finished` response row.
- Restore B's default route, observe it active in B's route table, and fetch
  again as a recovery control. A successful configuration response alone does
  not establish route convergence.

REST, SSH and guest-to-host ping are checked in both degraded cases. This
tests routing for guest-initiated HTTP; it does not exercise a real license
renewal, package installation, DNS failure, or failure during an existing
internet transfer.

**MAC lookup:** read each guest's `/interface/ethernet`, match each persisted
`machine.json` NIC MAC case-insensitively, require exactly one row per MAC,
and record the RouterOS `.id` and interface name. This checks the planned lookup
against the live guests rather than deriving names from NIC position.

## Results

[Recorded events and route snapshots](evidence.json) include the six G2 trial
summaries, MAC matches, management probes, all G3 fetch responses, restored
routes, and successful cleanup. The reproduction also writes the full per-trial
REST and SSH sample transcripts.

The recorded rerun on 2026-12-07 (2026-12-08 UTC) uses Linux x86_64, KVM,
QEMU 11.1.2, Bun 1.4.5, CHR 7.25.2 (current stable), and centrs 0.2.0-next.
The research branch started at main `262df130209c88b7bc4830e5dfb6e94b42d2fdc1`;
this rerun applies the two CodeRabbit assertion fixes atop
`6c33053d3f4381c2c0c0436f9b1134453ad5dd67`. Every held observer recorded
108–112 samples with ether1 at 100 and ether2 bound, in addition to sampling
the initial distance 1. The 120-iteration, 100 ms sampling window is unchanged.

| Question | Observation | Consequence |
| --- | --- | --- |
| G2, user first | Three trials: mutation replies succeeded, held REST returned HTTP 200, SSH exited 0; every lease/address sample stayed healthy | Set ether1 to 100 before adding LAN clients |
| G2, LAN first | The same result in three trials, including the brief interval with both configured client distances at 1; the new LAN default was inactive in every intermediate snapshot, and active ECMP was not observed | Management survival does not force LAN-first ordering; user-first avoids a potential equal-cost configuration as a precaution |
| G1 | Preferred default through 192.0.2.1 at 1; user default at 100; fresh REST/SSH worked, guest ping and HTTP to 10.0.2.2 worked | Hostfwd does not need the user default to be preferred |
| G3, no lease | LAN client `searching...`, user default at 100 active; fresh internet fetch finished with HTTP 200 | SLiRP remains usable until a LAN default exists |
| G3, no upstream | A remained bound with LAN default active; internet fetch returned HTTP 400, `failure: Network unreachable`; management still worked | A valid lease/reachable next hop is not proof of internet access; no automatic fallback to user mode |
| G3, upstream restored | B's default observed active again; the recovery fetch finished with HTTP 200 | Confirms the failure follows the deliberately removed upstream |
| MAC lookup | Both NICs on each guest matched exactly one persisted MAC; ether1 was RouterOS `.id=*2`, ether2 `.id=*3` | Use MAC lookup to obtain the guest interface identity |

For the final provisioning order, finish operations that require outbound
internet (license/package work), then change ether1's distance to 100, then
add the other clients at their computed distances. There is no observed need
to re-wait for REST solely because ether1's distance changed. Leaving ether1
until last buys no management benefit in these trials and creates a temporary
equal-distance configuration.

The guest's `/ip/service` connection rows show REST (`www`) and SSH with local
address 10.0.2.15 and remote address 10.0.2.2. Together with the retained active
connected route `10.0.2.0/24 -> ether1`, this explains why management works even
when the preferred default points through ether2.

The lease result is bounded: 100 ms sampling and successful uninterrupted
sessions demonstrate no observed lease/address loss, not the impossibility of
a shorter event. Each trial's 120 samples per transport also contain both
user distances, proving the change happened inside the held request/session.
No internet-transfer continuity claim follows from the management result.

During exploration, the immediate fetch after restoring B's default failed
before route convergence was checked. The final run explicitly observed B's
active default before the recovery fetch, which then succeeded, and saved the
restored route state.
The DHCP client's unbound status was measured as `searching...`, not
`searching`; the probe checks that observed status prefix. Neither observation
was handled by increasing a timeout or skipping a case.

## Verification

- The full probe completed with `passed: true` and no remaining owned guests or
  link. All six held REST requests returned HTTP 200 and SSH commands exited 0;
  each returned 120 healthy samples (1,440 samples in total).
- Adversarial assertion checks rejected transcripts without final LAN coverage,
  LAN coverage only before ether1 moved to 100, HTTP 500, unrelated HTTP 400,
  and unfinished positive fetch responses.
- `bun run check` passed.
- The original `bun test test/unit/` run: 2,451 passed, 26 skipped, zero
  failures. The review fixes change only the lab and its recorded evidence.
- `QUICKCHR_INTEGRATION=1 bun test test/integration/network-mac.test.ts`:
  one live integration test passed (16 assertions).

The implementation and its eventual integration test remain work for #258;
this lab does not close the issue.
