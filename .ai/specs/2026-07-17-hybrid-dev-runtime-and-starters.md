# Hybrid Dev Runtime + `starters/` Consolidation

> **Superseded (2026-07-19)** for the script surface: the `starters/hybrid/` and
> `starters/docker/windows/` entry scripts described below were replaced by the
> `@open-mercato/starter` package (`packages/starter/`, `yarn om`,
> `npx @open-mercato/starter`). The hybrid runtime topology and compose layout
> remain accurate. See `.ai/specs/2026-07-19-unified-starter-package.md`.

- **Date**: 2026-07-17
- **Status**: Implemented
- **Scope**: OSS — dev environment, no runtime product behavior changes
- **Related**: `.ai/specs/2026-07-07-windows-one-command-agentic-dev-environment.md` (the fully containerized Windows launcher this spec repositions as the enterprise path), `.ai/specs/implemented/SPEC-054-2026-03-04-docker-windows-parity.md`

## Problem

The default dev experience ran **everything** in containers (`docker-compose.fullapp.dev.yml`): app, MCP server, OpenCode, and backing services. That is right for locked-down enterprise machines but wrong for day-to-day development — slow iteration, no native debugging, and a heavyweight stack for a small change. Meanwhile the startup surface had sprawled across six roots (`scripts/windows/`, six root compose files, `scripts/`, `docker/`, `.devcontainer/`, and the create-app template), with a stray `scripts/setup-windows-dev.ps1` separated from its siblings and no install story at all for Linux/macOS.

## Solution

### 1. Hybrid mode is the new default dev experience

App + MCP server run natively on the developer's machine; OpenCode + postgres/redis/meilisearch run in containers (`starters/docker/compose.infra.yml`, evolved from the old root `docker-compose.yml`):

```
host:  yarn dev ──▶ app :3000 + queue workers + scheduler + MCP server :3001
                                      ▲ x-api-key from .mercato/mcp-shared/mcp-api-key
containers:
       opencode :4096 ── http://host.docker.internal:3001/mcp ──▶ host MCP
       postgres :5432, redis :6379, meilisearch :7700  (published ports)
```

