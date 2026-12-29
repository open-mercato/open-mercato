# Production refuses to start without a tenant encryption key

> **Tracker:** open-mercato/open-mercato#10176
> **Related:** [runtime encryption key guard](GDPR/2026-11-16-runtime-encryption-key-guard.md) (published keys), #2241 (configured Vault outage)
> **Edition:** OSS
> **GDPR basis:** Art. 32(1)(a)

## TLDR

**Key points**
- With `NODE_ENV=production` and tenant data encryption on, a process with no key source exits 1 before it serves or consumes work. Previously the process started with a no-op KMS. The default write policy then rejected encrypted writes, while the `plaintext` policy allowed them.
- `TENANT_DATA_ENCRYPTION=no` remains the explicit way to run without encryption; it now logs once that encryption is off.
- Development, tests, `next build` and the production-mode children of `mercato server dev` keep today's warning.

**Scope**
- New `packages/shared/src/lib/encryption/keyRequirement.ts`: `TenantEncryptionKeyMissingError` (branded with `Symbol.for`), `isTenantEncryptionKeyMissingError`, `refuseNoopKmsInProduction`, `assertTenantEncryptionKeyConfigured`.
- `createKmsService()` throws instead of returning the no-op KMS in production. `createRequestContainer()` rethrows the error.
- Service-start assertions: `apps/mercato/src/instrumentation.ts` (and the template copy), `mercato server start`, and the long-running CLI services (`queue worker`, `scheduler start`, `search worker`, `workflows start-worker`, `ai_assistant mcp:serve` / `mcp:serve-http`, `channel_discord start-gateway`).

