# Lab: Networka against RouterOS

<!-- cspell:ignore addres adress Zrich parameterisation licence prnt -->

**Question:** how does [Networka](https://github.com/narrowin/networka) (`nw`) behave against real
RouterOS routers when it is used on its own, without containerlab? What works, what does not, and
whose job is each fix? Tracking issue: #473.

**Environment:** Arch Linux x86_64 with KVM, quickchr 0.10.0 from this checkout, 2026-12-28.

| | Version |
|---|---|
| Networka | 0.10.1 from PyPI. `main` (`18dc4f2`) is the same commit as the release |
| scrapli | 2026.11.12 (libscrapli 0.0.8), pinned by Networka. The scrapli-only parts also ran with 2026.12.26 (libscrapli 0.0.10), the newest |
| RouterOS CHR x86 | 7.25.3 (stable), 7.24.8 (long-term), 7.26rc4 (testing) |
| Python, OpenSSH | 3.14.8, the host's OpenSSH client |

`nw test`, which drives containerlab topologies, was not run: that it needs containerlab is a decision
(Networka's ADR 0004), and nothing here gave a reason to question it. `nw intent` works on any
router that SSH can reach, and that is the part a quickchr user wants.

## Summary

**Works well.** Setup with a password or a key, command output (5,000 lines, 3,000-character
values), groups in parallel, `nw intent` (faults included; no `pass` that went against both of quickchr's own readings, just before and just after),
`nw backup`, and `nw firmware` (two group upgrades, one with a cable pulled during `apply`, so that the link was down across the reboot).
Whatever ran on all three RouterOS versions behaved the same on each.

**The drafted bug report holds, but it is wider than it said and belongs to libscrapli.** A command
hangs when it ends in white space, and also when the terminal happens to wrap it right after a
space. The second form hits ordinary long commands.

**The finding that matters most to a RouterOS user:** `nw run` reported success for 14 of the 32
failing commands in the test set. It did the same for a read-only user's `not enough permissions`, and for a
real `/import` that stopped half-way.

| # | Finding | Whose | Cause |
|---|---|---|---|
| [1](#1-a-space-at-the-end-or-at-the-edge-of-the-screen-hangs) | A command hangs if a space ends it, or ends a screen row | libscrapli | seen |
| [2](#2-errors-reported-as-success) | RouterOS errors reported as success | Networka | seen |
| [3](#3-router-names-and-menus-that-the-prompt-pattern-does-not-know) | Routers named like `R1 (core)` cannot be reached; long menus hang; replies cut short | scrapli's definitions | seen |
| [4](#4-the-ssh-login-limit-and-networkas-retry-delay) | RouterOS refuses password logins after 10 or 11 quick ones; the default retry delay rarely gets past that | RouterOS, and a Networka default | seen, model inferred |
| [5](#5-a-print-longer-than-4098-lines-hangs) | A `print` of more than 4,098 lines hangs | Networka | seen |
| [6](#6-questions-from-the-router-look-like-a-dead-session) | Questions from the router (`address:`, `[y/N]`) end in a misleading timeout | Networka | seen |
| [7](#7-an-intent-check-whose-error-contains-a-bracket-crashes-the-report) | `nw intent` crashes while printing an `error` verdict | Networka | seen |
| [8](#8-output-modes--o-raw-and--o-json) | `-o raw` fails without a word; `-o json` mixes log lines into the JSON | Networka | seen |
| [9](#9-smaller-points) | Smaller points | several | |

"Seen" means that the bytes, the source or a controlled change showed the cause. "Inferred" means
that the results fit it and nothing contradicted it.

How often it ran, with the same result every time unless the finding says otherwise:

| Finding | Runs |
|---|---|
| 1, trailing white space | 3 on each of the three versions |
| 2 and 6, the 46 commands | 3 on each of the three versions, not quite alike: see below |
| 1, screen edge: a space at 7 columns for 2 router names, and 40 random texts | 1 on each of the three versions |
| 1, the benchmark line | twice: 2 router names with a key and with a password, on each of Networka 0.10.0 and 0.10.1; once: 16 router names on 0.10.1; all on 7.25.3 |
| 2, the exec channel | 4 on each of the three versions |
| 3, router names; 9, own and packaged sequences | 1 on each of the three versions |
| 4 | per version: 15 bursts, at least 35 pauses, 9 series of retries, 6 of paced logins, 8 `nw run` after a refusal, 5 loops of 20 |
| 5 | 7 prints longer than the screen with several terminal sizes and row counts on 7.25.3, and one of 5,000 rows on each of the three versions; all 10 hung |
| 7 | 7.25.3 only: 3 runs, 4 crashes in each |
| `nw intent` | 3 runs, on 7.25.3 only |
| `nw backup`, setup | 2 runs each, on 7.25.3 only |
| `nw firmware` | 2 runs, 7.24.8 to 7.25.3 |

The three runs of the 46 commands differ in two ways, and 14 of 32 is the count of the last one:

- 45 commands were the same and gave the same exit codes each time. The other one was `addres=` in the first run,
  which Networka passed on and RouterOS took without an error, and `adress=`, which RouterOS refuses, in the other two.
- `}` and `$nope` counted as errors at first. Plain `ssh`, added in the second run, showed that RouterOS takes both
  without a word, so the last run counts them as good. The raw counts were 17, 16 and 14.

## Running it

Each script starts its own CHRs, installs Networka into a temporary directory, and removes both.
Run one at a time: two at once overloaded the host and gave false timeouts.

| Script | What it measures | Time |
|---|---|---|
| `setup.ts` | a fresh machine to a working `nw run`, with Networka's own defaults in an empty home directory | 6 min |
| `trailing.ts` | commands that end in white space, other odd characters, the bytes, whether the command ran | 6 min |
| `wrap.ts` | the screen-edge rule, other terminal sizes, scrapli alone | 5 min |
| `stall.ts` | the benchmark line of 30 commands that "did nothing for a minute" | 10 min |
| `scrapli.ts` | trailing white space with scrapli alone, on RouterOS and on a Linux sshd | 3 min |
| `run.ts` | exit codes for 46 commands, the packaged sequences, long output, router names, sessions, plain `ssh` in comparison | 25 min |
| `logins.ts` | the SSH login limit | 70 min |
| `intent.ts` | seven checks through link, fault, firewall and login failures | 7 min |
| `backup.ts` | backup, restore on the same and on another router, import | 5 min |
| `firmware.ts` | 7.24.8 → 7.25.3 on a group of two | 30 min |

`nw.ts` is the shared harness. It keeps Networka away from the real `~/.config/networka`, and writes nothing to
`~/.ssh`. OpenSSH takes the home directory from the password database, so `HOME` alone does not do it: the lab sets
`ssh_config_file: false` and `ssh_strict_host_key_checking: false`. OpenSSH still offers a key with a default name
(`~/.ssh/id_ed25519`, …) to the lab's routers; `setup.ts` hides those too. The lab uses an ssh-agent
of its own, and passes passwords only in `NW_PASSWORD_<DEVICE>`. `tap.py` stands in for `ssh` and logs
the bytes of both directions. The results are in [`runs/`](./runs/), one JSON object per line.

## 1. A space at the end, or at the edge of the screen, hangs

`nw run r1 '/system/identity/print '` waits for the whole `command_timeout` (60 s by default) and ends
with `Device did not acknowledge the command`, exit 1. The command does not run.

| Command | Result |
|---|---|
| ends in one or five spaces, `;` and a space, a tab, or CR; or is only a space | hangs, exit 1 |
| `:put<Tab>"x"`: a tab inside | hangs (the router treats Tab as completion and redraws the line) |
| `:put "Zürich ☂"`: non-ASCII | hangs (the router drops those bytes, so the echo differs) |
| ends in a newline | **exit 0 with an empty reply** |
| two lines in one command | **exit 0 with the second reply only** |
| ends in `;`, starts with a space, double spaces, `?` in quotes, escapes, empty | works |
| ends in a space and `?` | exit 1 at once with RouterOS's own error, which is right |

**Cause (seen).** scrapli types the command, waits until the router has echoed it, and only then sends
Return. The router does echo the space:

```text
sent      /system/identity/print␠
received  /system/identity/print␠
          (nothing more until the timeout: no Return)
```

libscrapli tidies what it reads before it compares. `ProcessedBuf.appendProcessedNormalized`
(`src/bytes.zig`) holds spaces and tabs back until it knows what follows, and drops them when a line
feed follows. `innerSendInput` (`src/session.zig`) then looks for the *untrimmed* command. At the end of
a command nothing follows, so the space never arrives.

**The same rule hits long commands.** Networka asks RouterOS for a 511-column screen. The router
breaks the echo of a longer command after column 511, and a space just before that break is dropped
as well. So a command without white space at its end hangs if a space lands on the last column of a
screen row, and works if none does. The prompt counts, so the router's name decides which commands hang:

- One space moved past the edge a column at a time, 600 characters: hangs at column 511 and works at
  508–510 and 512–514. A name two characters longer moves the hanging command by two.
- 40 random texts of 480–3,480 characters: the rule predicted all 40. 23 worked and 17 hung. Same on
  all three versions.
- An 8,000-character word works. 500 characters of `:put 1; :put 1; …` hang.

**The benchmark line.** A line of 30 `/ip/route/add` commands had "done nothing for a minute" on 0.10.0 with a
password, while 28 such commands ran on 0.10.1 with a key. We don't have the original, so the lab rebuilt one (3,991
characters). On a router with a name of 12 letters, for which the rule says "hangs", it hung on 0.10.0 and 0.10.1, with
a key and with a password, for 61–63 s, and applied nothing. With a name of 10 letters, for which it says "works", all
eight runs added the 30 routes, in 1 to 1.4 s. Then the same line ran for 16 names, 1 to 16 letters long: 5 hung, 11 worked, and the
rule predicted all 16. So once the login works, neither the password nor the version matters, only where the spaces fall. *Inferred:*
the original hung for the same reason, and the 28 commands happened to fit. The rule gives 32 of 78 prompt lengths at
which these 30 commands hang.

**What it does to the rest.** The next command of a sequence is never sent, and the replies so far are
kept. Devices run in parallel, each in its own session: two that hung took 9 s together with a 9 s
limit. The next `nw run` works.
A changing command (`/system/identity/set name=after` and a space) had not run 3 s later. So this costs
time and a failure, not a silent change.

**Whose.** libscrapli's. scrapli alone does the same with `input_handling` `fuzzy` and `exact`, and with a
trailing space also against a plain Linux sshd with bash. `src/bytes.zig` and `src/session.zig` are
unchanged on libscrapli `main` (`5bb8fdb`). No issue about it was found in their trackers.

**What helps meanwhile,** tried by patching Networka 0.10.1:

- `command.rstrip()` before `send_input` in `transport/scrapli_sync.py`: a command that ends in a space,
  `;` and a space, a tab or a newline works, and the newline form gets its reply back.
- A wider terminal, `_ROUTEROS_SUFFIX = "+ct4000w4098h"` instead of `+ct511w4098h`: the command that hung at column 511
  works, with no added delay. It should move the edge to column 4,000 (not tried there), so it makes the hang rare, not
  impossible. It has a price for very long prints, see [finding 5](#5-a-print-longer-than-4098-lines-hangs).
  (Don't go to `65535h`: some logins then took 17–77 s.)
- `InputHandling.IGNORE` is only half a fix. Nothing hangs, but a command that ends in white space gets its
  echo back as the first line of the reply. `send_command` removes a first line that equals the command, and
  it compares the stripped line with the unstripped command. A plain command's reply is clean.

## 2. Errors reported as success

46 commands ran through `nw run` and through plain `ssh router 'command'`. 32 of them are errors.

| | Networka | plain `ssh` |
|---|---|---|
| errors reported as errors | 18 of 32 | 31 of 32 |
| good commands reported as errors | 3 of 14 | 0 of 14 |

Reported as success (exit 0):

```text
/ip/address/add address=999.1.1.1/24 interface=ether1   invalid value for argument address
/system/scheduler/add name=s interval=soon              invalid time value for argument interval
/interface/bridge/add name=b admin-mac=zz:zz            invalid value of admin-mac, mac address required
:error "deliberate"                                     deliberate
:put (1 / 0)                                            division by zero
/import file-name=nope.rsc                              Cannot open import file, file does not exist
/import file-name=lab-bad.rsc                           Script Error: expected end of command (line 2 column 4)
/tool/fetch url="http://127.0.0.1:9/x" output=none      … failure: Connection refused
:put before; <failing command>   (5 different ones)     before / bad command name prnt, before / no such item, …
<failing command>, newline, :put after                  after   (the first reply is lost, finding 1)
/system/identity/set name=x   as a read-only user       not enough permissions (9)
```

The last one is not in the 46. Two that hurt in practice were met by accident: the read-only user's
change, and the import of a backup's export in [`nw backup`](#nw-backup), which stopped at line 13,
left the router half configured, and exited 0.

The other way round, `:put "failure: only text"`, `:put "no such item in stock"` and
`:put "bad parameterisation"` exit 1.

**Cause (seen).** `send_command` in `transport/scrapli_sync.py` calls a reply a failure if scrapli does, if it
starts with one of seven phrases (`_ROUTEROS_ERROR_PREFIXES`), or if the whole reply is
`value of … out of range (…)`. The docs say so ("Exit status" in `running-commands.md`), so the rule is
documented. What it misses is not.

**How far a longer list gets,** counted from the replies in `runs/run-matrix-3.jsonl`, the same on all three versions:

| Change | Catches, of the 14 |
|---|---|
| also `invalid value for argument`, `invalid value of`, `invalid time value for argument`, `Script Error:`, `Cannot open import file`, `division by zero` | 6 |
| and test the last line of the reply too, not only its start | 5 more: the `fetch`, and four of the `:put before; …` |
| no phrase can | 3: `:error` gives only the script's own words (2), and `nw run` drops the first reply of the two-line command |

`not enough permissions` belongs on that list too, for the read-only user. None of this flagged another good command
in the set, but a list still cannot tell an error from a reply that reads like one.

**A better source exists.** When a command runs without a terminal, RouterOS adds the place to a runtime error,
`no such item (/ip/address/remove; line 1)`, and returns an exit status. In this lab
`ssh router 'command'` ended with 1 for every one-line error above, on all three versions. The one miss is the
command of two lines separated by a line feed: both replies arrive, but the status is the last line's.

**Don't rely on the exit status alone before 7.26beta3.** RouterOS there sometimes sends 0 for a failed command, typically when it is
the first to use certain menus after boot or after they sat idle. This lab did not run into it. centrs measured it on 7.24.8,
7.25.3 and 7.26beta1 ([centrs#741](https://github.com/tikoci/centrs/issues/741)), and MikroTik fixed it in 7.26beta3. The text
still shows the error. centrs' rules for REST output
([`routeros-errors.ts`](https://github.com/tikoci/centrs/blob/06aae0cd/src/core/routeros-errors.ts)), applied to the saved `ssh`
replies, recognize 13 of the 14 on each version; the two-line command is again the miss. They also flag one good command,
`:put "failure: only text"`. For SSH itself centrs also looks at how the raw output ends: RouterOS closes an error with a bare
line feed, and other output with CRLF. The lab trimmed that before saving, so it is not tested here.

That channel was tried further, 30 commands over one shared connection (OpenSSH `ControlMaster`):

- 0.2 to 0.7 s for all 30, one login in the router's log.
- No echo and no prompt to wait for, so findings 1, 3 and 5 cannot happen. A trailing space, a tab, a prompt
  look-alike, 5,000 lines and a 15,578-character command of 200 `add`s all worked. Non-ASCII characters
  no longer hang, but the router still drops them (`Zürich` becomes `Zrich`).
- A missing property is an error at once, not a question (finding 6).
- **`/system/reboot` does not ask.** Whoever switches loses that safety net.

Whether that suits Networka is for its maintainers. It would need another path beside scrapli.

## 3. Router names and menus that the prompt pattern does not know

scrapli's RouterOS definition finds the prompt with

```text
\[[a-z0-9@.\-_+\s]{1,48}@[a-z0-9.\-_\s]{1,64}\].{1,16}>
```

- **A router with another character in its name cannot be reached at all.** `R1 (core)`, `R1/core`,
  `R1:edge`, `R#1`, `R1, Zürich`, `Zürich`, `it's R1`, `R&D`, `[R1]`, `R1 >`: 10 of 14 names tried.
  `R1`, `core-sw1.example`, `R1 Zurich` and 64 letters work. The login succeeds,
  the prompt is never recognized, and Networka says
  `TimeoutExceeded: session.Session authenticate: operation timeout exceeded`. Nothing points at the name.
  It took 11 s with the lab's one try and 10 s limit. With Networka's defaults, expect about 100 s: that is what the
  same error took in [Setup](#setup).
- **A long menu path hangs a sequence.** `/ip/firewall/filter`, then `print`: after `]` there are more than
  16 characters. `/ip/address` works.
- **A reply with prompt-like text is cut there, with exit 0.**
  `:put "note: [ops@nms1] > done"; :put b` returns `note:`. A comment or a log line can contain that.

**Cause (seen):** the same commands with only the pattern changed. Networka passes
`SCRAPLI_DEFINITIONS_PATH` through, so this works today, with a copy of scrapli's
`mikrotik_routeros.yaml` that has another `prompt_pattern` in both places:

```yaml
prompt_pattern: '^\[[^\r\n]{1,64}@[^\r\n]{1,64}\] [^>\r\n]{0,64}> ?$'
```

All 14 names, the long menu and the look-alike then work. A line that is exactly a prompt
(`:put "[admin@core] >"`) still fools it, which is hard to avoid with any pattern.

The pattern belongs to `scrapli/scrapli_definitions`; its `main` has the old one.

## 4. The SSH login limit, and Networka's retry delay

Networka logs in once per `nw run`, and a sequence reuses its session. A script with one `nw run` per
command meets RouterOS's limit on password logins. Measured with OpenSSH, the same on all three versions:

| `/ip/ssh password-authentication` | Password logins | Key logins |
|---|---|---|
| `yes-if-no-key` (default) | 10–11 in 2–3 s, then refused | 180 of 180, in bursts of 60 |
| `yes` | 10–11, then refused | 10–11, then refused |
| `no` | not possible | 180 of 180, in bursts of 60 |

- The refusal looks like a wrong password (`Permission denied`), and the log says `login failure for user …
  via ssh`. Other password users are refused too.
- **REST keeps working, but its first answer can be an error.** With two REST requests after each of 135 logins, 133 of
  them refused, all REST requests worked (3 series per version). When a series of paced logins ended in refusals and
  nothing had used REST for minutes, the first request got `500 … too many concurrent logins (6)` and the one 1 s later worked, on all three versions.
  Why was not looked at. It also ended `runs/logins-recovery.jsonl` early on 7.25.3 and 7.26rc4.
- **Silence ends it:** after 10 s without a try the next login always worked, after 4 s never. That is one
  login, not a full budget: after a pause of 30 s, 4–6 fitted before the next refusal, and after 60 s 10 or 11 again.
- **Trying again keeps it going.** With a try every 5 s it took 64–79 s to get back in, 7 of 9 times; the other two
  took 5 s and 37 s. With a try every 1–2 s it took 9–105 s, and more than 120 s 4 of 18 times.
- A steady pace only delays it. From a full budget, 11 or 12 logins fit at one every 0.5 s, 12 at one per second, and
  16 or 17 at one every 2 s.
- *Inferred:* a budget of about 10 logins that refills at about one per 6 s, and refused tries count too.
  All logins came from one address, so whether the budget is per source or for the whole router is open.
- **Keys during a refusal** (default setting): a user whose key had logged in before got in, 9 of 9 times. A user
  whose key had not was refused as well, 6 of 6. *Inferred* from that pattern; what RouterOS keeps was not
  looked at.

**Networka's `retry_delay` default of 5 s sits in the bad range.** After a refusal, `nw run` with a password
got in on 1 of 12 runs with 5 s and on 12 of 12 with 10 s. The benchmark line,
sent right after a refusal with 5 s, ran and added its routes in 1 of 4 tries. (An earlier 4 tries, all without
success, had a REST request in between, so they don't count here.) In a loop of 20 `nw run`, 10 s lost none, and 5 s
lost 4–6. ADR 0015 already mentions the refusal. What a user can do: use a key, put the commands into one
sequence, or set `connection_retries: 3` and `retry_delay: 10`.

**A password in the configuration does not spoil a key login.** Networka's transport guide says it tries the
password first. For a RouterOS user with a key that cost nothing: 20 `nw run` in a row worked with no password, a
wrong one and the right one, with no login failure in the router's log, on all three versions. *Inferred:* with
`yes-if-no-key`, RouterOS does not offer password login to a user who has a key. With `yes` this was not tried.

## 5. A `print` longer than 4,098 lines hangs

RouterOS pages a `print` that is longer than the screen, and Networka asks for a screen of 4,098 lines. At 4,090
rows the reply is there in 1.7 s. At 4,100 rows the router waits, and so does Networka, until the timeout:

```text
4092 lab   10.0.15.253  2026-12-29 04:54:11
-- [Q quit|D dump|down]
```

`print without-paging`, `print terse`, `export` and scripts are not paged. An address list from a blocklist
reaches this size. A higher screen moves the limit, but long prints then get slow, because the router starts to pad each
row to the screen width:

| Terminal | 4,200 rows | 5,000 rows | 7,900 rows | 8,100 rows |
|---|---|---|---|---|
| `511w4098h` (now) | hangs | hangs | | |
| `511w8000h` | 1.2 s | 1.9 s | 33 s, 3.9 MB | hangs |
| `4000w8000h` | 1.6 s | 2.1 s | not done after 60 s | hangs |

So the terminal size is no real fix here. `print without-paging` took 1.5 s for 4,100 rows and 20 s for 5,000 (2.5 MB,
padded too), and failed with the lab's 10 s limit on all three versions; Networka's default is 60 s. `print terse` took
3 s for 5,000 rows and is the one to recommend in the docs.

## 6. Questions from the router look like a dead session

```text
/ip/address/add interface=ether1     address:
/system/reboot                       Reboot, yes? [y/N]:
/system/backup/load name=x           password:
:put "never closed                   "...
```

RouterOS asks for a missing property, a confirmation or the rest of the line. Networka waits for the whole
`command_timeout` and says `Device did not acknowledge the command`. The router did acknowledge it, and
is waiting for an answer. Nothing was changed or rebooted in these cases. The bytes that would explain it
are known to Networka at that point, so the last line from the router in the message would do. For
a reboot, `:execute script="/system/reboot"` works (exit 0).

`/quit` as a command exits 1 at once with the same message.

## 7. An intent check whose error contains a bracket crashes the report

```yaml
- { device: r1, check: interface_up, params: { interface: ether9 }, expected: true }
```

on a router without `ether9` ends with exit 2 and, instead of the table:

```text
error: closing tag '[/interface/ethernet/monitor "ether9" once as-value]' at position 88 doesn't match any open tag
```

**Cause (seen):** `_print_report` in `commands/intent.py` puts the reason into a Rich table, and Rich reads
`[/interface/…]` as markup. Every RouterOS error that quotes the command contains such a bracket. The
verdicts of all other checks are lost from the screen; with `--save` they are in `results.json`, and
right. `nw intent replay` fails the same way. `rich.markup.escape()` or `Text()` around the cells fixes it.

Also: a menu without rows, such as `/system/identity`, cannot be read by `property`, because Networka
runs `print detail as-value` and RouterOS says `bad parameter detail`. The docs do not mention it.

## 8. Output modes: `-o raw` and `-o json`

- **`-o raw` says nothing when a run fails,** on 0.10.0 and on 0.10.1: no text on stdout or stderr, only exit 1.
  `_print_error` in `commands/run.py` prints nothing in raw mode. stderr would keep stdout clean.
- **`-o json` writes log lines to stdout.** When a first login is refused, the output starts with
  `[19:47:08] WARNING  Connection attempt 1/3 failed …` and the JSON follows. The log handler uses the
  default console (`common/logging.py`), which is stdout. This lab's own reader broke on it.

## 9. Smaller points

- **A command that appears twice in a sequence keeps only its last reply**, because replies are stored
  by command. `:put [/system/clock/get time]`, `:delay 2s`, and the first again return two results, not three.
- **Two of the ten packaged RouterOS sequences stop half-way.** `system_info` calls `/system/routerboard/print`,
  a menu that a CHR does not have, and `routing_info` calls `/routing/bgp/peer/print`, a RouterOS 6 menu
  (7 has `connection` and `session`). Each ends with a `syntax error` and exit 1, and the rest of the sequence does
  not run. The other eight work, on all three versions.
- **`nw backup` as a read-only user** exits 1, which is right. The reason it shows is an SFTP download error
  with a known-hosts warning in it, not the refused `/system/backup/save`.

## What works

### Setup

`setup.ts` starts from an empty home directory, with Networka's defaults and a quickchr machine as it
comes (`admin`, no password, 7.25.3).

| Step | Result |
|---|---|
| nothing configured, `nw run 127.0.0.1 … --platform mikrotik_routeros --port …` | `host key verification failed` after 14 s, three tries. The guide says to accept the host key with OpenSSH first |
| host key accepted, `admin` with an empty password, first login | 61 s, then a clear message: `The device shows its RouterOS first-login licence prompt. Log in once with an interactive SSH client and answer it, then retry` |
| the same again | the router now asks `Change your password (Ctrl-C to skip)`, `new password>`. Networka does not know that prompt: 101 s, `operation timeout exceeded` |
| a user with a password | works, 1.2 s. The packaged `system_info` sequence fails on a CHR ([finding 9](#9-smaller-points)) |
| wrong password | `Authentication failed … 'permission denied'`, 12 s |
| `nw config init --yes`, one device file, `.env` filled in | works. `nw config validate` agrees |
| an SSH key, through a `Host` entry in `~/.ssh/config` | works, also with the user only there. A device name that OpenSSH does not know gives `could not resolve hostname` |

So a fresh CHR needs a password or a key before Networka can use it. `quickchr start --secure-login` gives it a key.
There is no setting for a key file: the key comes from the ssh-agent, `~/.ssh/config` or OpenSSH's default names.

### Output

A 3,000-character value, 5,000 lines of `:put` (2 s) and an `export` of 5,000 rows (3 s) arrived complete.
Commands that wrap work (apart from finding 1), and so do sequences that change the menu
(`/ip/address`, then `print`).

### `nw intent`

Two routers with a link, OSPF, a loopback behind the second one and a drop rule. Seven checks, saved and
replayed in every phase. `nw intent replay` gave the same exit code each time.

| Phase | Networka |
|---|---|
| all well | 7 pass, exit 0 |
| cable out (`link("ether2", "down")`) | carrier, ping and route fail; the check behind the ping gives `error` through `control` |
| cable back, `--until-pass 60 --consecutive 3` | exit 0 after 9 s, once OSPF was back |
| one-way loss (`fault({ drop: "egress" })`), carrier up | carrier passes, ping fails. The route fails as soon as OSPF has noticed |
| drop rule changed to accept / removed | `fail` / `error` (no row matches) |
| drop rule disabled | still `pass`: the check asks only for the action |
| router paused, stopped, login refused | `error` for everything on it, after 101 s, 11 s, 11 s |

**No false `pass`.** In the second and third run quickchr read the same facts just before and just after each of
the 11 phases with these checks, without Networka: five as REST menus, the two pings with a command over REST's
`/rest/execute`. Each run gave 71
verdicts. Of the 45 and 43 that were `pass`, 38 and 37 agreed with both readings. The other 7 and 6 agreed with one
of the two, because the network was changing during the check. None went against both. One answer surprises at first and is documented: an empty
table gives `error` and not `fail` (no OSPF neighbor left, `expected: 1`). One to know when writing a
check: ours compared only the rule's `action`, so it still passed with the drop rule disabled. Adding
`disabled: false` to `where` should catch that; the docs do it for WireGuard peers. Not tried here.

### `nw backup`

The binary backup and the export arrive. `--delete-remote` leaves nothing
on the router; without it both files stay there. The backup is not encrypted and holds passwords in clear text; the
export leaves them out (RouterOS's default).

**A complete restore, which Networka's docs say nobody has recorded.** Router with an address, bridge, address
list, PPP secret and script; `nw backup config`; all of it deleted; `nw upload r1 nw-backup.backup`; then

```sh
nw run r1 ':execute script="/system/backup/load name=nw-backup password=\"\""'
```

The router rebooted and everything was back, the PPP password included. The plain `load` from the docs asks
for a password and hangs under `nw run` (finding 6); the docs do say to use the console.

On *another* CHR of the same version the same file loads too, but the router is then off the network. Its NIC
has another MAC address, comes up as `ether2`, and the restored DHCP client points at a missing `ether1`. The
docs rightly say to restore on the original device.

The export on a fresh router: `/import` stopped at line 13, `client with such name already exists`, because a
CHR has a DHCP client from the start. Identity, script and everything after were missing, and `nw run` exited 0
(finding 2).

### `nw firmware`

A group of two linked CHRs, 7.24.8 → 7.25.3, with MikroTik's `.npk` checked against its published SHA-256.
Two runs:

- A plan with a wrong hash is refused before anything is uploaded.
- `stage` took 175 s for both routers (21 MB each over a user-mode NIC). `apply` rebooted both at the same
  second, and both ran the new version 20 s later. Addresses and VRFs kept, no scheduler entry or package left.
- **Run 2, with `ether2` of one router pulled 45 s into `apply`:** Networka had read the ports by then, and the reboot
  came later. `apply` exits 1 and names the cause:
  `r1 FAIL Port state differs from before the reboot: ether2 status "link-ok" -> "no-link"`. Both routers do run
  7.25.3, and the output says that too. It waited for the whole recovery deadline first.
- Staging the installed release again is refused, exit 2.

The docs warn that the first package install on a fresh CHR can erase VRFs. That did not happen here with
an empty VRF (4 of 4 routers).

## The drafted bug report

Draft before the lab: "on RouterOS, `nw run` never finishes if the command ends in a space; waits the whole
`command_timeout`, then fails with *Device did not acknowledge the command*".

- **Right:** the symptom, the duration, and that the command does not run.
- **Corrected:** it does finish, with exit 1 after `command_timeout`. The router does echo the space; libscrapli
  holds it back. It is not specific to RouterOS or to Networka.
- **Added:** the same bug without any trailing space, at the edge of the screen.
- **Where:** `scrapli/libscrapli`. For Networka, one small issue: strip trailing white space and ask for a
  wider screen until libscrapli is fixed.

### Draft for `scrapli/libscrapli`

> **`send_input` never sends Return when the echoed input has white space before a line break or at its end**
>
> scrapli 2026.11.12 and 2026.12.26 (libscrapli 0.0.8 and 0.0.10), `system` transport, `input_handling`
> `fuzzy` (default) or `exact`.
>
> ```python
> cli.send_input("echo hello ")   # bash over OpenSSH: TimeoutExceeded
> cli.send_input("echo hello")    # works
> ```
>
> The device echoes the input with the space. `ProcessedBuf.appendProcessedNormalized` keeps the space in
> `pending` until something follows it, and `innerSendInput` waits for the untrimmed input in `processed`. Return
> is only sent after the match, so nothing ever follows.
>
> The same happens inside a long input. When the terminal wraps the echo right after a space, the device
> sends `…word \r\nword…`. The line feed resolves the pending space as trailing, it is dropped, and the input no
> longer matches. On MikroTik RouterOS with a 511-column terminal, 17 of 40 random inputs of 480–3,480
> characters hung, exactly those with a space in the last column of a row.
>
> Comparing against the input with the same normalization applied, or ignoring white space on both sides
> in the echo check, would cover both. `input_handling="ignore"` avoids the hang, but then the echo is part of the
> result.

### Draft for `scrapli/scrapli_definitions`

> **mikrotik_routeros: identities with other characters and long menu paths never match the prompt**
>
> `[a-z0-9.\-_\s]{1,64}` leaves out characters that RouterOS allows in `/system/identity`, for example `R1 (core)`,
> `R1/core`, `R#1`. `open()` then times out in authentication. `.{1,16}>` is too short for a menu such as
> `[admin@R1] /ip/firewall/filter>`. And because the pattern is not anchored, `:put "note: [ops@nms1] > done"` ends
> the reply early.
>
> `^\[[^\r\n]{1,64}@[^\r\n]{1,64}\] [^>\r\n]{0,64}> ?$` worked for 14 of 14 identities (the current pattern: 4), long menus
> and that reply, on RouterOS 7.24.8, 7.25.3 and 7.26rc4.

## Contributions to Networka, ranked

1. **Bug report: errors reported as success** (finding 2), with the missing phrases, the exec-channel result and its
   limit before 7.26beta3. It is the one that can hurt someone.
2. **Three small fixes:** `rstrip()` and a wider terminal, `+ct4000w4098h` (finding 1), and escaping in
   `_print_report` (finding 7). Each is a line or two, and this lab can test it.
3. **Bug reports to scrapli** (findings 1 and 3), linked from Networka.
4. **Docs for RouterOS:** `retry_delay: 10` and why, `print terse` for long lists, the restore that worked, and
   which characters a router name can have until scrapli's pattern changes.
5. **stderr for `-o raw` failures and for logs under `-o json`** (finding 8).
6. **Two packaged sequences** (finding 9): `/routing/bgp/session/print` for RouterOS 7, and `system_info`
   without the routerboard line, or one that goes on after an error.
7. **RouterOS results they do not have:** the restore, and the upgrade with a cable pulled before the reboot.

Nothing was sent to either project.

## RouterOS facts from this lab

Not in our docs or skills before:

- The password-login limit (finding 4). Recorded in `provisioning.instructions.md`.
- `ssh router 'command'` names the place of a runtime error and returned exit status 1 for every failed one-line command here,
  on 7.24.8–7.26rc4. If line feeds separate several commands, the last one decides. Before 7.26beta3 the status is sometimes 0
  all the same ([centrs#741](https://github.com/tikoci/centrs/issues/741)).
- A login name with `+ct<W>w<H>h` sets the terminal size, and `print` pages at `H` lines.
- The console drops non-ASCII input silently, with and without a terminal: `:put "Zürich"` prints `Zrich`. REST does not.
- A binary backup on a CHR with other MAC addresses leaves its first NIC unmatched, and the router off the
  network. quickchr has no way to give a new machine the MAC of an old one.

## Left out

- `nw test` (containerlab only, on purpose), `nw diff`, `nw cli` and the tmux panes, Explorer sync, `nw firmware
  downgrade` and `bios`.
- arm64 CHR, physical RouterBOARDs, IPv6, the `ssh2` transport, telnet.
- Networka with scrapli 2026.12.26 (it pins 2026.11.12).
- Whether the login limit is per source address (finding 4).
