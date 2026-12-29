# Execution Plan — Detached Ephemeral Environment Mode & Stop Command

- **Goal:** Add a cross-platform detached mode (`mercato test:ephemeral --detach`) and checkout-scoped stop command (`mercato test:ephemeral:stop` / `mercato test:ephemeral stop`) to `@open-mercato/cli`, plus Testcontainers host port-binding timeout retries in `LoopbackPostgresContainer`, so agents and developers can start, reuse, and stop the ephemeral QA environment with one command instead of generating machine-local shell scripts per worktree.
- **Branch:** `feat/cli-detached-ephemeral-env`
- **Base branch:** `main`
- **Engine:** `om-auto-create-pr` (steps: 4, --loop: no)

## Scope

- `packages/cli/src/lib/testing/integration.ts` — `--detach`, `--json`, `--help` on `test:ephemeral`; detached owner process in its own session logging to `.ai/qa/ephemeral-env.log`; bounded readiness wait (`OM_EPHEMERAL_DETACH_TIMEOUT_SECONDS`, default 900s) with ~30s progress lines on stderr; machine-readable `KEY=VALUE` / `--json` result (`status`, `baseUrl`, `reused`, `pid`, `logPath`, `statePath`) verified against live readiness probes; checkout-scoped `stopEphemeralEnvironmentForQa`.
- `packages/cli/src/lib/testing/loopback-postgres-container.ts` — retry up to 3 times on Testcontainers' fixed 10s host port-binding timeout (`waiting for container ports to be bound to the host`).
- `packages/cli/src/mercato.ts` & `packages/cli/src/lib/cli-bootstrap-mode.ts` — register `test:ephemeral:stop` / `test:ephemeral stop` / `test ephemeral stop`, mark `test:ephemeral:stop` bootstrap-free, and silence dotenv/banner output for machine-readable detached/stop invocations.
- Unit tests (`integration-detached.test.ts`, `loopback-postgres-container.test.ts`, `cli-bootstrap-mode.test.ts`, `mercato.test.ts`) + real local cold/warm/stop verification in a fresh worktree.

## Non-goals

- Changing the step order inside `startEphemeralEnvironment` (separate PR).
- Modifying `open-mercato/skills` shared `om-prepare-test-env` contract or repo-local skill overrides (tracked separately once CLI lands and shared skill adds a repo-owned command fast path).
- Changing `runTimedStep` progress-log frequency or Cezar internals.

## Implementation Plan

### Phase 1: CLI detached mode, stop command, and port-binding retry

- **1.1** Add `test:ephemeral --detach` (with `--json` / `KEY=VALUE`, timeout env, 30s stderr progress, readiness verification) and checkout-scoped `test:ephemeral:stop` (`test:ephemeral stop`), plus CLI routing and quiet machine-output wiring.
- **1.2** Add bounded retry (up to 3 attempts) for Testcontainers host port-binding timeouts in `LoopbackPostgresContainer`.

### Phase 2: Unit tests and real cold/warm/stop verification

- **2.1** Add unit tests covering option parsing, timeout resolution, output formatting, readiness wait/timeout/error paths, checkout-scoped stop on POSIX & Windows, bootstrap mode, dotenv suppression, and container retry.
- **2.2** Run targeted/package validation plus real cold boot, warm reuse, and stop verification in a fresh worktree and record timings.

## Risks

- Cross-platform detached process termination differs between POSIX (`SIGTERM` → process-group `SIGKILL`) and Windows (`taskkill /t` → `taskkill /t /f`); mitigated via unit tests for both branches mirroring existing `killProcessTree`.
- Concurrent `--detach` invocations could race on the shared log file or reuse exit; mitigated via atomic handshake rename, post-exit handshake re-check, and append mode when an active owner lock is present.

## Progress

PR: #12349

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: CLI detached mode, stop command, and port-binding retry

- [x] 1.1 Add detached start and checkout-scoped stop commands to CLI — 7a53203b41
- [x] 1.2 Add Testcontainers host port-binding retry to LoopbackPostgresContainer — 77fa5c5526

### Phase 2: Unit tests and real cold/warm/stop verification

- [x] 2.1 Add unit tests for detached mode, stop, routing, and container retry — cf9504d9ff
- [x] 2.2 Run validation and real cold, warm, and stop verification — verified locally (170/170 CLI suites, 3465 passed; cold 283s, warm 1s, stop 1s)