**Out of scope**
- Weak or published key enforcement (key-guard spec).
- A configured Vault that is unreachable (#2241).
- `VAULT_ADDR` without a token but with a fallback key: there is no write key, so writes are refused under the default `reject` policy (plaintext only with `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext`). The Compose preflight refuses it; the runtime still accepts it.

## Overview

Encryption is on by default (`toggles.ts`). The implicit KMS selection falls back to `NoopKmsService` when no Vault token, tenant key or fallback key is set. Production previously started in mode `none`. With the current default `reject` policy, attempts to write encrypted fields fail when the application reaches them. A deployment using `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` can still write plaintext. The startup requirement stops both misconfigurations before traffic or jobs reach the process.

## Problem Statement

- `buildImplicitKmsService` (`packages/shared/src/lib/encryption/kms.ts`) has two no-key branches: `VAULT_ADDR` set without a token and no fallback secret; no Vault and no fallback secret. Both warn and return `NoopKmsService`.
- The web and CLI entry points check the existing secret policies. A separate startup check is needed to require a key source.
- `createRequestContainer` swallows bootstrap errors other than provider-selection errors, so a throw from `createKmsService` alone would leave a process running without encryption services.

## Proposed Solution

1. `refuseNoopKmsInProduction(env, parentPid)` throws `TenantEncryptionKeyMissingError` when `NODE_ENV=production`, except during `next build` (`NEXT_PHASE=phase-production-build`) and in direct children of `mercato server dev` (`OM_DEV_SERVER_CHILD` equal to `process.ppid`, never pid 1, which logs one warning). `buildImplicitKmsService` calls it right before each no-op return.
2. `assertTenantEncryptionKeyConfigured(env)` applies the same rule from configuration alone: encryption on, no `OM_KMS_DRIVER`, no tenant or fallback key, no `VAULT_ADDR` with a token source. With `TENANT_DATA_ENCRYPTION=no` in production it logs once that encryption is off.
3. The web server's `register()` calls the assertion beside the JWT and published-key checks. The CLI binary calls it after loading the app environment, before service discovery and provider bootstrap. The dispatcher checks again at the service boundary, including the production child environment for `mercato server start`.
4. `createRequestContainer` propagates missing-key refusals from core bootstrap, module and app registrars, and encryption subscriber setup.
5. `buildServerProcessEnvironment` strips `OM_DEV_SERVER_CHILD`; `mercato server dev` sets it to its own `process.pid` after building its children's environment. Its workers and scheduler (eager or lazy) are spawned directly with `spawn(process.execPath, …)`, not through a `node` shim on `PATH`, so their `process.ppid` matches.

## Architecture

```
keyRequirement.ts (error, brand, refuse, assert)
  ├─ kms.ts buildImplicitKmsService ─────── refuse before no-op (every bootstrap, CLI, setup)
  ├─ instrumentation.ts / server start ──── assert, exit 1
  ├─ CLI dispatcher (long-running services) ── assert before run, exit 1
  └─ di/container.ts ────────────────────── rethrow, never swallow
```

## Data Models

None.

## API Contracts

- Additive exports from `@open-mercato/shared/lib/encryption/keyRequirement`: `TenantEncryptionKeyMissingError`, `isTenantEncryptionKeyMissingError`, `assertTenantEncryptionKeyConfigured`, `refuseNoopKmsInProduction`, `DEV_SERVER_CHILD_ENV`, `TENANT_ENCRYPTION_KEY_MISSING_MESSAGE`.
- Behaviour change: in production, `createKmsService()` and `createRequestContainer()` may throw `TenantEncryptionKeyMissingError`; the listed service commands exit 1.
- Environment: internal `OM_DEV_SERVER_CHILD` (set by `server dev` to its pid, honoured only by its direct children, stripped by `server start`).

## Migration & Backward Compatibility

The behaviour change requests the Emergency Security Exception of `BACKWARD_COMPATIBILITY.md`. A warning-only bridge would leave plaintext writes possible on deployments that still use the `plaintext` policy. [Exception record](../../upgrade-notes/security-exceptions/2026-12-17-production-refuses-missing-tenant-encryption-key.md)

- Standalone apps that start Next without `mercato server start` add the assertion to their own `src/instrumentation.ts`, as the template does.
- Operators configure `TENANT_DATA_ENCRYPTION_KEY`, `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, Vault (`VAULT_ADDR` with `VAULT_TOKEN` or `VAULT_TOKEN_FILE`) or a KMS driver, or set `TENANT_DATA_ENCRYPTION=no`. Plaintext rows written before can be encrypted with `auth rotate-encryption-key` and `entities rotate-encryption-key`.
- The repository's own environments already carry a key: the integration runner sets `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, fresh `yarn setup` installs generate one, and production Compose requires one.
- Upgrade note: [`upgrade-notes/unreleased/2026-12-17-production-refuses-missing-tenant-encryption-key.md`](../../upgrade-notes/unreleased/2026-12-17-production-refuses-missing-tenant-encryption-key.md).

## Risks & Impact Review

#### A production deployment without a key stops on upgrade
- **Scenario**: An installation that never set a key upgrades, and every service exits 1.
- **Severity**: High (availability).
- **Affected area**: All production processes.
- **Mitigation**: The message names the variables and the explicit opt-out; the upgrade note explains recovery and how to encrypt existing plaintext.
- **Residual risk**: Downtime until the operator configures a key source.

#### The development marker is copied into production
- **Scenario**: An operator copies `OM_DEV_SERVER_CHILD` into a production environment.
- **Severity**: Low.
- **Affected area**: None in practice: the marker is honoured only when it equals the process's parent pid and that pid is not 1 (so an init process such as tini cannot match), and `server start` strips it before spawning.
- **Mitigation**: Parent-pid binding; tests cover a copied marker, a pid-1 parent, a worker and `server start`.
- **Residual risk**: An operator would have to set it to the exact parent pid on purpose, which is no easier than `TENANT_DATA_ENCRYPTION=no`.

#### Standalone apps keep their old instrumentation
- **Scenario**: A standalone app started with `next start` keeps its pre-upgrade `src/instrumentation.ts`.
- **Severity**: Medium.
- **Affected area**: The web server does not exit; requests fail with 500 because the container rethrows.
- **Mitigation**: The upgrade note tells app owners to add the assertion; `mercato server start` users are covered.
- **Residual risk**: Fails closed (no plaintext written).

#### A swallow site hides the refusal
- **Scenario**: A module catches the error from `createKmsService()` and continues.
- **Severity**: Medium.
- **Mitigation**: Service starts assert before any container exists, the container rethrows, and the upgrade note tells module authors never to swallow it.

## Test Plan

- `keyRequirement.test.ts`: production refuses; keys, Vault with token or token file, and a driver are accepted; `=no` logs once; development, test, unset `NODE_ENV`, `next build` and `server dev` children keep working; `createKmsService` throws only in production.
- `kms.test.ts`: auth secrets never become tenant keys; production refuses instead.
- `bootstrap-cache.test.ts` tests propagation of the typed error from bootstrap and app overrides.
- `cli-bootstrap-mode.test.ts` runs the CLI entry in child processes and verifies that `server start` and `queue worker` exit before discovery or provider bootstrap.
- `instrumentation-process-root.test.ts` verifies that the web startup hook exits before app registration or process-container initialization.
- `mercato.test.ts`: `queue worker` and `scheduler start` exit 1 before running in production without a key, and start with a key, with `=no`, in development and as `server dev` children; a copied marker is refused; `server start` exits 1 before spawning.
- `server-process-environment.test.ts`: `server start` strips the dev marker.

## Final Compliance Report

- Tenant scoping unchanged; no data model or API route changes.
- Backward compatibility: Emergency Security Exception with record, upgrade note and this section; the named core-team waiver on the PR is a merge gate.

## Changelog

- 2026-12-17: Spec written and implemented with the fix for #10176.
- 2026-12-17: Review follow-up binds the dev marker to the parent PID, rejects PID 1, starts dev workers and the scheduler with `process.execPath`, and documents the standalone instrumentation step.
- 2026-12-17: Reconciled the startup check with the existing key policy and documented which write policies previously allowed plaintext. Invalid driver selectors fail early, and the implicit KMS reapplies the startup rule on cache hits.
