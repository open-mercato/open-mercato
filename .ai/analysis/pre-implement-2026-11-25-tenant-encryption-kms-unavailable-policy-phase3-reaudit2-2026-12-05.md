# Pre-implementation re-audit — Phase 3 of the KMS-unavailable policy (PR #11796), verified

- **Spec:** `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` at PR head `1312220295` (D53–D70, Steps 3a–3d).
- **Code:** `main` `7c7b30f24f` (contains #11616 and #11768). #11793 (the D53 hotfix) is still open.
- **Method:** each proposed fix was checked a second time against the code before it was recommended. The Vault response shapes were checked on a real Vault 2.2.2 dev container.

- **Resolution:** all findings are written into the spec on this PR: R1/R1b → D71, R2 → D72, R3 → D73, R5 → D67 wording, R6 → Architecture, R7 → D55 revised (accepted by maintainer kmrosiek), L1 → D70, L2 → compliance note, L3 → D74, L4 → P3 evidence column.
## Verdict: CONDITIONAL

3a can start as written. 3b needs R7 first. 3c needs R1, R2 and R7, and #11793 merged.

## Changed by verification (compared with the first version of this report)

- **R1: same defect, different effect.** For entity reads, other processes answer **503** for up to 15 min; they show ciphertext only inside `runWithSealedReadsKept`. The fix also had to change: `TenantDek` has no field that names its source, so "a list without a Vault key" cannot be detected.
- **R4 (pass the process KMS to the MCP session callers) is withdrawn.** It is replaced by R7: with default settings the DI `kmsService` is built per request, so passing it changes nothing.
- **L1 was wrong.** There are three Compose copies, as D70 says; the problem is which one D70 cites.

## High

### R1. Read-key lists for tenants without a Vault key are kept for 15 min (3c.3)

**Code:**
- `getOtherReadDeks` (`tenantDataEncryptionService.ts:747-771`) keeps a read-key list for 15 min (`DEK_CACHE_TTL_MS`). It keeps it only for `VAULT_RECOVERY_COOLDOWN_MS` (30 s) when the list is empty.
- Today, for a tenant without a Vault key, the current key is the derived key. "Others" is then empty, so the list is re-read every 30 s.
- 3c.3 drops the live lookup of the current key on reads. The current key becomes `null`, "others" becomes `[derived]`, and that list is kept for 15 min.

**Effect:**
- After the upgrade, the first encrypted write creates the tenant's Vault key in one process. Other processes cannot open the new rows for up to 15 min.
- Other processes are common even on one host:
  - queue workers are separate `node` processes (`queue-worker-supervisor.ts`);
  - the full-app Compose setup runs an MCP sidecar;
  - replicas.
- On those processes `assertSealedReadAllowed` → `isReadKeyUnavailable` answers **503** with `Retry-After` 30 s. The client's retry keeps failing for up to 15 min, while Vault is healthy.

**R1b, the same code path:** the entity decrypt returns early when there is no current key (`if (!dek) … keepStored()`, `:1291-1295`) and never tries the other read keys. If 3c.3 is implemented literally on that shape, every read of derived-sealed data for a tenant without a Vault key answers 503.

**Fix (verified):**
- 3c.3: "a read-key list fetched while no current key is in hand expires after `VAULT_RECOVERY_COOLDOWN_MS`, like an empty list". This sends the same Vault requests as today: one per tenant per 30 s per process. It needs no key-source field. D57 still holds.
- 3c.3: "with no current key, the entity decrypt (and `getReadDeks`) tries the read keys from `getTenantReadDeks`; it never returns early".
- Risks, Rolling deploy (L481): old replicas keep the derived key in the legacy cache for up to 15 min. During that time they write with it and cannot read the new rows.
- Edge Cases: a key created in another process becomes readable after at most one cooldown.

**Tests:**
- Two services with `isolatedKeyCache`: A creates the key and writes; B reads at least one cooldown later and decrypts the row.
- A cold process, a derived-only tenant and a healthy Vault: a detail `GET` decrypts.
- Live, in P3-S9: the row is written through a worker and read through the web process.

### R7 (new). D55 does not hold with default settings

**Code:**
- With `OM_PROCESS_CONTAINER_ROOT` and `OM_BOOTSTRAP_CACHE` off (the default), `bootstrap()` runs per request (`container.ts:58-72`, `:690+`).
- `bootstrap.ts:241` calls `createKmsService()`, which has no memo (`kms.ts:491`).
- So the DI `kmsService` is a new Vault client per request, with an empty key cache and a closed breaker.
- Only `TenantDataEncryptionService`'s maps are process-wide (`:454-457`). The spec says this itself at L179.

**Effect:**
- D55 and 3b.2 ("pass the process `kmsService`") do not deliver the D55 promise. A credentials, OAuth or MCP-session save during an outage still makes a live Vault call and answers 503, although the process holds the tenant's key in the service's maps.
- The planned test ("one instance, asserted") would pass and hide this.

**Fix (verified feasible):**
- The three raw writers take their write key from the DI `tenantEncryptionService`, via `requireWriteDek(tenantId, { secret: true })`, which uses the process-wide strict map:
  - the credentials service: it already receives the service, or resolves it with `resolveTenantEncryptionService(em)`. Its internal parameter type is widened from `EncryptionMapCacheInvalidator`.
  - the OAuth write memo: `grant-service` already receives `encryptionService`;
  - `encryptSessionSecret`: its three callers have a container: `chat/route.ts:299`, `session-key/route.ts:45`, `openCodeAgentRunner.ts:263`.
- `secret: true` never yields plaintext. The KMS stays for read keys and for callers outside the container.

**Tests:** build a new `KmsService` for each simulated request, as the default runtime does.

**Note:** this changes the mechanism of D55, not its goal, so D55 must be reworded.

## Medium

- **R2. The in-repo service cannot get a classified Vault answer.** Confirmed:
  - `readVault` and `strictKey` are private (`client.ts:253,332`);
  - `strict` is fixed per instance;
  - `HashicorpVaultKmsService` extends the non-strict client.
  - A second strict client would have its own cache and breaker.

  **Fix:** add `VaultKmsClient.resolveTenantWriteDek(tenantId, { createIfMissing })` in `@open-mercato/kms-driver-vault`. It answers from the shared cache, makes no live call while the breaker is open, creates only after `absent`, and throws `VaultKmsError` otherwise. It is ADDITIVE; list it among the contract surfaces. `HashicorpVaultKmsService` inherits it, and that already changes write selection, so it lands in **3c**, not 3a.
- **R3. A deleted or destroyed key is read as `absent`.** Confirmed on Vault 2.2.2:
  - a missing secret answers 404 `{"errors":[]}`;
  - a soft-deleted or destroyed secret answers 404 with `data.metadata.deletion_time` / `destroyed:true`, `warnings:null`, and no `errors`;
  - a CAS:0 write over it answers 400 `check-and-set parameter did not match` (a conflict, then a re-read, then `null`), so each write costs three requests and fails with a misleading log;
  - the `no handler for route` and KV v2 path-warning bodies match 3a exactly.

  **Fix:** a 404 that carries `data.metadata` is failed with a new code `key_deleted`. It never creates a key, logs a reason that points to `vault kv undelete`, and does not open the breaker (one tenant's key, not an outage). Record the fixture and add a fake-Vault mode.
- **R5. D67 never applies as worded.** Every rotation service sets `strictProvider` (`entities/cli.ts:694`, `auth/cli.ts:262`), so "strictProvider services keep their own rules" excludes all of them. **Fix:** "rotations with pinned #9334 providers (`providers` set) keep their rules; the stock CLI path provisions".
- **R6. Architecture contradicts 3a.** L373–383, D21 (L76), the rationale table (L280) and the Changelog (L922) say `bad-route`, use anchors from before #11514, and omit 429. **Fix:** spell it `bad_route` and point to 3a.

## Low

- **L1.** D70 cites the root `docker-compose.fullapp.yml`, which is a byte-equal copy of the canonical `starters/docker/compose.fullapp.yml` (`root-compose-backcompat.test.mjs`). Cite the canonical file. "Three copies" is correct.
- **L2.** The re-audit report behind D65–D70 is in neither the PR nor the local artifacts. Commit it, or drop the reference to it.
- **L3.** Say that `probe()` stays as it is. It feeds the driver's readiness check (`kms-driver.ts:634,748`), and the breaker barely matters under a driver (3a.2).
- **L4.** Tailor the Evidence column of the P3-S table per row.

## Earlier findings resolved

H1–H9 and M1–M14 of the first Phase 3 audit are written in. There are two exceptions:
- H2 is answered by D55, which R7 shows does not work with default settings;
- H4 is answered by D57, but R1 is a gap next to it.
