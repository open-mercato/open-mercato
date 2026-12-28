# Execution Plan: Encrypted Sort Phase 1 (Lean Decrypt + Stable Top-K + Yield)

Issue: #11486
Branch: `fix/encrypted-sort-phase1`
Base: `main` (`c06ba47891c`)
Engine: `om-auto-create-pr (steps: 9, --loop: no)`

## Goal

Eliminate per-row decryption wrapper overhead, full in-memory sorting, and continuous event-loop stalls during phase-1 encrypted-field sorting across `BasicQueryEngine` and `HybridQueryEngine`, while keeping identical sort order, tie handling, and fail-closed decryption semantics.

## Scope

- `packages/shared/src/lib/encryption/tenantDataEncryptionService.ts`:
  - Shared `prepareEntityDecrypt`, `openEntityRow`, and `createDecryptTimer` helpers.
  - Additive `@internal` `createFieldDecryptor` (plus `@internal` `TenantFieldDecryptor` and `TenantFieldDecryptResult` types) that resolves policy and read keys once per scope, routes `decryptEntityPayload` or `getDek` overrides through `decryptEntityPayload`, and refreshes `currentReadDek` inside `finish()` before `getOtherReadDeks` so mid-scan key rotation works even on KMS implementations without `getTenantReadDeks`.
  - Route `decryptEntityPayload` through `openEntityRow` (eliminating duplicate row-opening logic).
- `packages/shared/src/lib/query/bounded-decrypt.ts`:
  - Add `decryptSortCandidatesLean` with per-(tenant, org) decryptor caching, synchronous per-row loop, `setImmediate` yield every 2,000 rows, and `finish()` / `slowDecrypt` fallback.
- `packages/shared/src/lib/query/encrypted-sort.ts`:
  - Add `selectSortedPage` and `shouldUseTopK` (`limit * 4 <= total`) using a bounded max-heap that breaks full ties (including collator-equal distinct UUIDs) by input position to match stable `Array.prototype.sort` identically, plus `page <= 0 || pageSize <= 0` guard.
- `packages/shared/src/lib/query/engine.ts` and `packages/core/src/modules/query_index/lib/engine.ts`:
  - Use `decryptSortCandidatesLean` (with optional `createFieldDecryptor` fallback to `decryptRow`) and `selectSortedPage` in phase-1 encrypted sort, preserving `#12554` cap-warning behavior and request `em` forwarding.
- `packages/core/src/modules/query_index/lib/request-encryption.ts`, `packages/core/src/modules/query_index/lib/search-entity-policy.ts`, `packages/shared/src/lib/query/engine.ts`:
  - Forward `createFieldDecryptor` through all three `{ em, trx }` `Proxy` wrappers.

## Non-goals

- Custom-entity document path (`packages/core/src/modules/query_index/lib/engine.ts` `custom_entities_storage`) — uses `decryptCustomEntityDocument`, intentionally left unchanged.
- Phase 2 options (worker-thread AES pool, process-local plaintext sort-key cache, stored derived sort keys, UI row-count guard).
- Any DB schema, API contract, or backward-incompatible signature changes (`createFieldDecryptor` stays optional on consumers and marked `@internal`).

## Implementation Plan

### Phase 1: Shared encryption decrypt plan & `@internal createFieldDecryptor`
- Extract `prepareEntityDecrypt`, `openEntityRow`, `createDecryptTimer`, and add `@internal createFieldDecryptor` with rotation-safe `finish()` and `usesOverriddenGetDek()` slow-path.
- Route `decryptEntityPayload` through `openEntityRow` (deduplication).
- Forward `createFieldDecryptor` through `bindEncryptionServiceToRequest`, `wrapEncryptionServiceWithEm`, and `BasicQueryEngine.getEncryptionService()`.

### Phase 2: Lean candidate decrypt & stable top-k selection
- Add `decryptSortCandidatesLean` in `packages/shared/src/lib/query/bounded-decrypt.ts`.
- Add `selectSortedPage` / `shouldUseTopK` in `packages/shared/src/lib/query/encrypted-sort.ts`.
- Wire both into `BasicQueryEngine` and `HybridQueryEngine` phase-1 encrypted sort.

### Phase 3: Tests, validation gate, and review
- Add unit tests for decrypt-paths parity (all key modes, rotation with and without `getTenantReadDeks`, overrides, `status`, metrics, `system` scope, `runWithSealedReadsKept` with and without `driverOutage`), field decryptor, top-k + UUID collator tie + 2,000-case seeded property test, lean decryptor, proxy forwarding, and query engine fallback/parity.
- Run configured validation gate and `om-auto-review-pr --autofix`.

## Risks

- `decryptEntityPayload` is on every encrypted read path across the platform (ORM subscriber, `find*WithDecryption`, direct callers); mitigated by row-by-row parity tests between `decryptEntityPayload` and `createFieldDecryptor` and by the existing encryption test suite, which pins the pre-change behavior.
- Performance gains (p95 < 1 s and zero regression on ordinary reads) must be verified on the open PR head via alternating A/B runs against `main` in the perf harness.

## Progress

PR: #13368

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared encryption decrypt plan and createFieldDecryptor

- [x] 1.1 Add prepareEntityDecrypt, openEntityRow, createDecryptTimer, and internal createFieldDecryptor with rotation safety — b85172ba3a0
- [x] 1.2 Route decryptEntityPayload through openEntityRow — 0172451979f
- [x] 1.3 Forward createFieldDecryptor through request and transaction Proxy wrappers — 8a694078d7e

### Phase 2: Lean phase-1 candidate decrypt and stable top-k selection

- [x] 2.1 Add decryptSortCandidatesLean in bounded-decrypt.ts — 932cf00b24a
- [x] 2.2 Add stable selectSortedPage and shouldUseTopK in encrypted-sort.ts — 290f22ce935
- [x] 2.3 Wire lean decrypt and top-k selection into BasicQueryEngine and HybridQueryEngine — 2c189b2e107

### Phase 3: Tests, validation gate, and authoritative review

- [x] 3.1 Add encryption decrypt-paths parity and field-decryptor unit tests — 04bc8f3c0ae
- [x] 3.2 Add top-k, collator-tie, property, lean-decrypt, proxy, and engine tests — 37e78e42324
- [x] 3.3 Run configured validation gate and om-auto-review-pr autofix pass — e0648c77e8d
