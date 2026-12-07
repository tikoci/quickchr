---
applyTo: "src/lib/*.ts,test/**"
---

# Bun HTTP — Known Bugs and Workarounds

## Rule: CHR REST → rest.ts, External URLs → fetchResilient()

All HTTP requests to a CHR RouterOS instance MUST go through `src/lib/rest.ts`.
External URLs (MikroTik download servers, upgrade checks) go through
`fetchResilient()` (`src/lib/net.ts`), not bare `fetch()`. `fetchResilient` is a
normal `fetch` with one failback: on a connection-class error it retries by
resolving the A record via public DNS and connecting over the IPv4 literal (Host
+ TLS SNI preserved) — resilience to a misconfigured/transient resolver. See
DESIGN.md decision #9.

**No exceptions in `src/` or integration tests.** Do not use bare `fetch()` for
external download/upgrade URLs, and do not use `fetch()` or inline `node:http`
for CHR REST calls. The rule exists so that code which talks to RouterOS gets
its timeouts and connection handling from one place.

**Two lab allowances** under `test/lab/`:

- A probe whose subject is not RouterOS REST (a QEMU transport, say) may use bare
  `fetch()` for an incidental check against the CHR. A REPORT conclusion about
  that subject must not rest on that HTTP response alone: corroborate it another
  way (the serial console, the monitor, a `rest.ts` call).
- A probe whose subject *is* the HTTP client (comparing `fetch()` with `node:http`,
  as `test/lab/bun-pool/` does) uses both deliberately.

Import pattern:
```typescript
import { restGet, restPost, restPatch } from "./rest.ts";
```

## Why: Bun HTTP Bugs (re-tested 2026-12-06, #402)

The rule above is about one client per destination, not about avoiding `node:*`.
`node:http` is a normal choice under Bun; quickchr has no Bun-API-first rule.

### Bug 1 — Connection Pool (stale responses) — not reproduced

The original claim: Bun's `fetch()` pools TCP connections by `host:port` and ignores
`Connection: close`, so after a CHR stops and a new one starts on the same port the pool
returns the dead instance's responses (suite-only failures; a POST answering in <2 ms with
what looks like a cached GET).

