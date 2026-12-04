# quickchr — work map

This file is a **map**, not a work log. Open work is tracked in
**[GitHub Issues](https://github.com/tikoci/quickchr/issues)**; see
[CONTRIBUTING.md "Tracking work"](./CONTRIBUTING.md#tracking-work) for the full scheme
and the label legend (`area:*`, `P1`–`P4`, `research`, `needs-decision`, `waiting`).

## Where things live

| Content | Home |
|---------|------|
| Open, actionable work | GitHub Issues |
| Design decisions & rationale | [DESIGN.md](./DESIGN.md) |
| Grounded RouterOS/QEMU behaviour facts | narrowest `.github/instructions/*.md`, else `docs/`, else `test/lab/<topic>/REPORT.md` |
| Shipped, user-facing changes | [CHANGELOG.md](./CHANGELOG.md) |
| Narrative history (incl. the old 674-line backlog) | git history — `git log -p -- BACKLOG.md` |

**One home per thing.** Don't mirror an open issue in a doc, or a doc's fact in an issue.
This file names no per-issue list to maintain — browse the live one below so nothing rots.

## Browse open work

The 674-line backlog was triaged into GitHub Issues (#37). Browse by facet — these links
stay correct as issues open and close:

- **By area** —
  [cli](https://github.com/tikoci/quickchr/labels/area%3Acli) ·
  [networking](https://github.com/tikoci/quickchr/labels/area%3Anetworking) ·
  [qemu](https://github.com/tikoci/quickchr/labels/area%3Aqemu) ·
  [rest](https://github.com/tikoci/quickchr/labels/area%3Arest) ·
  [wizard](https://github.com/tikoci/quickchr/labels/area%3Awizard) ·
  [provisioning](https://github.com/tikoci/quickchr/labels/area%3Aprovisioning) ·
  [library-api](https://github.com/tikoci/quickchr/labels/area%3Alibrary-api) ·
  [examples](https://github.com/tikoci/quickchr/labels/area%3Aexamples) ·
  [ci](https://github.com/tikoci/quickchr/labels/area%3Aci) ·
  [docs](https://github.com/tikoci/quickchr/labels/area%3Adocs)
- **By priority** —
  [P1](https://github.com/tikoci/quickchr/labels/P1) ·
  [P2](https://github.com/tikoci/quickchr/labels/P2) ·
  [P3](https://github.com/tikoci/quickchr/labels/P3) ·
  [P4](https://github.com/tikoci/quickchr/labels/P4)
- **By type** —
  [research](https://github.com/tikoci/quickchr/labels/research) (produces a `REPORT.md`) ·
  [needs-decision](https://github.com/tikoci/quickchr/labels/needs-decision) (maintainer call first) ·
  [waiting](https://github.com/tikoci/quickchr/labels/waiting) (parked on something outside; latest comment says what)

## Anchors worth naming

A few issues are referenced from code, docs, or instructions as **grounding anchors** —
an agent hitting the symptom should fetch the issue before concluding anything:

- **[#39](https://github.com/tikoci/quickchr/issues/39) — centrs passthrough for `exec`**
  (closed, decided). `quickchr exec` stays a raw channel. Validated RouterOS operations,
  including `exec()` soft-error detection (HTTP 200 with the error in `ret`), protocol
  adapters and MAC-Telnet, belong to centrs, reached via `centrs --quickchr <name>`. Read
  it before adding validation or error synthesis to `exec`.
- **Windows** — before claiming "X doesn't work on Windows", read the grounding:
  `ci.instructions.md` ("Windows Unit Tests" and the windows-x86 integration notes: TCG
  suite green, `scp` without `sshpass`, savevm/loadvm after #224) and
  `test/lab/windows-pipe-chardev/REPORT.md` (IPC: pipe vs AF_UNIX vs TCP, QGA reconnects).
  Open Windows work is under the
  [platform:windows](https://github.com/tikoci/quickchr/labels/platform%3Awindows) label.
  [#40](https://github.com/tikoci/quickchr/issues/40), the old umbrella (closed), says
  where each of its items went.
- **[#110](https://github.com/tikoci/quickchr/issues/110) — CI reliability program** (closed).
  Code and CI docs cite "#110 rule N". The rules themselves are in `ci.instructions.md`,
  "Operating rules for CI failure work". The issue keeps the evidence trail (B1–B14).
- **Decisions owed** — the [needs-decision](https://github.com/tikoci/quickchr/labels/needs-decision)
  label is the live list (direction is the maintainer's; rationale lands in [DESIGN.md](./DESIGN.md)).
  The port-contract decisions were made on 2026-12-04: new ranges ([#56](https://github.com/tikoci/quickchr/issues/56))
  and +6..+8 reserved on every OS ([#57](https://github.com/tikoci/quickchr/issues/57)), both implemented by
  [#407](https://github.com/tikoci/quickchr/issues/407). The `machine.json` split
  ([#58](https://github.com/tikoci/quickchr/issues/58)) was declined.

## Deferred

Not rejected — revisit when prerequisites land or the need sharpens (rejected items are in
DESIGN.md "Out of Scope"): MCP server · TUI mode · `.rsc`/`.backup` config import ·
auto-update check · saved credential profiles · wizard snapshot/machine search (lists > 16).
