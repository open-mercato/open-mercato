# Pre-implementation audit — Phase 3 of the KMS-unavailable policy

- **Spec:** `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`, Phase 3 "No derived-key writes when Vault is configured" (Implementation Plan Steps 1–6, plus TLDR, D10, D20, D21, Proposed Solution 2, Architecture, Edge Cases, Risks, Migration & BC, Phasing).
- **Code read at:** `main` `d8db302a51` (contains Phase 2, #11616, merged 2026-12-05 as `9fcaa88bfc`).
- **Date:** 2026-12-05. First audit of Phase 3 (the 2026-12-03 Final Compliance Report says "Phase 3: not re-audited").
- **Method:** three read-only audits run in parallel: (1) code grounding of Steps 1–4, (2) related open issues/PRs and merged KMS work, (3) Phase 2 deltas, internal consistency and compliance. The main claims were re-checked against the code by hand (marked **verified**).

## Verdict: NO-GO as written

The goal of Phase 3 is sound, and its prerequisite is met: `resolveTenantDekKey` has one caller left, and that caller writes. But the plan was written against pre-#11616 code. As written it would:
- refuse credential saves even when the process holds the Vault key (H2);
- break reads of derived-sealed OAuth grants (H3);
- send one Vault request per read for tenants without a Vault key (H4).

Phase 2 also shipped a regression that changes Phase 3's starting point (H1). Revise the spec (om-spec-writing) for every item below, then re-audit Phase 3 only.

## High — must be fixed in the spec before implementation

**H1. Phase 2 regression: on Vault+fallback installs, new tenants never get a Vault key (verified).**
- What happens: `directory/commands/tenants.ts:59-71` (`provisionTenantDek`) and `auth/lib/setup-app.ts:337` now call `requireWriteDek`. That reaches `lookupCurrentDek` → `getLegacyDek` → `FallbackKmsService.getTenantDek` (`kms.ts:192-204`). When Vault answers 404, that call returns the **derived** key. `requireWriteDek` counts it as found (`tenantDataEncryptionService.ts:594-596`), so `provisionDek` never runs.
- Before #11616: both paths called `kms.createTenantDek` directly, so the tenant got a Vault key (`git show 9fcaa88bfc^:…/tenants.ts`). QA on #11616 saw the same.
- What the spec says: D10 claims this happens "during a Vault outage" only. It is permanent while Vault is healthy.
- Effect: every tenant created since 2026-12-05 on Vault+fallback has all its data sealed with the env-derived key. The data is readable, but key custody is weaker.
- Decision needed: hotfix now, or Phase 3 "Step 0". Either way, add D53, correct D10, and add a test: "Vault+fallback healthy → tenant-create and `setupInitialTenant` write a Vault key".

**H2. Per-call KMS instances defeat the strict resolver's cache and breaker rules (verified).**
- What happens: the breaker and the Vault key cache live per `VaultKmsClient` instance. Several writers build their own instance:
  - `integrationCredentialsService`: DI (`integrations/di.ts:29-31`) passes no `kms`, so `credentialsKms()` creates one per call (`credentials-service.ts:444-446`);
  - `apiKeyService.ts:55,91`;
  - `grant-service.ts:1149,1325,1376,1417,1461,1481`;
  - `setup-app.ts:333,442`.
- After Phase 3: during an outage, a credentials save for a tenant whose Vault key is cached in the process KMS runs on a fresh instance. It makes a live call, waits for the timeout and answers 503.
- Spec change: raw writers resolve the DI `kmsService`, or the credentials write moves to `requireWriteDek(…, { secret: true })`. State that "no Vault request while the breaker is open" is per `KmsService` instance. Test: a credentials save with the Vault key cached in DI succeeds during an outage. Lesson: *request-path work runs per call*.

**H3. The OAuth pin also gates read-only operations.**
- What happens: `pinTenantDek` memoizes one write key (`pin-tenant-dek.ts:36-43`). `inspect` (`grant-service.ts:1149`), `getAccessToken` (`:1325-1331`) and the status read (`:1461-1466`) all gate on `pin.resolve()`.
- Effect of a strict pin:
  - during a Vault+fallback outage, a derived-sealed grant answers `platform_unavailable` although the derived read key opens it;
  - with Vault healthy, `inspect` (a read) would create a Vault key.
- Spec change: split the pin into a lazy write memo (save path only) and read members. Reads gate on the `readCredentialRowLayered` outcome.

**H4. No negative cache on the strict lookup, so one Vault 404 per read.**
- What happens: `lookupCurrentDek` (`tenantDataEncryptionService.ts:646-661`) serves both writes and reads (`getWriteDek`, `requireWriteDek`, `getCurrentReadDek`, `getReadDeks`, the `resolveWriteDecision` probe).
- After Phase 3: for a tenant with no Vault key (every derived-only tenant, and every tenant from H1), `absent` caches nothing. Every read of every row then sends a Vault GET that returns 404, until the tenant's first encrypted write. Today the legacy cache holds the derived key for 15 min, so no Vault request is sent.
- Spec change: memoize `absent` per key id for `VAULT_RECOVERY_COOLDOWN_MS`. Read paths use the strict map plus `kms.getCachedTenantDek()` and `getTenantReadDeks`, and never a live strict lookup. Test: 10 reads send at most 1 Vault request.

**H5. The upgrade mints a Vault key for every tenant that has none; nobody has checked that the token can `create`.**
- What happens: every Vault+fallback tenant without a Vault key mints one on its first Phase 3 write. Until now the derived key was always "found", so a token without `create` on `VAULT_KV_PATH` never failed. After the upgrade it answers 503 on every write while Vault is healthy. The `mercato init` preflight runs only on an uninitialized database.
- Spec change: add a Risks row, an `UPGRADE_NOTES.md` pre-upgrade step (`vault token capabilities <path>`), and possibly a boot-time capability check that only logs.

**H6. PR #11768 (MCP session key, in the merge queue) changes outcome under Phase 3 (verified).**
- Today: `encryptSessionSecret` (`apiKeyService.ts:48-75`) checks `resolveEncryptionMode === 'unavailable'`. That never fires on Vault+fallback, so a session opened during an outage is sealed with the derived key (`:67`, `:70`).
- After Phase 3: the session secret is not stored. With #11768, every tool call in that session answers `ENCRYPTION_UNAVAILABLE`, and `SESSION_EXPIRED` after recovery.
- Spec change: merge #11768 first, add the case to the Phase 3 compatibility record and `UPGRADE_NOTES.md`, and add a test on the post-#11768 API. Fix the stale anchor (`:58,61` → `:67,70`).

**H7. #11662 blocks the rotation test and the re-seal advice.**
- What happens: `rotate-encryption-key` aborts on stock maps, and it does not re-seal credentials inner blobs, index docs, session secrets or web-search keys.
- Effect: the Step 3 test "rotation on mixed-key data, `--old-key` = fallback key re-seals under Vault" and the Step 5 operator advice both depend on it.
- Spec change: list #11662 as a prerequisite of the Step 5 advice. Until it lands, the Step 3 test uses a fixture set of encryption maps.

**H8. The exit-gate scenarios S1–S6 are not in the repository.**
- Where they are: only in a local, uncommitted cezar artifact (`.ai/cezar/artifacts/23d91656-…/vault-outage-qa/REPORT.md`, 2026-11-25). They are one-line results with no steps, and their expected results predate Phase 2 (S1.2 plaintext, S4 ciphertext and S6 500 are all 503 now).
- Spec change: put a Phase 3 scenario table in the spec, giving setup, steps, expected result and evidence for each of:
  - the original six scenarios, S1 to S6;
  - a 403 or `no handler for route` answer: the breaker opens and no key is minted;
  - recovery without a restart (#11704);
  - a tenant with no Vault key while Vault is healthy (H1);
  - inbound mail (#11677), the carrier webhook (#11676) and an MCP session (H6).

  Add the setup notes:
  - initialize with Vault only, then add the fallback key;
  - a "cold" tenant means a restart and then `docker pause`.

  Mark the accepted D52 residuals, and #11657's 401 after recovery, as known.

**H9. Step 2 describes code that has changed, and is too large for one PR.**
- Already done or out of date:
  - `readVault` already returns `ok | not_found | failed{denied|unavailable}` (`kms-driver-vault/src/client.ts:85-88,253-283`);
  - `setup-app.ts` and `tenants.ts` are no longer raw KMS writers (Phase 2 migrated them).
- The real remaining work:
  - split a 404 into `absent` and `bad_route` by reading the body;
  - make 401/403 (and other 4xx and 429) call `markTransientFailure` instead of `markHealthy` (`client.ts:264-265`);
  - make `createTenantDek` create only on `absent` (`:353-362`);
  - move three raw writers: `credentials-service.ts:455-469`, `apiKeyService.ts:67,70` and `pin-tenant-dek.ts:37-39`;
  - name `provisionDek` and its `kms.isHealthy()` gate.
- Proposed split:
  - **3a** Vault classification (D21) and fake-vault modes;
  - **3b** raw writers through the helpers, with no behaviour change, plus H2 and H3;
  - **3c** strict resolver with the negative cache (H4) and the deprecation warning;
  - **3d** UPGRADE_NOTES, compatibility record, banner and live QA.

  Only 3c changes what gets written.

## Medium

- **M1. `plaintext` becomes weaker under Phase 3 on Vault+fallback.** The Phase 2 upgrade notes suggest `plaintext` during the upgrade. In Phase 2 an outage still sealed with the derived key. In Phase 3 the same install stores real plaintext. Disclose it, or decide otherwise.
- **M2. Which key reads treat as "current" is undefined (A4/A5).**
  - `getCurrentReadDek`, the entity decrypt and the re-seal logic still use the legacy lookup. If they stay there, every cold read fires `notifyFallback` and the new deprecation warning.
  - `isReadKeyUnavailable` (`tenantDataEncryptionService.ts:517-524`) must count a hit in the strict map as "key in hand".
  - The deprecation warning belongs on the public getters only.
- **M3. The D35 subclass-`getDek` bridge and the D42 replacement-service bridge keep writing the derived key under Vault.** State this as an exception until `getDek` is removed (no earlier than 0.14.0), or decide that the strict resolver wins.
- **M4. On Vault-only, a 401/403 on read currently returns ciphertext.** 401/403 mark the client healthy, so `isReadKeyUnavailable` is false. D21 fixes this; add a test (cold tenant, detail and list `GET` → 503).
- **M5. Driver effects.** `SelectedKmsDriverService` (`kms-driver.ts:299-374`) does not forward `resolveTenantWriteDek`. Under `OM_KMS_DRIVER`, a `bad_route` answer now throws (503, and no write is attempted). The D21 breaker barely matters under a driver, because `getTenantDek` ignores the breaker. Name the new code `bad_route` (snake_case, like `not_provisioned`).
- **M6. The banner text conflicts with an exported type.** `vault+env-fallback(read-only)` would change the exported `KmsMode` literal (`kms.ts:103-110`). Keep the literal and change only the text in `buildKmsBootBannerLines`. Also fix the Phase 2 `UPGRADE_NOTES.md` list of modes.
- **M7. "Vault configured" is undefined, and the code disagrees with itself.** With `VAULT_ADDR` set and no token, `init` exits 78, but `createKmsService` returns a plain `DerivedKmsService` that writes with the derived key. Define the term, and keep the policy path for that configuration.
- **M8. Edge Cases.**
  - L428 (stored ciphertext on a cold read) contradicts D49.
  - L431 applies to Phase 3 only.
  - Missing rows for a Vault+fallback outage: signup, onboarding, staff reset, portal login, tenant-create, index-doc and vector writes, API-key create, OAuth connect. In Phase 2 these succeeded with the derived key; in Phase 3 they answer 503 or the generic error.
  - The capability archive (`.ai/specs/capabilities/tenant-data-encryption-unavailable.md:124`) is out of date.
- **M9. Integration Coverage has one Phase 3 row.** Add rows for:
  - tenant create and setup;
  - the credentials D20 transition;
  - signup and onboarding;
  - API keys and OAuth;
  - a 403 or `bad_route` Vault answer;
  - the rotation CLI;
  - the boot banner.

  Mark unit-only rows with a reason, as Phase 2 did.
- **M10. Contract surfaces Migration & BC does not list.**
  - `VaultKmsErrorCode` gains `bad_route`, in the published `@open-mercato/kms-driver-vault`.
  - When Vault rejects the token or the path, `HashicorpVaultKmsService.isHealthy()` now turns false. That changes `isEnabled()`, `resolveEncryptionMode()` and the ops CLIs that abort on it.
  - The driver throws on a misrouted 404.
  - The JSDoc of `getWriteDek` and `requireWriteDek` must be updated.
  - New 503s on Vault+fallback installs.
  - The output of the rotate and dry-run commands changes.
  - Surfaces Phase 2's record omitted and Phase 3 builds on: `describeMode`, `KmsMode`, `preflight`, `runWithSealedReadsKept`.
- **M11. Harness budget.** `compatibility-context-budget.test.ts` passes with only 139 B of headroom per case, and 12 open PRs also edit `BACKWARD_COMPATIBILITY.md`. Measure the union of pending disclosures (lesson), compact or raise the cap, and put this in the Phase 3 exit gate.
- **M12. Tests that pin Phase 2 behaviour and must be flipped:** `fallback-key-recovery.pg.test.ts:211-258` (Step 4 is this test inverted) and `write-and-read-key-resolvers.test.ts:141,175,188`. The fake Vault needs `bad_route`, 401, 403-on-key-path-only and token-change modes.
- **M13. Re-sealing happens only on a write that sets an encrypted field.** `resolveWriteDecision` probes with `createIfMissing: false` (`tenantDataEncryptionService.ts:1176-1199`). Reword the Step 3 test, and D20's "ends on next write", to match.
- **M14. Name related issues in scope:**
  - Phase 3 closes #11704;
  - #11585's last item ("replace Vault-sealed credentials during an outage?") is answered "no";
  - #11657's remaining part (the D52 identity residual) and #11699 (web-search ciphertext forwarded) stay out of scope as follow-ups;
  - followed by #11769, #11658 and #11685.

## Low

- Status lines are out of date: header L8 and Phasing L563 say "Phases 2 and 3 not started", and Verdict L730 says Phase 3 was never audited.
- Risk L515: CAS:0 already prevents overwriting a key. Reword it as "creating a key at a wrong path".
- Rolling deploy and rollback need a sentence each on the `plaintext` mix and convergence.
- The entities dry-run wording during an outage.
- Map a throw from `resolveTenantDekKey` to `CredentialsEncryptionUnavailableError` instead of a raw 500.
- Under `NODE_ENV=test` the warning is silent, so the deprecation-warning test needs a seam.
- `packages/shared/AGENTS.md` has 54 B left: add no rule there.
- Phase 2 residuals that carry over unchanged (D52, timing differences, deferred items) should be listed as such.

## Related work checked

| Item | Status on `main` | Relation to Phase 3 |
|---|---|---|
| #11704 writes stay derived-sealed for up to 15 min after recovery | open | is Phase 3, name it |
| PR #11768 / #11701 MCP session key | merge-queue | H6, merge first |
| #11662 rotation incomplete | open | H7, prerequisite of the re-seal advice |
| #11658, PR #11769 KMS readiness check | open | follow-ups; they wait for Phase 3 and #11662 |
| #11657 ciphertext in the admin UI | mostly fixed by D49 | identity residual stays out of scope |
| #11699 web-search sends ciphertext | open | follow-up, not fixed by Phase 3 |
| #11585 credential replacement during an outage | open decision | answered "no" by Phase 3 |
| #11685 remove deprecated getters | open | follow-up; PR #11686 would require a removal version on new `@deprecated` tags |
| #11650, #11676, #11677, #11700 | look fixed by #11616 (code reading only) | recheck in the live rerun, then close |
| Merged #11514, #11523, #11592, #11616 | — | see H2–H9, M5; reuse #11592's real-Vault runner for Steps 4/6 |
| Merged #10302 / #10299 / #10228 (pepper digests), #11721, #10983 | — | neutral; note that re-sealing needs no rehash |

## Compliance

- **Spec template:** all required sections are present.
- **Final Compliance Report:** needs a dated Phase 3 section.
- **BC structure:** checked. Phase 2 recorded its change in `UPGRADE_NOTES.md` → "Compatibility change records", with an index line in `BACKWARD_COMPATIBILITY.md` and rules in §9 and §13. Phase 3 follows the same pattern, with no Emergency entry.
- **Lessons that apply as review rules:**
  - check pending compatibility disclosures as a union;
  - request-path work runs per call;
  - keep fallible document preparation outside encryption guards;
  - system encryption map discovery must fail closed;
  - avoid identity-map stale snapshots.

## Verified by hand

- H1: `tenants.ts:59-71`, `requireWriteDek` `:585-605`, `kms.ts:192-204`, and the old code via `git show 9fcaa88bfc^`.
- H2: `grep createKmsService()` over the source, `integrations/di.ts:29-31`, `credentials-service.ts:436-462`.
- H6: `apiKeyService.ts:48-75`; #11768 is open in `merge-queue`.
- H9: `client.ts:253-283`; the getter-gate allowlist `encryption-key-getter-callers.test.ts:15-17`.