**Re-tested 2026-12-06 (#402): not reproduced** on Bun 1.3.11, 1.4.4 (pinned), 1.4.5 and
1.4.6-canary.1 (Linux x64, local stub servers, 5 runs each). The cases were a restart on the
same port (keep-alive and `Connection: close` servers, SIGKILL/SIGTERM, 0 ms and 2 s gap) and
an aborted request followed by reuse of the pool. Every response came from the right server for
the right request, and `fetch()` opened one connection per request against a server that
answers `Connection: close`. That is the *server's* response header. A `Connection: close`
*request* header from `fetch()` may still go out on an idle pooled socket (which then closes);
to force a fresh socket, pass `keepalive: false`, which opened a new one per request on every
version from 1.3.11 to 1.4.6-canary.1 (10 fetches: 10 connections; with only the request header, 9). `test/lab/bun-pool/` (real CHR, Bun 1.3.11) did not reproduce it
either. No Bun version is known to have it.

`rest.ts` still uses `node:http` with `agent: false` and `Connection: close`: one connection per
request and no state shared across machines on a recycled port. That removes a confound; it is
not a fix for a proven bug.

### Bug 2 — req.destroy() Silence (hangs) — fixed in Bun 1.4.0

On Bun 1.3.11–1.3.14 (the oldest re-tested; earlier versions were not), `ClientRequest.destroy()`
(with or without an error) emitted `close` but never `error` when no response had arrived yet
(connecting, or waiting on a silent server). A Promise settled only by `error` hung forever, and so
did `req.setTimeout(ms, () => req.destroy())`.
Node emits `error` (`ECONNRESET`, or the error passed in) and then `close`.

**Fixed in Bun 1.4.0.** Bisected 2026-12-06 (#402) over releases 1.3.11–1.4.5 plus
1.4.6-canary.1: from 1.4.0 the event sequence matches Node before connect, during connect, on a
silent server and mid-body.

**Still present on 1.4.4 and 1.4.5:** the `timeout` option of `http.request` never fires while
the TCP connect is in progress ([oven-sh/bun#41133](https://github.com/oven-sh/bun/issues/41133),
regression in 1.4.0, fixed by oven-sh/bun#47836 in canary, not in a release as of 1.4.5). Even in
Node, `req.setTimeout()` does not cover the connect phase.

**Pattern (kept):** `rest.ts` arms its own `setTimeout` when the request starts. On expiry it
sets `done`, calls `req.destroy()` and rejects directly. That covers the connect phase on every
Bun version and does not rely on `destroy()` emitting. Do not replace it with
`timeout:` / `req.setTimeout()`:
```typescript
let done = false;
const timer = setTimeout(() => {
  if (!done) { done = true; req.destroy(); reject(new Error("timeout")); }
}, timeoutMs);
// ... in callbacks:
if (!done) { done = true; clearTimeout(timer); resolve/reject(...); }
```

This is the pattern used in `rest.ts`. Do not implement it inline — use `rest.ts`.

### Bug 3 — Bun.secrets.get() Keychain Dialog

`Bun.secrets.get(key)` can trigger the macOS Keychain authorization dialog (or a Linux
keyring unlock prompt). In non-interactive contexts (CI, background processes, agents),
this blocks indefinitely, and nothing can bound or cancel the native wait.

**Resolution (#410)**: quickchr does not use `Bun.secrets` at all. Credentials come from
flags, `MIKROTIK_WEB_ACCOUNT` / `MIKROTIK_WEB_PASSWORD` (or `_FILE` forms), and 0600 config
files under `~/.config/quickchr/`. Do not reintroduce it:
`test/unit/license-no-keychain.test.ts` fails on any reference under `src/`. See DESIGN.md
"MikroTik.com credentials: no OS keychain".

## Unit Test Mocking

Code that uses `rest.ts` (node:http internally) cannot be tested with `globalThis.fetch` mocking.

- **For CHR REST code**: Use `node:http`'s `createServer` to spin up a real mock server on port 0.
  See `test/unit/license.test.ts` `startMockServer` for the pattern.
- **For external URL code** (versions.ts, images.ts, packages.ts): `globalThis.fetch` mocking
  is correct because `fetchResilient()` calls `fetch()` for its primary path. To exercise the
  failback, also spy `dns.Resolver.prototype.resolve4` and make the first `fetch` throw a
  connection-class error (see `test/unit/net.test.ts`).

## External-URL fetches go through fetchResilient() (Correct)

These files reach external URLs via `fetchResilient()` (`src/lib/net.ts`) — intentional:
- `versions.ts` — MikroTik upgrade server
- `packages.ts` — package ZIP downloads
- `images.ts` — CHR image downloads

## Bun fetch proxy behavior (grounded, Bun 1.4.4)

Sandboxed cloud sessions proxy all egress, and a host off the proxy's allowlist
fails every download (#210). The mapping in `net.ts` / `download.ts` /
`versions.ts` rests on these facts, each confirmed by local stub-proxy probes on
Bun 1.4.4 except the `NO_PROXY` entry table, which is per the docs (see the
[Bun fetch docs](https://bun.sh/docs/runtime/networking/fetch)). The CONNECT
refusal shapes and the version boundary were also observed against a live
refusing egress proxy, a Claude Code cloud session on the default "Trusted"
network policy (#232):

- Selection: `HTTP_PROXY` only for `http:` URLs, `HTTPS_PROXY` only for
  `https:` URLs (either case); `ALL_PROXY` (either case) for both when the
  scheme-specific variable is unset. Empty string counts as unset. `NO_PROXY`
  (lowercase `no_proxy` first, then uppercase) bypasses per entry: `*`, bare /
  dot-prefixed / star-prefixed domains (host plus subdomains), IP literals,
  CIDR blocks, `host:port`. `isProxyConfiguredFor()` (`src/lib/net.ts`) mirrors
  this per URL.
- Usable values: `http(s)://` URLs and scheme-less `host[:port]` (Bun defaults
  those to http). A value naming another kind of proxy (`socks5://…`) is never
  used as one: on the scheme-specific variables `fetch` throws
  `UnsupportedProxyProtocol`; on `ALL_PROXY` it is ignored and the request goes
  direct.
- CONNECT refusals throw, never resolve (Bun 1.4.3 and newer): when the proxy
  answers `CONNECT` with anything but a 2xx status, `fetch` rejects with
  `code: "ERR_PROXY_TUNNEL"` carrying the proxy's `status`/`statusText`/`headers`
  — so on these Bun versions a 403 `Response` necessarily came from the origin
  through an established tunnel. Message shape:
  `Proxy refused to open a tunnel: 403 Forbidden`. The error is a plain `Error`
  with no `cause` and no `stack`; `code` (and `name`) live on its prototype, so
  read `err.code` directly — spreads, `Object.keys` and `JSON.stringify` drop it.
- Live statuses: an allowlist refusal is `403` (proxy body
  `request blocked: no rule or allowlist entry allows host "<host>"`, which Bun
  does not expose on the thrown error). An allowed wildcard whose host does not
  resolve is `502 Bad Gateway` (body `upstream dial failed`). A bad port on an
  allowed host opens the tunnel, then fails as a connection reset
  (`ECONNRESET`), not as a CONNECT status. A `407` needs a proxy that requires
  credentials; it was not reproduced live.
- Bun 1.4.2 and older (1.3.x included) resolve the proxy's CONNECT answer as a
  `Response` instead of throwing: HTTP 403 with the proxy's body for a refusal,
  HTTP 502 for a dial failure. `BUN_PROXY_TUNNEL_THROWS_SINCE` (`net.ts`) holds
  the boundary, and the 403 hedge names it.
- quickchr mapping: `isProxyRefusal()` reads the CONNECT `status` through the
  cause chain — 403 and status-less shapes get the allowlist hint, 407 gets the
  credentials hint, and a proxy 5xx is not a refusal. `downloadToFile` retries
  it like any transient failure; `resolveVersion` surfaces it on the first
  attempt, as it does any non-connection error. An HTTP 403 verdict blames the
  proxy only when `isProxyConfiguredFor(url)` is true, and hedges for Bun
  older than 1.4.3, where proxy 403s arrive as responses.