- **MCP as a dev.mjs child** (`scripts/dev-mcp.mjs` + wiring in `scripts/dev.mjs`): `yarn dev` provisions the MCP API key via the existing `mercato ai_assistant mcp:ensure-api-key --file` CLI (retrying with backoff until the DB is initialized — never fatal), spawns `mcp:serve-http --port ${MCP_PORT:-3001}`, health-polls it, restarts it with exponential backoff on crash (gives up after 5 fast crashes without killing dev), and injects `MCP_SERVER_API_KEY_FILE`/`MCP_URL` into the app child env. Control: default on; `--no-mcp` / `OM_DEV_WITH_MCP=0` disable; `--with-mcp` forces; `yarn dev:app` never starts it.
- **Interrupted-session recovery**: Ctrl+C signals the managed POSIX process tree, retains descendant identities after wrappers exit, and escalates remaining matching processes after the grace period. A new interactive startup (`yarn dev`, `yarn dev:greenfield`, monorepo starter `yarn setup` and standalone `yarn setup`) that hits the workspace lock lists the recorded processes and asks once whether to clean up and continue. Records are classified by verified identity: a process still running inside the workspace (start time not after its registration, cwd inside the workspace) is stopped with its tree (TERM, then KILL after the grace period) — whether it is an active runner, an orphan or a setup owner, and whether or not the endpoint is still serving; a record whose PID exited or now belongs to an unrelated process (later start time or cwd outside the workspace) is left untouched and its lock is discarded. Declining, noninteractive execution, changed ownership, a process whose workspace cannot be verified, or the launch's own parent keep the workspace protected. Consent occurs outside the acquisition mutex; cleanup revalidates ownership, retains descendants as session members until they exit, retries ordinary acquisition, and only then discards a remaining stale lock under the mutex, before any bootstrap side effects. Re-running converges on a freshly owned session. Monorepo, app-runtime and standalone entry points use the same recovery helper.
- **MCP port recovery**: `MCP_PORT` is the preferred managed port, not a promise that an unrelated listener will be reused. The launcher probes with the same unspecified-host bind shape as `mcp:serve-http` plus IPv4 wildcard and both loopback addresses when supported, selects an ephemeral fallback when the preference is occupied, propagates that one endpoint to the MCP child and app, and recreates a running OpenCode compose service with the selected `OPENCODE_MCP_URL`. Recreation attempts are deduplicated for consecutive uses of the same effective endpoint; later endpoint transitions, including returning to a previous port, can refresh OpenCode again. Readiness requires both the current child to emit its listening signal and its health endpoint to answer; a stale listener cannot satisfy it. A probe-to-bind `EADDRINUSE` race reselects and retries at most five times. Explicit external `MCP_URL` and `OPENCODE_MCP_URL` values remain authoritative.
- **Workspace session ownership**: every mutable dev entry point acquires an atomic lock under the canonical workspace's `.mercato/` directory before cache purge, package builds, generation, environment setup, migrations, reinstall, or ephemeral database provisioning. A short-lived, process-owned acquisition gate serializes acquisition, re-entry, stale recovery, and release so a stale snapshot cannot remove a newer owner. Dead acquisition-gate generations are retained as small recovery tombstones to prevent delayed reclaimers from replacing a successor. Root, direct app-runtime, and ephemeral parent/child processes share one opaque session token and record live member PIDs, so managed children are one session and a surviving child continues to protect the workspace after its parent exits. Dead ownership is recovered automatically; symlinked paths resolve to the same lock. A conflict exits nonzero with the owner PID, mode, URL when available, and isolated-checkout/database guidance. The guard intentionally prevents unsafe same-workspace concurrency; complete concurrent-session isolation remains a separate design problem because Next output, generated files, package artifacts, containers, workers, scheduler state, and destructive database operations are not all partitioned.
- **Key handoff**: host path `.mercato/mcp-shared/mcp-api-key` (gitignored) is bind-mounted read-only into the opencode container at `/run/mcp-shared` (`${OM_MCP_SHARED_DIR:-./.mercato/mcp-shared}`). The opencode entrypoint's existing wait-for-`/health`-then-read-file loop needed no changes. `MCP_SERVER_API_KEY` (env) remains a manual override that wins.
- **Host networking**: `host.docker.internal` resolves natively on Docker Desktop (Win/mac); native Linux uses the `extra_hosts: host-gateway` mapping already on the opencode service. `OPENCODE_MCP_URL` stays the escape hatch. `runMcpHttpServer` already listens on all interfaces. Known caveats (documented in `starters/hybrid/README.md`): host firewalls (ufw rule for `172.16.0.0/12`; Windows Defender first-listen prompt) and root-owned bind-mount dirs on Linux (mitigated by pre-creating the directory in dev.mjs and `yarn infra:up`, plus an EACCES hint).
- **Monorepo auto-migrate**: `yarn dev` (standard + classic monorepo flows) now runs `yarn db:migrate` best-effort at startup, gated by the existing `OM_DEV_AUTO_MIGRATE` (default on); failure warns and continues so `yarn dev` still works with the database down.
- **compose.infra.yml deltas** vs the old root `docker-compose.yml`: full 12-provider env passthrough (parity with the fullapp stack and the provider configurator), the key-file mechanism above, and verdaccio moved behind `profiles: [registry]`.

### 2. `starters/` directory (grouped by mode, not platform)

```
starters/
├── README.md            # decision guide
├── lib/                 # shared zero-dep Node logic (install/start/stop/infra pipelines,
│                        #   env-setup port of Initialize-EnvFiles, 12-provider prompt, compose helpers)
├── hybrid/              # DEFAULT: install.sh|ps1|bat, start/stop wrappers, windows-toolchain.ps1
│                        #   (moved from scripts/setup-windows-dev.ps1)
└── docker/              # ENTERPRISE: compose.{infra,fullapp.dev,fullapp,fullapp.traefik,
                         #   fullapp.traefik.dev,preview}.yml + windows/ (the hardened launcher,
                         #   moved from scripts/windows/)
```

Stays put: root `Dockerfile`, `docker/` (Dockerfiles/entrypoints), `.devcontainer/`, `scripts/dev*.mjs`, `scripts/docker-exec.mjs`, and the entire create-app template (generated apps keep compose files at their own root).

