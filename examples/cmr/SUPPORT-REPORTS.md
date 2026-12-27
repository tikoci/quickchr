# CMR findings for MikroTik

Drafts written for MikroTik. **None has been sent**; submitting is a maintainer
action. Current status of every item, per build, is in
[FINDINGS.md](./FINDINGS.md).

| # | Report | Status |
|---|---|---|
| 5 | [7.26beta5 and beta7: one credentialed `pair` can leave the client half-paired](#5-726beta5-and-beta7-one-credentialed-pair-can-leave-the-client-half-paired) | **Fixed in 7.26beta8** (changelog: "fix password pairing getting stuck without completing"; lab: no half-pair in 6 beta8, 90 rc2 and 90 rc4 credentialed pairs, 2026-12-21 and 2026-12-27). Do not send |
| 7 | [`run-script` leaves out an unpaired client without saying so](#7-726rc4-run-script-leaves-out-an-unpaired-client-without-saying-so) | Draft, candidate to send. 7.26rc4 lab, 2026-12-27 |
| 6 | [7.26beta5 and beta7: a `run-script` line has more than the documented policies](#6-726beta5-and-beta7-a-run-script-line-has-more-than-the-documented-policies) | **Answered by the manual** (read 2026-12-27): it now documents seven policies, `policy` and `sensitive` among them, and that was the discrepancy. Do not send |
| 1 | [Export omits the controller settings](#1-export-omits-the-controller-settings) | **Fixed** (beta3 changelog; beta5 lab: settings and labels exported). Do not send |
| 2 | [Client `confirm` not accepted](#2-client-pairing-requirementconfirm-is-documented-but-not-accepted) | **Works on beta5**: client `confirm` is accepted. Do not send |
| 3 | [First bridge does not fire `interface-change=added`](#3-the-first-bridge-added-to-a-device-does-not-fire-interface-changeadded) | beta3 changelog says fixed. beta5 lab: fired once the rule covered the client (2/2). An earlier miss came from a 5 s-old rule whose coverage was not confirmed. Do not send |
| 4 | [Client disable/enable clears pairing](#4-question-client-disableenable-clears-its-pairing-but-a-reboot-does-not) | Vendor: intended; still true on beta5. Only a manual wording issue remains |

## 5. 7.26beta5 and beta7: one credentialed `pair` can leave the client half-paired

The manual's command for a server `confirm` / client `password` pairing (the
7.26beta5 defaults) is one `/cmr/device/pair` with the client's credentials. On
7.26beta5 that command often reports success while the controller never stores
its own approval.

Reproduce on two fresh 7.26beta5 x86 CHRs joined by one link (`ether2` on
both), with CMR settings at their defaults:

```routeros
# controller (cmr package)
/ip/address/add address=192.0.2.1/30 interface=ether2
/cmr/set enabled=yes
# client
/system/identity/set name=cmr-client
/ip/address/add address=192.0.2.2/30 interface=ether2
/cmr/client/set enabled=yes controller-addresses=192.0.2.1
# controller, once the client is listed with flag P
/cmr/device/pair [find identity=cmr-client] username=<client user> password=<client password>
```

In our lab, the client's first connect after a fresh boot took about 85 s. That
delay comes from the lab's second NIC, and the half-pair happens without it (see
[the note below](#also-seen-on-726beta5-and-beta7-not-a-report-yet)).

When it fails, the command's last table reads `device:ok, cmr:ok`, not
`paired`:

```text
cmr-client@192.0.2.2  device:password required, cmr:waiting confirmation

cmr-client@192.0.2.2  device:ok, cmr:ok
```

Afterwards:

- The client shows `status: paired,connected`.
- The controller row is `connected=true` but keeps
  `state="pair: device:ok, cmr:ok"` and has no `upgrade-rule` or `channel`.
- `/cmr/device/run-script [find identity=cmr-client] script=":put 1"` fails
  with `no devices selected`.
- The session is idle: a client firewall rule resetting tcp/54321 matched 0
  packets in 60 s.
- After `/cmr set enabled=no` and `enabled=yes` on the controller, the row
  comes back pending, `state="pair: device:ok, cmr:waiting confirmation"`,
  and the client shows `waiting-for-pairing,connected`. The client kept its
  approval; the controller's was never saved.
- One bare `/cmr/device/pair [find identity=cmr-client]` then pairs it again
  (7/7). centrs saw such a pairing survive a second reconnect.

How often: 7 of 9 trials over three fresh boots (1/3, 1/3 and 0/3 committed).
Earlier, uncaptured runs the same day gave 3 of 5. The same boot can give either result.
Interleaved on the same boots, every sequence that did not ask one command to
satisfy both sides was committed, 27 of 27:

- controller bare `pair` first, then the credentialed `pair` (9/9);
- client `/cmr/client/pair` while the controller runs a bare `pair` (9/9);
- client `pairing-requirement=none`, then a controller bare `pair` (9/9).

A second study captured the link during 32 more single credentialed pairs, on
four fresh boots. 26 half-paired. What we saw:

- **The client's reply matches the outcome.** Every pair starts the same way: 97 bytes
  from the controller, 88 from the client, 87 from the controller. Then the
  client sends either **one 108-byte message**, after which the controller sends
  69 and 57 bytes and nothing more (half-paired, 26/26), or **71 then 66 bytes**,
  after which the controller sends about 2 KB and polls every 10 s (paired, 6/6).
  The connect before it has the same message sizes in both cases. The payload is
  not plain text, so this is where the outcomes first differ, not why.
- **No difference between discovery methods in these trials.** With
  `controller-addresses` set, 3 of 16 committed. With no address, found through
  neighbor discovery, also 3 of 16. Waiting 0, 5, 30 or 75 s between enabling
  the controller and the client showed no consistent pattern.
- A half-paired session carries only TCP keepalives (every 15 s, both ways).
  This matches the idle session above.

**Expected:** the single credentialed `pair` either commits both approvals, or
does not report success. Evidence:
[FINDINGS.md → Pairing study](./FINDINGS.md#pairing-study-726beta5),
[FINDINGS.md → Wire](./FINDINGS.md#the-half-pair-on-the-wire),
[evidence/7.26beta5/pairing.json](./evidence/7.26beta5/pairing.json) and
[evidence/7.26beta5/wire.json](./evidence/7.26beta5/wire.json).
centrs measured the same state independently on beta3 to beta5
([centrs#527](https://github.com/tikoci/centrs/issues/527)).

**Still present on 7.26beta7** (re-run 2026-11-24, same lab and study). The single
credentialed `pair` half-paired 7 of 9 times on three fresh boots (1/3, 0/3 and
1/3 committed), the same count as on beta5. Every other sequence was committed
27 of 27. The `pair` output, the state after a CMR restart and the one-command
repair were the same as above. The beta7 changelog has no pairing line. A wire
capture of 24 more single credentialed pairs on three boots gave 22 half-paired and 2
committed, split by the client's fourth message exactly as above (one 108-byte
message, or 71 then 66 bytes).
Evidence: [FINDINGS.md → Pairing study (7.26beta7)](./FINDINGS.md#pairing-study-726beta7),
[evidence/7.26beta7/pairing.json](./evidence/7.26beta7/pairing.json).

**Fixed in 7.26beta8.** Its changelog has "fix password pairing getting stuck
without completing", and the half-pair has not recurred: the same pairing study
committed the single credentialed `pair` 6 of 6 times on beta8 and 9 of 9 on 7.26rc2.
The repair, transport and wire studies added 81 more on rc2, all `paired` (the 9
transport ones restart-tested and committed) (2026-12-21).
Evidence: [FINDINGS.md → Pairing study (7.26rc2 and beta8)](./FINDINGS.md#pairing-study-726rc2-and-beta8).
This report is kept as the record; do not send it.

**Not our harness** (7.26beta7 controls). The half-pair also happened with the
controller's `pair` typed on the serial console and both routers' other NIC disabled,
so with no REST call and no second path. The command ends by itself: two status rows,
then `paired` or `device:ok, cmr:ok`. Over REST it returned in about 1 s with or
without `duration=30s`. One thing changed the rate: with the **client's** other NIC
(which holds its default route) disabled, 19 of 20 typed `pair` commands committed;
with it up, 6 of 14. We have not captured what the client sends on that NIC during
pairing. Evidence: [FINDINGS.md → controls](./FINDINGS.md#is-the-half-pair-the-labs-doing-726beta7-controls).

### Also seen on 7.26beta5 and beta7 (not a report yet)

On every fresh boot, the client's first CMR connect to `192.0.2.1` left the
link interface `ether2` with the source address **10.0.2.15**. That address
belongs to the router's other NIC, `ether1`, which holds the DHCP default route.
The replies went elsewhere, so the SYN was retransmitted for about 84 s. Then
the client connected again from `192.0.2.2`, at once. Later connects on the same
boot used `192.0.2.2` from the start. The client had been enabled within a
second of its `192.0.2.2` address being added. We have not found out whether
that timing is the cause, so this is not a report. It resembles the withdrawn
OSPF item below: a connect that picks the default route's address.
Evidence: [FINDINGS.md → Wire](./FINDINGS.md#first-connect-the-85-s).
Unchanged on 7.26rc2 (2026-12-21): 85 s on every fresh boot, the first SYN from
10.0.2.15 in all three wire boots. On 7.26rc4 (2026-12-27) 5 of 6 fresh boots took 85–86 s;
two of those were captured, both with a first SYN from 10.0.2.15. The sixth connected from
`192.0.2.2` in about a second.

## 6. 7.26beta5 and beta7: a `run-script` line has more than the documented policies

The manual says a CMR script runs on each client "with the `read`, `write`,
`test`, and `reboot` policies", and lists `/user add`, `/user group add`,
`/tool sniffer` and `/system backup save` as failing with
`not enough permissions (9)`, and sensitive values as `*`.

On 7.26beta5 the controller requires `write` and `reboot` on the login that
sends `run-script`. That gate is consistent. We sent the same lines from two
controller logins: full `admin`, and a group with
`read,write,reboot,test,api,rest-api` (no `policy`, no `sensitive`). Both gave
the same results on the client:

| Line | Manual | 7.26beta5, either sender |
|---|---|---|
| `/user/add name=… group=full password=…` | not enough permissions (9) | success, full user created |
| `/user/add name=… group=read password=…` | not enough permissions (9) | success, user created |
| `/user/group/add name=… policy=read` | not enough permissions (9) | success, group created |
| `:put [/ppp/secret/get … password]` | `*` | prints the password |
| `/system/backup/save name=… dont-encrypt=yes` | not enough permissions (9) | success, `.backup` file created |
| `/tool/sniffer/start` | not enough permissions (9) | success |
| `/system/script/add … policy=read,write,test,reboot,policy,sensitive` | saved as `reboot,read,write,test` | saved with all six policies, owner `*sys` |
| `/export file=…` | `/export` works | not enough permissions (9) |

So a controller login without `policy` or `sensitive` can, through CMR, create
a full user and read secrets on every client it selects. centrs saw
`/user add` start working in 7.26beta4.

**Question:** which is intended? Either the client limits a CMR script to the
documented four policies (or to the sender's), or the manual should describe
what a CMR script may do. Evidence:
[FINDINGS.md → run-script and policy](./FINDINGS.md#run-script-and-policy),
[evidence/7.26beta5/policy.json](./evidence/7.26beta5/policy.json).

**Still present on 7.26beta7** (2026-11-24): the same study gave the same result
for all 26 client cases and all four controller logins
([evidence/7.26beta7/policy.json](./evidence/7.26beta7/policy.json)).
**Still present on 7.26rc2** (2026-12-21), again all 26 cases and all four logins
([evidence/7.26rc2/policy.json](./evidence/7.26rc2/policy.json)).

**Answered by the manual** (read 2026-12-27). It now says a script runs with `reboot`,
`read`, `write`, `policy`, `test`, `sniff` and `sensitive`, warns that a script can add
users and read passwords, and says `/export file=` fails because `ftp` is not granted.
So creating users and reading secrets, as every run above did, is documented, and the
original question is settled. One detail differs: the manual says a saved script has the
seven policies, and ours, which asked for six, kept those six. We did not find the policies the **controller** login needs in the page: the lab
measures `read`, `write`, `test` and `reboot`, all four
([FINDINGS.md → Which controller logins](./FINDINGS.md#which-controller-logins-may-send-a-script)).
This report is kept as the record; do not send it.

## 7. 7.26rc4: `run-script` leaves out an unpaired client without saying so

When a multi-client `/cmr/device/run-script` selects a client it cannot run on, what it
prints depends on why:

| Selected client | `run-script` on the other clients | The client's row in the output |
|---|---|---|
| Paired, but disconnected | runs | `skipped`, `disconnected` |
| Lost its pairing (`/cmr/client/set enabled=no`, then `enabled=yes`) | runs | **none** |
| Its row was removed and it came back pending | runs | **none** |

Reproduce on a controller with one paired client, `cmr-client`:

```routeros
# client: clears the pairing (intended, report 4)
/cmr/client/set enabled=no
/cmr/client/set enabled=yes
# controller, once the row shows p (REMOTE-PENDING)
/cmr/device/run-script labels=all script=":put hi"
```

```text
Columns: DEVICE, STATUS, OUTPUT
DEVICE          STATUS   OUTPUT
cmr-controller  success  hi
```

`cmr-client` is connected, and the manual says `all` "selects every device", but nothing
says it was left out. Naming both rows with `numbers=` gives the same output. Selecting
only the unpaired client does fail, with `no devices selected`.

Not running on an unpaired client is right. The problem is that a fleet change looks
complete: every row printed says `success`.

**Expected:** a row for a selected client that is not paired, for example `skipped`,
`not paired`, as a disconnected one already gets. Or a sentence in the manual that
unpaired clients are never part of a selection. Evidence:
[FINDINGS.md → Unpaired and disconnected clients](./FINDINGS.md#unpaired-and-disconnected-clients-in-a-selection),
[evidence/7.26rc4/selection.json](./evidence/7.26rc4/selection.json). centrs measured
the same ([centrs#657](https://github.com/tikoci/centrs/issues/657)).

## 7.26beta1 findings (reports 1–4)

**Status:** beta field notes. These are early observations
from one release (7.26beta1) on x86 CHR. They are not a verdict on CMR, and a
later beta may change any of them.

Everything here was reproduced on disposable CHRs built by this example
(see [README.md](./README.md)). No physical router was used and no upgrade was
run. Each finding was reproduced at least twice: once by the run that found it,
and again on a fresh lab on 2026-10-06 (UTC). Raw evidence is in
[REPORT.md](./REPORT.md) and [evidence/7.26beta1/](./evidence/7.26beta1/).

![CMR lab topology](./config/topology.svg)

Four CHRs, all 7.26beta1 x86. Only the controller has the `cmr` package; the
clients use the built-in `/cmr/client`. The remote client can reach the
controller's loopback only through OSPF via the transit router. The local client
has no `controller-addresses` and finds the controller by discovery. Every CHR
also has a QEMU user-mode NIC (`ether1`) for host management. tcp/54321 is
filtered on that NIC, so CMR traffic uses the socket links.

## What worked

Most of what we tried worked first time:

- Controller package on one router, built-in client everywhere else. The dynamic
  `cmr` service listens on tcp/54321.
- A routed client pairing to a loopback two OSPF hops away, and a directly
  attached client finding the controller with no address configured.
- All six combinations of client `none`/`password` and per-device controller
  `none`/`password`/`confirm` paired from a fresh state.
- Labels and auto-labels, `/cmr/device/run-script` across all four routers with
  per-device output, and a topology layout with four nodes and three links that
  match the cabling.
- Alerts for a log regex, a bridge being added (with the exception in finding 3),
  `disconnected-more-than`, `connected` and `rebooted`. HTTP webhooks were POSTed
  to a listener on the host with substituted fields, and `action-failures` stayed
  at 0.
- A pinned upgrade rule is selected by labelled devices (no upgrade was run).
- Binary backup: `/system/backup/save`, then `/cmr set enabled=no`, then
  `/system/backup/load` brought back the controller settings, device identities,
  labels and pairing IDs.
- Clients reconnected with their pairing intact after a clean `/system/reboot`,
  after a hard power-off of the client VM, and after a controller reboot.

## 1. Export omits the controller settings

`/cmr/export`, `/cmr/export verbose` and `/export verbose` (and
`/export show-sensitive`) include `/cmr alert`, `/cmr layout` and `/cmr upgrade`
rules, but not the server settings. On a controller with:

```routeros
/file/add type=directory name=cmr-packages
/cmr/set enabled=yes packages-directory=cmr-packages/ track-topology=yes \
  fetch-comments=yes auto-labels=all
```

`/cmr/print` shows those values, but no export contains a `/cmr set` line.
Apart from the rules, the verbose export has only a `/cmr client` stanza, with
the comment `# settings ignored because used by local controller`.

Labels assigned with `/cmr/device/set labels=…` are also not exported. That may
be intended, because device rows carry pairing state.

**Expected:** an export that recreates an enabled controller with its package
directory and topology options. A binary backup does restore them.

## 2. Client `pairing-requirement=confirm` is documented but not accepted

The [CMR manual](https://manual.mikrotik.com/docs/management-tools/cmr/) lists
`none`, `password` and `confirm` for the client's `pairing-requirement`.
`confirm` means local approval with `/cmr/client/pair`. On a 7.26beta1 client:

```routeros
/cmr/client/set pairing-requirement=confirm
# syntax error (line 1 column 37)
```

`/console/inspect` completion offers only `none` and `password`, and
`:parse` rejects the line too. On the controller, completion offers all three
values both globally (`/cmr/set`) and per device (`/cmr/device/set`), and
per-device `confirm` works (it is one of the six pairings above).

**Expected:** either client `confirm` as documented, or a manual note that it is
not in this beta. There is a `/cmr/client/push-button` command, which we did
not test.

## 3. The first bridge added to a device does not fire `interface-change=added`

A rule like this on the controller:

```routeros
/cmr/alert/add name=br-add labels=remote interface-type=bridge \
  interface-change=added action.log="IFACE [identity] [iface-name]"
```

Then, on a paired client that has **no bridges yet**:

```routeros
/interface/bridge/add name=first-probe     # rule stays at fired=0 (watched 90 s)
/interface/bridge/add name=second-probe    # fired=1 within ~10 s, log names second-probe
```

What we checked:

- The client had been paired and monitored for about two minutes first, so a
  startup window is unlikely. A log-regex alert on the same client fired normally.
- The same happened on three different clients: remote with the rule above,
  and transit and local with an untyped rule (`interface-change=added`, no
  `interface-type`). Each missed the first bridge and caught the second.
- It is per device, not per rule. A rule created *after* a device already had a
  bridge fired on its first match.
- When the client already has a bridge before CMR starts, a later addition
  alerts. The example's default lab does this.

**Expected:** the first bridge on a device alerts like the rest. We have not
looked into the cause; it might be that a device with no interfaces of that type
has no starting list to compare against.

## 4. Question: client disable/enable clears its pairing, but a reboot does not

On a paired, connected client:

```routeros
/cmr/client/set enabled=no
/cmr/client/set enabled=yes
```

The client reconnects but comes back as `waiting-for-pairing,connected` with
`pairing-status=password required/ok…`. The controller keeps the device row
(identity and labels) and flags it `p` (REMOTE-PENDING). It stayed that way for
the 45 s we watched, and pairing again with credentials restored it. A clean
`/system/reboot` or a hard power-off of the same client keeps the pairing.
Reproduced on two clients, both left at the default `pairing-requirement`
(which asks the controller for a password).

The manual says disabling the client removes the CMR-managed (`Y`)
configuration, but it does not mention pairing. If clearing the pairing is
intended, a sentence in the manual would help. It is easy to do by accident
while troubleshooting.

## Checked and withdrawn: "routed client does not reconnect after restart"

An earlier run reported that the routed client stayed `paired,disconnected`
for 90+ seconds after a restart, while OSPF was Full and pings to the controller
worked. That was caused by our lab, not by CMR:

- While OSPF had no route to `10.255.0.1`, the client's TCP connect followed the
  DHCP default route out of `ether1`, using that NIC's address `10.0.2.15` as
  its source.
- OSPF came back seconds later, but connection tracking showed the same socket
  (same source port) still retrying its SYN from `10.0.2.15`, with growing
  gaps. Every QEMU user-mode NIC is `10.0.2.15`, so no reply could ever arrive.
- Only after that socket gave up did a new attempt, from `198.51.100.2`,
  connect. That was about 85 s after the route had come back.

We reproduced this by rebooting the controller, which withdraws the OSPF route.
The earlier failures were client restarts; we infer they were the same race at
boot, with the client dialling before OSPF had installed the route. Our own
unfixed restarts reconnected about 6 s after REST came up, so the race does not
happen every time.

Adding `chain=output out-interface=ether1 dst-port=54321 action=reject
reject-with=tcp-reset` cut the reconnect after a controller reboot from about
95 s to about 22 s. The counter showed exactly one rejected packet. The example
now includes that rule, and with it the full `--probe` run (stop the remote,
start it, require reconnect without re-pairing) passes.

What this means for real networks: if a client's route to the controller can be
withdrawn while a default route exists, the reconnect attempt may leave with the
wrong source address. If replies to that address cannot get back, the reconnect
waits out one TCP SYN timeout (about 90 s here) after the route comes back.

## Small notes (not bugs)

- The default `packages-directory` is `cmrpkgs`, but no such directory exists on
  a fresh install. A new value must be an existing directory and end in `/`
  (`cmr-packages` is rejected, `cmr-packages/` is accepted). Once changed, the
  default cannot be set back unless a `cmrpkgs` directory is created first.
- The default upgrade rule (`channel=stable`, cannot be edited) shows 7.24.5 as
  `available-version`, with the `U` flag, on 7.26beta1 devices. That is a
  downgrade. The manual explains the default rule, but a "U" for a downgrade is
  easy to misread.

## Not tested

WiFi provisioning and radio alerts (CHR has no radios), VLAN provisioning,
application traffic, DHCP-option discovery, push-button pairing, wrong-password
handling, real upgrades, ARM CHR, and anything after 7.26beta1.
