# KMS-unavailable policy, Phase 3a — Vault response classification

Source doc: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md (Phase 3, step 3a; D21, D61, D73, D74)

## Goal

`VaultKmsClient.readVault` tells a missing key apart from a misrouted path, a deleted key and a refused or failed read, so a refused read opens the breaker and only a proven absent slot ever creates a key.

## Scope

- `packages/kms-driver-vault/src/client.ts`: 404 body classification (`absent` / `bad_route` / `key_deleted`); 401/403 (`denied`), `bad_route`, 429 and every other 4xx (`unavailable`) and 5xx call `markTransientFailure()` with their own log reason through `logContext()`; `key_deleted` keeps the breaker closed and logs the D73 guidance for soft-deleted vs destroyed; `createTenantDek` creates only after `absent`; `probe()` unchanged (D74).
- `VaultKmsErrorCode` gains `bad_route` and `key_deleted` (ADDITIVE).
- Recorded Vault 2.2.2 response bodies as fixtures (`packages/kms-driver-vault/src/__tests__/fixtures/vault-2.2.2-responses.ts`).
- `packages/core/src/__tests__/support/fake-vault.ts`: modes `401`, `403-key-path` (`lookup-self` keeps answering 200), `429`, `bad_route`; `deleteKey(tenantId, { destroyed })`; `setAcceptedToken` (token switch); `keyRequestCount()`.
- Tests per step 3a.4, including the Vault-only 403 cold-tenant detail + list `GET` → 503 test.
- Spec Changelog line.

## Non-goals

- `VaultKmsClient.resolveTenantWriteDek` (3c, D72); raw writers (3b); strict write resolver (3c); release notes and banner (3d).
- Host code in `packages/shared` (the host already wraps any driver throw as `KMS_UNAVAILABLE`).

## Risks

- A 404 body that is not JSON, has no `errors` list or carries an unknown error is treated as `bad_route` (fails closed, no create, breaker opens) instead of `absent`.
- A legacy (non-strict) `createTenantDek` on a slot that answers 200 without a key no longer attempts a CAS:0 write (it returned `null` after the CAS conflict anyway).

## Progress

PR: #11800

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Classification and fixtures

- [x] 1.1 Classify Vault read responses in readVault and gate createTenantDek on absent — f527276159, 021ddd2843
- [x] 1.2 Record Vault 2.2.2 fixtures and extend the fake Vault — 7ec6d2a791, 021ddd2843
- [x] 1.3 Unit, service and real-Postgres tests for step 3a.4 — b8f47accca, 810ec286fb, 021ddd2843
- [x] 1.4 Spec Changelog line — 4fab8e1b25

### Phase 2: Validation and review

- [x] 2.1 Full validation gate — 278a5d2034
- [x] 2.2 om-auto-review-pr autofix loop — 810ec286fb, 021ddd2843