**Invocation contract**: every compose command passes `--project-directory <repo root>`. Compose resolves `.env` interpolation, relative build contexts/bind mounts, and the project name from the project directory (default: the first `-f` file's directory), so without the flag a moved compose file would silently read the wrong `.env` and change project identity. Compose file *contents* needed no path rewrites because of this. All wrappers (`yarn docker:*`, `yarn infra:*`, `scripts/docker-exec.mjs`, `start-dev.ps1`, starters scripts) pass it programmatically; docs teach the one canonical command.

### 3. OpenCode-style installers

`starters/hybrid/install.sh` (curl-able) and `install.ps1`/`install.bat` (irm-able / double-click) bootstrap git + Node 24 (macOS brew or checksummed nodejs.org tarball into `~/.local/share/open-mercato/node`; Windows winget via `windows-toolchain.ps1`) + corepack yarn (pinned from `packageManager`), detect Docker (never install it on Linux/macOS — print instructions, exit 2; offer winget Docker Desktop on Windows), then hand off to the shared `starters/lib/install.mjs`: `yarn install` → `build:packages` → `generate` → `.env` secrets (fill-missing-only port of the launcher's `Initialize-EnvFiles`, guarded by existing-volume detection) → 12-provider LLM prompt (port of `$script:LlmProviders`; kept in sync by hand with the Node-less PowerShell copy) → `yarn infra:up` (compose `--wait` on healthchecks) → `db:migrate` + `initialize` → optional handoff to `start.mjs`. Re-running is always safe. Locked-down corporate Windows machines are routed to the enterprise launcher.

## Migration & Backward Compatibility

Contract surfaces per `BACKWARD_COMPATIBILITY.md`: no CLI module commands, exported types, env var names, event IDs, or generated-file contracts changed. All new env vars are additive (`OM_DEV_WITH_MCP`, `OM_MCP_SHARED_DIR`). Compose service/volume/network/container names are preserved, so existing data volumes reattach. `yarn docker:*` script names are stable (internals updated). `DOCKER_COMPOSE_FILE` keeps its name; values should now point at `starters/docker/...` (old values fail loudly with a hint, and repo-root-relative values are also resolved). Legacy root `docker-compose.*dev*.local.yml` personal overrides remain auto-discovered alongside the new `starters/docker/compose.*dev*.local.yml` convention.

Breaking (documented in `UPGRADE_NOTES.md`, intentionally no old-path shims):

1. **Compose file paths/names changed** — any script/muscle-memory `docker compose -f docker-compose.fullapp.dev.yml ...` or bare `docker compose up` at the repo root fails; use `yarn infra:up` / `yarn docker:dev:up` or the canonical `--project-directory` command.
2. **Windows launcher paths changed** — `scripts\windows\start-windows.bat` → `starters\docker\windows\start-windows.bat`; stale `.bat` copies in old clones self-download from a raw URL that 404s after the old path leaves `main` (the download failure is loud and prints the URL).
3. **`scripts/setup-windows-dev.ps1`** → `starters/hybrid/windows-toolchain.ps1`.
4. **verdaccio** needs `--profile registry` now.
5. **Behavior**: monorepo `yarn dev` auto-migrates by default (opt out `OM_DEV_AUTO_MIGRATE=0`) and starts the MCP server (opt out `--no-mcp` / `OM_DEV_WITH_MCP=0`).
6. **Behavior**: a second mutable dev launch in the same canonical workspace now fails before startup mutation instead of sharing runtime files or a database. Use another checkout and database for another session. `MCP_PORT` may fall back to a free port; clients with explicit external `MCP_URL` / `OPENCODE_MCP_URL` remain unchanged.
   With the default lazy start (`OM_DEV_MCP_LAZY=0` restores the eager start), the launcher itself owns `MCP_PORT` and starts `mcp:serve-http` on an internal loopback port at the first request. The `/health` contract keeps every existing field: until the server runs the launcher answers `{ status, tools: 0, timestamp }` plus the additive `lazy: true` (`503 "starting"` before key provisioning, `200 "ok"` after), and the real server's response (with the real `tools` count) is proxied once it runs. A request wakes the server when its `x-api-key` matches the provisioned key or `MCP_SERVER_API_KEY` (constant-time). Other well-formed Open Mercato keys (`omk_<8 hex>.<48 hex>`) require a trusted socket peer: loopback (`127.0.0.1`, `::1`) or an exact IPv4/IPv6 source address explicitly listed in the launcher's comma-separated `OM_DEV_MCP_TRUSTED_PEERS`. Forwarded headers, private ranges, hostnames, CIDRs, and wildcards grant no trust. This authorizes startup work only; authentication stays with the real server. Missing/malformed keys and unknown keys from untrusted peers get `401` without waking or queuing; at most 16 authorized requests wait for the cold start (60 s), the rest get `429`. The shipped OpenCode sidecar keeps using the provisioned key unchanged. Other trusted container clients with user-created keys must configure their source address, use the provisioned key, connect via loopback, or opt into eager mode.
7. **Containers created from the old layout**: run `docker compose down` from the old checkout (or `docker rm` the `mercato-*` containers) before `up` from the new paths — the named volumes persist, no data loss.
8. **External**: the Dokploy QA deployment config references `docker-compose.preview.yaml` and must be updated to `starters/docker/compose.preview.yml` alongside the merge (the one reference the repo cannot fix itself).

Follow-ups (out of scope here): mirror `starters/` into `packages/create-app/template/` (tracked via the Template Sync Checklist), optional `--host` hardening flag for `mcp:serve-http`, keycloak `profiles: [sso]` in compose.infra.yml, an env-sync helper for the `OM_AI_*` duplication between root `.env` (container) and `apps/mercato/.env` (host AI runtime).

### Fullapp development security (#9116)

The canonical fullapp dev compose, its root compatibility copy and the standalone template publish ports on `${INFRA_BIND_HOST:-127.0.0.1}`. They require an operator-generated `OPENCODE_PASSWORD` before startup and pass it as native server `OPENCODE_SERVER_PASSWORD` and existing app-client `OPENCODE_PASSWORD`; the healthcheck uses Basic authentication as `opencode`. Explicit password configuration uses the existing client/server protocol and avoids a new secret-distribution service. Operators must recreate both consumers after rotation. Production and hybrid stacks are unchanged.

## Integration coverage

- `scripts/__tests__/fullapp-dev-agent-security.test.mjs` — native auth wiring, authenticated healthcheck, compose startup refusal without credentials and matching resolved credentials/loopback bindings across canonical, compatibility and standalone files. `OM_TEST_OPENCODE_AUTH=1` additionally runs the pinned image with no network and verifies HTTP 401 without/corrupt credentials and HTTP 200 with the configured Basic credentials. `compose-loopback-ports.test.mjs` also covers all fullapp dev publications.

- `scripts/__tests__/dev-mcp.test.mjs` — flag/env parsing, port/key-path resolution, backoff policy, output classifiers, cold-start health shape, trusted-peer/user-key admission, untrusted well-formed-key rejection before wake/queue (including spoofed forwarded headers), bounded queue, SSE/disconnect and timeout (node:test, `yarn test:scripts`).
- `scripts/__tests__/dev-session-guard.test.mjs` — atomic conflict, managed-child re-entry, deterministic competing stale recoveries, dead acquisition-gate recovery, stale recovery, symlink identity, surviving-child ownership, no-side-effect rejection, entry-point ordering, and standalone parity.
- `scripts/__tests__/dev-docker-availability.test.mjs` — selected MCP endpoint reaches the compose recreation environment across repeated endpoint transitions while explicit external configuration remains authoritative.
- Existing compose-path guards updated: `gitattributes-lf-enforcement`, `prod-compose-node-options`, `fullapp-compose-app-allowed-origins`.
- Manual QA paths: hybrid install loop on a fresh clone (`install.sh` / `install.bat`); `yarn infra:up` + `yarn dev` → MCP `/health`, OpenCode `/mcp` shows `open-mercato: connected`, Cmd+K chat round-trips; fullapp regression `yarn docker:dev:up`; Windows enterprise launcher end-to-end incl. standalone self-download from the new raw URL; `.ai/qa/scenarios/TC-DOCKER-001..008` updated to the new commands.

## Changelog

- 2026-12-01: Launcher shutdown also tracks POSIX children that lost their wrappers before cleanup. The launcher waits for verified descendants to exit before releasing the workspace, and records survivors for the existing interactive recovery path.

- 2026-11-06: Interactive recovery now also offers to stop a live verified session (active runner, setup owner, occupied endpoint) and to discard locks left by exited or reused PIDs; both `yarn setup` entry points use the recovery helper.

- 2026-11-05: Fix Ctrl+C descendant cleanup and add explicit interactive recovery for verified orphaned workspace sessions; retain descendants through graceful/forced shutdown and preserve active-session exclusion.

- 2026-10-27: Coordinated issues #8044 and #8046: added bounded managed-MCP port fallback and endpoint propagation, current-child readiness, OpenCode compose recreation, and canonical workspace session ownership with stale recovery. The feasibility decision is prevention rather than incomplete multi-session isolation.

- 2026-10-28: Re-review repairs: serialize dev-session ownership transitions and make abandoned acquisition-gate recovery generation-safe; refresh OpenCode after each managed endpoint transition; cover IPv4/IPv6 occupancy, competing stale recovery, and repeated endpoint changes.

- 2026-11-03: `yarn dev` starts the MCP server lazily behind a launcher-owned proxy (#8339): shape-compatible `/health` (`tools: 0`, additive `lazy: true`) until the server runs, an `x-api-key` format/known-key gate before waking, a 16-request cold-start queue (`429` beyond, 60 s wait), and `OM_DEV_MCP_LAZY=0` for the eager start.

- 2026-11-04: Close the remaining #8339 cold-start boundary: unknown formatted keys require loopback or an explicitly trusted socket peer (`OM_DEV_MCP_TRUSTED_PEERS`); managed-key clients remain supported from all peers. Add HTTP regressions for rejection without wake or queue occupation, trusted user-key forwarding, and invalid trust entries.

- 2026-11-17: Harden fullapp development publications and wire existing OpenCode Basic auth; require documented operator password configuration (#9116).
