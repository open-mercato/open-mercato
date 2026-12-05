# Execution plan — read Vault-sealed values again after Vault recovers

## Goal

With Vault and `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` both configured, values sealed by Vault before an outage must decrypt again shortly after Vault recovers, without waiting up to 15 minutes or calling `invalidateDek` by hand.

## Root cause

During the outage `FallbackKmsService.getTenantReadDeks` (`packages/shared/src/lib/encryption/kms.ts`) returns only the derived key. `TenantDataEncryptionService.listOtherReadDeks` drops the current (derived) key, leaving `[]`, and `getOtherReadDeks` memoizes that `[]` until the current key expires (15 min). After recovery the current key is still the cached derived key, so the memo matches and the Vault key never joins the read list.

## Scope

- `packages/shared/src/lib/encryption/kms.ts` — export `resolveVaultRecoveryCooldownMs` (additive).
- `packages/shared/src/lib/encryption/tenantDataEncryptionService.ts` — an empty other-read-key list expires after the Vault recovery cooldown instead of with the current key.
- `packages/shared/src/lib/encryption/__tests__/fallback-read-keys.test.ts` — regression test without manual `invalidateDek`.

## Non-goals

- Writes still use the cached derived key for up to 15 minutes after recovery (spec Phase 3).
- Cache-only read keys while Vault is unhealthy (spec Phase 1).
- No public signature changes (`BACKWARD_COMPATIBILITY.md` §2/§3).

## Risks

- While Vault hangs, each active tenant can trigger one Vault read-key lookup per process per cooldown (default 30 s). Concurrent readers of that tenant share the lookup and can wait up to the Vault request timeout.
- If healthy Vault has no key for an active tenant using the derived key, the process also retries that lookup once per cooldown.

## Implementation Plan

### Phase 1: Fix and regression test

- 1.1 Retry empty read-key lists after the Vault recovery cooldown, with a regression test.

## Progress

PR: #11523

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix and regression test

- [x] 1.1 Retry empty read-key lists after the Vault recovery cooldown, with a regression test — 157ec34337
