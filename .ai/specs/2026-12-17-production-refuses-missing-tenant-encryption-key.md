# Production refuses to start without a tenant encryption key

> **Tracker:** open-mercato/open-mercato#10176
> **Related:** [runtime encryption key guard](GDPR/2026-11-16-runtime-encryption-key-guard.md) (published keys), #2241 (configured Vault outage)
> **Edition:** OSS
> **GDPR basis:** Art. 32(1)(a)

## TLDR

**Key points**
- With `NODE_ENV=production` and tenant data encryption on, a process with no key source exits 1 before it serves or consumes work. Before this change it used a no-op KMS and stored encrypted columns as plaintext.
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

Encryption is on by default (`toggles.ts`). The implicit KMS selection falls back to `NoopKmsService` when no Vault token, tenant key or fallback key is set. In production this is a silent downgrade: the boot banner says the mode is `none`, but every write proceeds as plaintext. The key-guard spec kept this case as a warning; this spec turns it into a refusal for production only.

## Problem Statement

- `buildImplicitKmsService` (`packages/shared/src/lib/encryption/kms.ts`) has two no-key branches: `VAULT_ADDR` set without a token and no fallback secret; no Vault and no fallback secret. Both warn and return `NoopKmsService`.
- No service entry point checks the configuration. `instrumentation.ts` checks only the JWT secret, and the CLI dispatcher checks nothing.
- `createRequestContainer` swallows bootstrap errors other than provider-selection errors, so a throw from `createKmsService` alone would leave a process running without encryption services.

## Proposed Solution

1. `refuseNoopKmsInProduction(env, parentPid)` throws `TenantEncryptionKeyMissingError` when `NODE_ENV=production`, except during `next build` (`NEXT_PHASE=phase-production-build`) and in direct children of `mercato server dev` (`OM_DEV_SERVER_CHILD` equal to `process.ppid`, never pid 1, which logs one warning). `buildImplicitKmsService` calls it right before each no-op return.
2. `assertTenantEncryptionKeyConfigured(env)` applies the same rule from configuration alone: encryption on, no `OM_KMS_DRIVER`, no tenant or fallback key, no `VAULT_ADDR` with a token source. With `TENANT_DATA_ENCRYPTION=no` in production it logs once that encryption is off.
3. Service starts call the assertion: the web server's `register()` beside `assertJwtSecretPolicy` (exits 1), `mercato server start` on the environment it will give its children (before spawning), and the dispatcher before each long-running service command listed in Scope.
4. `createRequestContainer` rethrows `isTenantEncryptionKeyMissingError(err)` next to `isKmsDriverError`.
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

The behaviour change ships under the Emergency Security Exception of `BACKWARD_COMPATIBILITY.md`: [record](../../upgrade-notes/security-exceptions/2026-12-17-production-refuses-missing-tenant-encryption-key.md). A warning-only bridge would keep plaintext writes reachable for every deployment that upgrades without reading the notes.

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
- **Residual risk**: Downtime until the operator configures a key. This is intended: running on is the vulnerability.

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
- `bootstrap-cache.test.ts`: `createRequestContainer` rejects with the typed error.
- `mercato.test.ts`: `queue worker` and `scheduler start` exit 1 before running in production without a key, and start with a key, with `=no`, in development and as `server dev` children; a copied marker is refused; `server start` exits 1 before spawning.
- `server-process-environment.test.ts`: `server start` strips the dev marker.

## Final Compliance Report

- Tenant scoping unchanged; no data model or API route changes.
- Backward compatibility: Emergency Security Exception with record, upgrade note and this section; the named core-team waiver on the PR is a merge gate.

## Changelog

- 2026-12-17: Spec written and implemented with the fix for #10176.
- 2026-12-17: Review follow-up: the dev marker is bound to the parent pid (never pid 1), `server dev` spawns its children with `process.execPath`, every long-running CLI service asserts at start, and standalone instrumentation is documented.
