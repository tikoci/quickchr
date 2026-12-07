# quickchr — Copilot Instructions

## Project

quickchr is a TypeScript/Bun CLI + library to manage MikroTik CHR virtual machines via QEMU.
Published as `@tikoci/quickchr` on npm.

## Paired skills

quickchr is the reference implementation for three public `tikoci/routeros-skills` skills:

- **`routeros-qemu-chr`** — generic QEMU/CHR behavior: virtio rules, boot tracks,
  acceleration detection, UEFI pflash, boot-wait pitfalls.
- **`routeros-tikoci-quickchr`** (formerly `routeros-quickchr`) — using quickchr
  itself to boot disposable CHR VMs and ground RouterOS config/scripts/API behavior.
  Keep `SKILL.md` and `references/quickchr-api.md` aligned with this repo.
- **`routeros-tikoci-quickchr-cli`** — the shell-first half: driving quickchr from
  the terminal (lifecycle, endpoints and credentials, L2 links, first-boot-only
  provisioning). Keep it aligned with the CLI help and MANUAL.md §3.

When changing QEMU/CHR behavior, update the relevant shared skill in
`tikoci/routeros-skills`; quickchr remains the source of truth for runtime behavior.

## Runtime

- **Bun** is the runtime, not Node.js: `bun test`, `bun:test`. Bun APIs (`Bun.spawn()`, `Bun.write()`, `Bun.sleep()`) where they fit; `node:*` modules are equally fine.
- No CommonJS. All code is ESM with `.ts` extensions in imports.
- The package ships `.ts` source, so consumers type-check it under their own flags. `tsconfig.json` is the tikoci house template (`exactOptionalPropertyTypes` included): write `x?: T | undefined` when `undefined` is passed. `bun run lint:consumer` checks the packed package as a strict consumer (DESIGN.md #13, #285).
- Test framework: `bun:test` (`describe`, `test`, `expect`).

## Architecture

- `src/lib/` — Pure library modules. No CLI dependencies, no `process.exit()`.
- `src/cli/` — CLI layer. Thin wrapper over library.
- `src/index.ts` — Barrel export for consumers.
- `test/unit/` — Fast tests, no QEMU needed.
- `test/integration/` — Needs QEMU, guarded by `QUICKCHR_INTEGRATION=1`.

## Key Types

- `QuickCHR` — Main class. `QuickCHR.start(opts)` returns `ChrInstance`.
- `ChrInstance` — Runtime handle: `stop()`, `remove()`, `rest()`, `monitor()`, `serial()`, `qga()`.
- `StartOptions` — All options for starting a CHR.
- `MachineState` — Persisted state in machine.json.

## QEMU Rules

- ARM64 (`virt` machine): NEVER use `if=virtio` for drives. Always explicit `-device virtio-blk-pci,drive=drive0`.
- HVF acceleration: use `-cpu host` (not cortex-a710).
- arm64 guests on macOS auto-select TCG (`-cpu cortex-a710`) — HVF cannot run the CHR image's 32-bit ARM userspace on Apple Silicon (DESIGN.md #10, quickchr#97). `--accel`/`QUICKCHR_ACCEL` overrides this for testing.
- pflash units (UEFI code + vars) must be identical size.
- QGA is x86 only (arm64 CHR doesn't start the guest agent).

## Code Style

- Linter: Biome 2.x (no formatter, lint only). Run: `bun run lint:biome`.
- Tabs for indentation.
- No unnecessary comments on obvious code.
- Errors: throw `QuickCHRError(code, message, installHint?)`.

## Commands

```bash
bun install                  # Install deps
bun test test/unit/          # Run unit tests
bun run check                # Run all linters
bun run dev -- doctor        # Run CLI in dev mode
```
