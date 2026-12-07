# Contributing to quickchr

> User-facing reference: **[MANUAL.md](./MANUAL.md)**.
> Architecture: **[DESIGN.md](./DESIGN.md)**.
> Agent-facing rules: **`.github/instructions/*.md`**.

## Tracking work

Work is tracked in **[GitHub Issues](https://github.com/tikoci/quickchr/issues)**, not in a
flat log. Each kind of content has exactly one home:

| Content | Home |
|---------|------|
| Open, actionable work | [GitHub Issues](https://github.com/tikoci/quickchr/issues) |
| Design decisions & rationale | [DESIGN.md](./DESIGN.md) |
| Grounded RouterOS/QEMU behaviour facts | the narrowest `.github/instructions/*.md` (by `applyTo`), else `docs/`, else `test/lab/<topic>/REPORT.md` |
| Shipped, user-facing changes | [CHANGELOG.md](./CHANGELOG.md) |
| Narrative history | git history |

The rule is **one home per thing** — do not mirror an open issue inside a doc, or a doc's fact
inside an issue. [BACKLOG.md](./BACKLOG.md) is a thin **map** of this scheme — browse-by-label
links to the live issues plus a few named grounding anchors — not a per-issue mirror and not a
work log.

New non-trivial work becomes an issue (templates: **Task**, **Research**, **Needs-decision**).
Every issue states a **Done-when** so the finish line is explicit. Label each with:

- an **area** — `area:qemu`, `area:networking`, `area:cli`, `area:wizard`, `area:provisioning`,
  `area:rest`, `area:library-api`, `area:examples`, `area:ci`, `area:docs`;
- a **priority** — `P1` (take next) … `P4` (polish);
- a **type** — `bug` / `enhancement` / `documentation`, plus `research` (produces a
  repro/`REPORT.md`, not shipped code) or `needs-decision` (changes a persisted-state / port /
  public-API contract — the maintainer decides direction before work starts);
- optionally `waiting` — parked until something outside quickchr changes (evidence or a
  recurrence, an environment we don't have, upstream or house work). The latest comment says
  what it waits on; remove the label when that arrives.

**House defaults.** The tikoci-wide tracking rules are in
[tikoci-docs](https://tikoci.dev/house/skills/tikoci-docs/SKILL.md), "Tracking work". An issue is
work with an end point. An idea with none goes into a doc. Nothing undone stays in chat. Friction
is a finding. quickchr follows them, with one shape choice from that list: BACKLOG.md is a map
into the tracker, so small items are low-priority (`P4`) issues, not a list in the file.

**No long-lived umbrellas** (quickchr's own rule). A checklist issue may group related items
briefly. Each item becomes its own issue once it's picked up or grows past a line, and a research
issue closes when its report lands. Close the umbrella once every item has a home: an issue, a lab
report's open list, or a DESIGN.md "Out of Scope" line. Its closing comment records where each
item went. An item with no finish line goes into a doc or is dropped, not carried.

Open a Pull Request against a filed issue for review. See "Pull Requests & Merging" below, and
[tikoci-pr-flow](https://tikoci.dev/house/skills/tikoci-pr-flow/SKILL.md) for the house flow.

## Pull Requests & Merging

- **Squash-only** — the repo offers no other merge method. The **PR title becomes the
  `main` commit subject**, so write it as a conventional commit (`feat: …`, `fix: …`,
  `ci: …`); the PR body becomes the commit body. Branches auto-delete on merge.
- **Open PRs as drafts; label docs and nits `skip-review`** (house rule, `tikoci-pr-flow`).
  CodeRabbit reviews once, when a PR is marked ready, and skips a PR labeled `skip-review`.
  An agent sets the label when creating the PR (`gh pr create --draft --label skip-review`)
  or at least before marking it ready, because ready triggers the review and the org's
  CodeRabbit allowance is shared. Use it for docs, typo/nit fixes and version bumps, not for
  code or behavior changes.
- **Reviews are part of the gate, not decoration.** PRs are wired to automated review
  (Copilot, CodeRabbit). Before merging: (1) **wait for the automated reviews to actually
  post** — a PR with zero review activity has not been reviewed, do not merge it on CI
  green alone (a `skip-review` PR has no CodeRabbit review to wait for); (2) **answer every finding** — either fix it or reply with a *grounded*
  dismissal (evidence, not opinion); (3) **resolve every conversation thread** — this is a
  **separate action from replying**: fixing the code or posting a reply does *not* resolve
  the thread, you must explicitly mark it resolved ("Resolve conversation" in the UI, or the
  `resolveReviewThread` GraphQL mutation — see `.github/instructions/general.instructions.md`
  End-of-Session Review step 4 for the exact `gh api graphql` commands). Branch protection
  enforces this (`required_conversation_resolution`), so **an unresolved thread silently
  blocks the merge button even with all-green CI and every finding answered** — confirm
  `gh pr view <n> --json mergeStateStatus` reads `CLEAN`. A dismissed finding with a good
  paper trail is fine; a finding merged past in silence is not.
- **PR checks are fast (~3-5 min)** — lint, unit tests (Linux + Windows), and the
  required `Integration freshness` check: the latest completed integration run on `main`
  (`main.yml`, full suite on linux/x86_64 + linux/aarch64) and the latest `ci.yml` run on
  `main` must both be green. A red `main` blocks all PRs until fixed — that is the design,
  not an accident.
- **Need integration signal for your branch before merging?** Dispatch the reusable unit:
  `gh workflow run integration.yml --ref <branch> -f platforms=linux-x86 -f test-filter=<file>`
  (see `.github/instructions/ci.instructions.md` for platforms/targets/filters).
- **Keep `CHANGELOG.md` `[Unreleased]` current** for user-facing changes. Before a
  release, promote it to `## [X.Y.Z]` and bump `package.json`; `release.yml` publishes
  that committed version and uses the matching changelog section as release notes.

## Releasing

One-click, maintainer-triggered (see "Release Process" in
`.github/instructions/ci.instructions.md`):

```bash
gh workflow run release.yml -f dry-run=true  # preview package.json version
gh workflow run release.yml                  # publish package.json version to npm `next`
gh workflow run release.yml -f npm-tag=latest  # ...or to `latest` (also moves `next`)
```

Releases normally go to `next` first and are promoted to `latest` after QA; `next` is
never older than `latest`. While 0.x, a breaking API/CLI change bumps the minor version.

## Development Setup

### Prerequisites

- [Bun](https://bun.sh) >= 1.4.3
- [QEMU](https://www.qemu.org) (for integration tests)
- [Biome](https://biomejs.dev) (installed as a dev dependency)

```bash
git clone https://github.com/tikoci/quickchr
cd quickchr
bun install
```

### Running the CLI from Source

```bash
bun run dev -- <command>      # e.g. bun run dev -- doctor
bun run dev -- start --dry-run --channel stable
```

### Tests

```bash
# Fast unit tests — no QEMU needed
bun test test/unit/

# All tests with coverage
bun test test/unit/ --coverage

# Integration tests — requires QEMU installed
QUICKCHR_INTEGRATION=1 bun test test/integration/
```

**Run integration tests before every commit or PR.** Unit tests cannot catch boot-sequence issues, REST timing races, or port mapping problems. See `.github/instructions/testing.instructions.md` for the full policy.

### Linting and Type Checking

```bash
bun run check           # Biome + tsc --noEmit + markdownlint + the other lint:* checks
bun run lint:biome      # Biome only
bun run lint:typecheck  # tsc --noEmit only
bun run lint:consumer   # pack, then type-check an import of it under the house tsconfig (#285)
```

### Project Structure

```text
src/lib/    Pure library — no CLI deps, no process.exit()
src/cli/    CLI layer — thin wrapper over src/lib/
src/index.ts  Public barrel export for npm consumers
test/unit/  Fast, pure tests — no network, no QEMU
test/integration/  Needs QEMU, guarded by QUICKCHR_INTEGRATION=1
examples/   Self-contained runnable usage examples (scripts; grounding/ is a bun:test)
```

### Key Rules

- **Bun is the runtime** — Bun APIs (`Bun.spawn()`, `Bun.write()`, `Bun.sleep()`) where they fit; `node:*` modules are equally fine.
- **CHR REST calls** must go through `src/lib/rest.ts` (node:http + agent:false). Do not use `fetch()` for CHR REST.
- **External URLs** (download servers, version checks) use `fetch()` directly.
- **Errors** — throw `QuickCHRError(code, message)` from library code. CLI layer catches and formats.
- Tabs for indentation. Biome 2.x lint only (no auto-formatter).
- See `.github/instructions/` for domain-specific rules (QEMU, RouterOS REST, provisioning, Bun HTTP bugs).

### Architecture Notes

See [DESIGN.md](DESIGN.md) for the full architectural description, design decisions, and implementation notes.
