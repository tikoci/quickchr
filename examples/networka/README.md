# `networka` — run Networka against two CHRs and have it notice a broken link

**Status:** opt-in smoke test (`EXAMPLE_FILTER=networka`) · Linux and Apple Silicon macOS · maintainer-supported

**Validated against:** RouterOS 7.25.3 · Networka 0.10.1

## What it does

[Networka](https://github.com/narrowin/networka) (`nw`) runs commands and state checks on a list
of network devices over SSH. Its own lab tests start a containerlab topology. This example is for
the other case: routers that quickchr runs.

1. Boot two linked CHRs, each with quickchr's managed SSH key (`secureLogin`).
2. Write Networka's inventory from `descriptor()`.
3. `nw run lab …` asks both routers for their version.
4. `nw intent run` checks that r1 can ping r2. It passes, fails after the example drops r2's end of
   the cable (`link()`), and passes again once the cable is back.

It grounds `descriptor()` as the source of another tool's inventory, and `link()` as a way to prove
that a check can fail.

## Run it

```sh
# Library API:
bun run networka.ts

# CLI:
sh networka.sh
```

Expected time: ~95 s with KVM, downloads included.

You also need [`uv`](https://docs.astral.sh/uv/) and OpenSSH (`ssh-agent`, `ssh-add`). `uvx` installs the
pinned Networka, and a Python if there is none, into the example's temporary directory. That directory
and the ssh-agent are gone afterwards, also after Ctrl-C. In `networka.ts`, Ctrl-C during a boot first waits for that boot to
end (about 45 s with KVM, longer without) and then removes the routers. Your own `~/.config/networka` is not read, and nothing
is written to `~/.ssh`. OpenSSH still offers a key with a default name (`~/.ssh/id_ed25519`, …) to the two
routers, because it finds that directory without `HOME`.

**There is no `networka.ps1`:** Networka has no native Windows build, because its SSH driver has none.
Intel Macs are left out for the same reason. See Networka's
[platform compatibility](https://github.com/narrowin/networka/blob/main/docs/platform-compatibility.md).

## Reading the result

`nw intent run` ends with 0 if every check passes, 1 if one fails, and 2 if it could not read
something. With the cable out, the example insists on 1 and on the line `Intent verdict: fail`: a 2 only shows that
the check did not run, and `uvx` ends with 1 as well when it can't install Networka.

Before you use `nw run` in a script, know that Networka 0.10.1 exits 0 for some RouterOS errors, such as
`invalid value for argument address`. The lab in `test/lab/networka/` has the list, and the other things
that a RouterOS user meets.

## If you copied only this directory

- Replace `../../src/index.ts` → `@tikoci/quickchr` (`bun add @tikoci/quickchr`).
- Copy `../lib.ts` alongside, or inline `runExample`, `exampleMachineName` and `check`.
- The CLI script needs `../common.sh`, and resolves quickchr via `$QUICKCHR` (default: the repo source CLI).

## Friction found

- **Writing the inventory is glue.** The descriptor has everything (host, port, user, key), but each
  tool wants its own file. In TypeScript that is ten lines. In the shell script it takes a line of
  Python to read the JSON and a `printf` for the YAML. A command such as `quickchr inspect --format networka <name>…`
  could print it. That is a suggestion, not a plan: Ansible or Nornir would want theirs next.
- **The key needs an ssh-agent.** Networka has no setting for a key file, so the key goes in through an agent
  or `~/.ssh/config`. The example uses an agent of its own. Keys are also the better login here: RouterOS refuses
  password logins after about ten quick ones, and Networka logs in once per `nw run`.
- **Two settings, or OpenSSH uses your own files.** `ssh_config_file: false` and
  `ssh_strict_host_key_checking: false`: changing `HOME` does not move `~/.ssh` for OpenSSH, and each new
  CHR has a new host key.
- **`quickchr start` prints the generated password.** With `--secure-login`, its summary has it in the `Login:` line
  and in the REST address. The shell script drops that output, so that the password stays out of CI logs.

## See also

- [`../harness/`](../harness/) — the same `descriptor()` handed to any tool.
- [`../mlag/`](../mlag/) — more ways to break a link: one-way loss, a frozen router, a power cut.
- [`../COVERAGE.md`](../COVERAGE.md) — capability coverage.
