# 🔍 Pre-implementation analysis: Phase 1 (Dual-key read) of the KMS-unavailable spec

**Readiness: no-go as written. It becomes go after four focused spec edits; the design does not change.**

> **Update 2026-12-02:** #11523 is merged, and blockers 1–4 are resolved in the spec on branch `docs/encryption-kms-unavailable-phase1-fixes` (spec Changelog, 2026-12-02 entry). The Important and Minor items below are still open; they are Phase 1 PR work, apart from the stale line numbers, which the spec still carries.

Four passages in Phase 1 would make an implementer build the wrong thing:
1. Making reads cache-only misses the main entity decrypt path. A Vault-only outage would get slower, not faster.
2. Three "is this already sealed with the current key?" checks are listed as decrypts. Derived-sealed values would then be skipped and never re-sealed.
3. The search-token guard has no per-row signal it can switch to.
4. The integration-credentials split mistakes a Vault outage for "undecryptable". The form then loads empty, and a full save overwrites good Vault-sealed credentials with the derived key. The PUT also has no rule that tells a full save from a masked merge.

Spec: `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`, as on `main` @ `e613086d84` (after #11519). Phase 1 only. Audited 2026-12-02.
- **Code baseline:** `main` @ `e613086d84`.
- **Rules applied:** `BACKWARD_COMPATIBILITY.md`; the spec template; the lessons on request-path cost, keeping fallible document preparation outside encryption guards, and checking pending compatibility disclosures as a union.

## Resolved since the 2026-11-30 audit

Every blocker that touches Phase 1 is fixed in the spec:
- **G3** (write-key caches per phase): shared legacy cache in Phases 1–2, a strict map in Phase 3. `createDek()` is now deprecated, and `TenantDek.source` is dropped.
- **G4** (`entities/cli.ts:760,1516` move to `getWriteDek`).
- **G6/G7** (problem rows and Step 1 rewritten for #11251).
- **R3:** the OAuth/API-key and action-log read oracles now exist.
- **R5:** Phase 1 has an exit gate and "Depends on: nothing beyond `main`".
- **BC row 3:** the credentials BC entry and the `UPGRADE_NOTES.md` note ship in Phase 1.
- **G5** (stale read-key list): moved to its own fix, open as **#11523**. The spec's own verdict ("ready for Phase 1 once the stale read-key fix is merged or in review") is therefore met on that point.

The rest of the 11-30 report (G1, G2, D10–D12, the pin rules, BC rows 4–9) belongs to Phases 2–3 and is not re-audited here.

## ⛔ Blocking before Phase 1

1. **The cache-only rule misses `decryptEntityPayload`.**
   - Spec: PS 2 lines 113-116; Step 3, last bullet.
   - Code: `decryptEntityPayload` calls `this.getDek(keyId)` directly (`tenantDataEncryptionService.ts:850`), not `getReadDeks`. `getDek` (`:328-341`) calls `kms.getTenantDek` on every cache miss, which in Vault-only mode is a live Vault request (`kms.ts:411-416`, 1 s timeout, no negative cache).
   - Today the `isEnabled()` gates (`subscriber.ts:429,618`, `indexDoc.ts:64`, `result-decryption.ts:24`, `userEmail.ts:12`) keep reads off that path while Vault is down. Step 3 moves them to the toggle but makes only `getReadDeks` cache-only. During an outage, every ORM load for a tenant without a cached key would then wait for the Vault timeout. That breaks the spec's own Step 5 oracle ("no KMS request … asserted with a `fetch` spy").
   - Some direct callers have no gate and already pay this cost: `ssoService.ts:186`, `warranty_claims/commands/claims.ts:1280`, `externalIntake.ts:71`, `artifactStore.ts:239`, `artifactFileStore.ts:120`, `backfillPersonPhoneDigests.ts:56`, `query_index/lib/request-encryption.ts:25`.
   - **Fix:** one private "current read key" helper that follows the cache-only rule, used by `getReadDeks`, `decryptEntityPayload` (`:850`) and `decryptWithOtherReadKeys`. Name `:850` in Step 3.
2. **"Already under the current key?" checks are classified as decrypts.**
   - Spec: Step 3, first bullet.
   - Code: `entities/cli.ts:792` (used at `:847`), `rotate-custom-entity-documents.ts:190` (used at `:202`) and `auth/cli.ts:370` (used at `:371`) take `currentDek` only to skip a value that already opens under the current key.
   - If they move to `getReadDeks()`, a derived-sealed value counts as "already current", is skipped, and stays under the derived key. The 11-30 audit's G4 fixed the same problem for `:760/:1516`.
   - `auth/cli.ts:325` only prints debug fingerprints of the current key.
   - **Fix:** all four move to `getWriteDek()`.
3. **The search-token guard has no per-row signal.**
   - Spec: Step 3, last bullet, the `resolveCiphertextGuard` part.
   - Code: `resolveCiphertextGuard` (`search-tokens.ts:117-120`) returns `!encryption.isEnabled()`. `decryptIndexDocForSearch` (`indexDoc.ts:53`, exported) returns only the document. The spec requires "turn the guard on per row whenever the decrypt step had no read key for that row", but no API carries that fact.
   - **Fix:** specify the signal, for example an additive optional out parameter or callback on `decryptIndexDocForSearch`, or a variant that returns `{ doc, hadReadKey }`. List it under Migration & BC as an additive change to an exported function. Callers: `indexer.ts:495`, `reindexer.ts:704`, `query_index/cli.ts:231`, `batch.ts`.
4. **The credentials split can overwrite good credentials during an outage.**
   - Spec: Architecture "Raw-KMS callers"; Delta "Integration credentials blob that no key opens"; Step 5; Integration Coverage row 2.
   - **Outage looks like "undecryptable".** During a Vault+fallback outage with no cached Vault key, `FallbackKmsService.getTenantReadDeks` returns only `[derived]` (`kms.ts:108-117`). A healthy Vault-sealed blob then opens under no read key and gets the new reason `undecryptable`. The spec says that reason loads the form empty and that "a full save replaces the blob". In Phases 1–2 that save writes with the derived key, so a temporary outage leads the admin to overwrite correct credentials.
   - **Fix:** use `undecryptable` only when the primary key was actually available (cached or healthy). Otherwise use `no-dek`, which still answers 503 and does not load the form empty.
   - **Full save vs masked merge is undefined.** PUT always resolves before it merges (`integrations/api/[id]/credentials/route.ts:227-233`).
     - If `undecryptable` is caught like `sealed-while-disabled`, the masked merge silently drops every masked secret (`credentials-masking.ts:145-149`, `delete merged[field.key]`), and the blob is saved without them.
     - If it is not caught, a full save is impossible.
   - **Fix:** on `undecryptable`, continue only when the payload carries no `MASKED_SECRET_VALUE` and no `unchangedSecretFields`; otherwise refuse with a named status (409 or 422). Add both cases to Step 5.

## ⚠️ Important (fix in the spec or as the first commits of the Phase 1 PR)

- **I1. `getWriteDek` cache-only behaviour is unstated.** Lines 103 and 272 define it as "legacy selection, never throws, never provisions". They do not say whether it may call Vault live while a Vault-only instance is unhealthy. The CLI dry-run probes (`entities/cli.ts:760,1516`) and later `requireWriteDek` build on it. State that it follows the same cache-only rule.
- **I2. `@deprecated` on `KmsService.getTenantDek`/`createTenantDek` cannot work as worded.**
  - They are required interface members (`kms.ts:34-35`). `resolveReadDeks`/`resolveWriteDek` fall back to them, and the #10670 npm drivers implement only those members.
  - `FallbackKmsService` is not exported (`kms.ts:52`), so a tag on its methods is invisible to callers typed as `KmsService`.
  - Say which symbol carries the tag, for example the service-level `getDek`/`createDek` plus a docs and grep-gate deprecation of direct `kms.getTenantDek` calls.
- **I3. The fallback for "test double implements only `isEnabled()`" is undefined for gates that never call `getReadDeks`.** 55 test files stub `isEnabled`, none stubs `getReadDeks`, and 34 do not stub `getDek` either. The gates that only call `decryptEntityPayload` (`subscriber.ts:429`, `indexDoc.ts:64`, `result-decryption.ts:24`, `userEmail.ts:12`) cannot use "fall back when `getReadDeks` is absent". Rule: keep the `isEnabled()` gate when `typeof service.getReadDeks !== 'function'`.
- **I4. OAuth pin wrapper forwarding.** `pin-tenant-dek.ts:21-27,55-66` memoizes one key and makes no further KMS calls. A plain pass-through of `getTenantReadDeks` would call Vault again during an outage and could return a list that does not start with the pinned key. Specify: read keys = `[memo, …keys the wrapped KMS already has cached]` with no new KMS call; write key = memo. State that this is not a rotation pin, so the "a key the caller pinned is never overridden" rule does not block derived-sealed grants.
- **I5. API-key session secrets are never rewritten.** `sessionSecretEncrypted` is written only in `createSessionApiKey` (`apiKeyService.ts:290`). Drop "re-sealed" for API keys from the Delta, Step 5 and the Integration Coverage table, so nobody adds a write on the read path.
- **I6. The credentials read path creates DEKs today, and the empty-list case is undefined.** `decryptCredentialsBlob` goes through `resolveTenantDekKey`, which calls `createTenantDek` on a miss (`credentials-service.ts:201-206,377`). The read resolver must never provision. An empty read-key list should give `no-dek`, and `null`s from the `[getTenantDek()]` fallback should be dropped.
- **I7. `getRaw` callers whose behaviour changes are not listed.** The provider presets read `{}` as "credentials exist, skip" and will throw during setup or seeding instead: sync-shopify, sync-akeneo, storage-s3, tillio, gus-regon, gateway-autopay, gateway-stripe, gateway-tpay, carrier-inpost, channel-discord (`*/lib/preset.ts`), and `apps/mercato/src/modules/example/setup.ts:48` with its template copy. List them in the Phase 1 BC entry and `UPGRADE_NOTES.md` note, and decide whether presets should treat `undecryptable` as "skip".
- **I8. #11523 makes parts of the spec text stale.**
  - It changes `getOtherReadDeks`: an empty other-key list now expires after `VAULT_RECOVERY_COOLDOWN_MS` instead of with the current key (contradicts line 110).
  - In Vault+fallback mode that allows one Vault probe per tenant per cooldown during an outage, so the Step 5 "no KMS request" test must allow it.
  - It edits the same function that will hold the cache-only change. Merge #11523 first and refresh the Phase 1 text.
- **I9. #11514 (pluggable KMS driver host) is being built ahead of this spec.**
  - The spec (D-section, line 64) says this spec "lands first". #11514 changes `kms.ts` and the create-app copy of `dev-encryption-preflight.mjs`.
  - That edit breaks the byte-identity test (`packages/starter/src/__tests__/encryption-preflight.test.mjs:184-188`) unless all three copies follow. Phase 1 also edits all three copies.
  - Agree on the order with the #11514 author, or update line 64.
- **I10. The Step 6 test file name would never run.** `test:pg-integration` matches an explicit allowlist. Under `integrations/` only `*.integration.test.ts` runs, so a `*.pg.test.ts` there would be silently skipped. Name it `…credentials-fallback-key-recovery.integration.test.ts`, build on `credentials-route-oauth-grant.integration.test.ts` and `pgTestOrm`, and move `fake-vault.ts` from `customers/api/people/__tests__/` to a shared test-support folder instead of importing it across modules.

## 💥 Backward compatibility (Phase 1)

| # | Surface | Change | Severity | Status in spec |
|---|---|---|---|---|
| 1 | `integrationCredentialsService.getRaw`/`resolve`/`saveField` | Throw `undecryptable` instead of returning `{}` | Warning | Planned: BC entry + `UPGRADE_NOTES.md` in the Phase 1 PR (precedent `BACKWARD_COMPATIBILITY.md:437`). Add the affected preset list (I7) and the outage rule (blocker 4) |
| 2 | `getDek`/`createDek` deprecated | Results unchanged | OK | `UPGRADE_NOTES.md` in Phase 1; removal ≥ `0.14.0` (packages are at `0.11.0`). Fix I2 |
| 3 | `decryptIndexDocForSearch` (exported) | New per-row signal | Additive | Missing; add with blocker 3 |
| 4 | `QueryEncryptionService` (`encrypted-sort.ts:4-11`) | Optional `ignoreRuntimeHealth` | Additive | Planned. `CiphertextWarningEncryptionService` **already has it** (`ciphertext-search-warning.ts:17,23`): drop it from the list |
| 5 | Structural types `EncryptionServiceLike` (`secretStorage.ts:39-40`), `Pick<…,'getDek'>` (`rehash-lookup-columns.ts:14`) | Gain the new optional methods | Additive | Missing; add |

`UPGRADE_NOTES.md`: pending notes go as undated `##` sections above the version sections.

## 🔍 Minor

- **Stale lines:**
  - `decryptFields` → `:731-769` (not `:667-690`).
  - `ciphertext-search-warning.ts` gate/call → `:178/:186` (not `:79/:94`).
  - `auth/cli.ts` 141→145, 308→324, 309→325, 349→365, 354→370.
  - `rotate-custom-entity-documents.ts` 188→190, 191→193.
  - `reindexer.ts:676`→`:704`.
  - `setup-app.ts:406`→`:409`.
  - Preflight decrypt `:91`→`:117`; `:187`→`:222`, which checks that a key exists per scope and verifies no ciphertext.
- `query_index/lib/engine.ts:2428-2429` checks `'getDek' in encryptionService`. The "no `getDek(`" grep gate will flag it; switch it to `getReadDeks`.
- `docs/architecture/data-encryption.mdx:245` calls `getDek` "the read-only probe". Update it with the deprecation.
- A credentials blob that decrypts but does not parse still returns `{}` (`credentials-service.ts:389-394`), and `saveField` would save over it. Treat it as `undecryptable` too.
- Preflight scripts load `createKmsService` from the installed `@open-mercato/shared` (`:240`). Require feature detection (`kms.getTenantReadDeks?.()`), and turn the single-key `keys` map (`:114-121`) into a list.
- `resolveReadDeks` in Vault-only mode still calls Vault live through `[getTenantDek()]` (credentials, API keys). That matches today, but say that cache-only covers the service only.
- In Vault-only mode, `kms.getCachedTenantDek()` adds little over the service cache (same object, same TTL). The tests should not expect it to extend reads.

## 📋 Remediation plan

1. **Before Phase 1 (spec PR, small):** blockers 1–4; I1, I2, I3, I4, I5, I6, I10; BC rows 3–5; the line refresh.
2. **Sequencing:** merge #11523 first and refresh I8. Agree the order with #11514 (I9).
3. **In the Phase 1 PR:** the I7 preset list in the BC entry and `UPGRADE_NOTES.md`; the minor items.

## 🧪 Audit limits

- **How it was checked:** two parallel read-only code investigations on `main` @ `e613086d84`, one on the shared encryption core and decrypt gates, one on the raw-KMS readers, credentials, CLIs, preflight scripts, BC and test harness. I also read the #11514 and #11523 file lists and the relevant diff parts.
- **Re-checked by hand:** blockers 1–4 (`tenantDataEncryptionService.ts:328-341,388-392,836-862`; `entities/cli.ts:788-795,843-850`; `rotate-custom-entity-documents.ts:186-205`; `auth/cli.ts:366-374`; `search-tokens.ts:110-122`; `indexDoc.ts:53`; `kms.ts:108-117`; `credentials/route.ts:222-236`; `credentials-masking.ts:138-152`) and I5.
- **Confirmed true:** every other Phase 1 line reference in the shared core and the raw-KMS callers; the `getDek`/`isEnabled` caller lists are complete apart from the items above; `jest.config.base.cjs` is spread by every package; the three preflight copies are byte-identical today; `fallback-key-recovery.pg.test.ts` and `fake-vault.ts` exist.
- **Not run:** any test, build or live scenario.
- **The base skill was not installed locally;** only the repo-local override is. The audit followed the override and the shape of the 11-30 report.
