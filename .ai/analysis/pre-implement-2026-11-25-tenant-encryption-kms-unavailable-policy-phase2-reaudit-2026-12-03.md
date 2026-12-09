# 🔍 Pre-implementation re-audit: Tenant data encryption when the KMS is unavailable — Phase 2 (revision D32–D36)

**Readiness: no-go.** The revision resolves the four blockers of the earlier Phase 2 audit on paper, but each fix has a gap in the code. Implemented as written, four parts still ship behaviour the spec forbids:
- hybrid-list custom fields still return ciphertext with 200 under a selected driver (D32 does not reach the catch that swallows the error);
- the onboarding start route reveals which e-mail addresses have accounts during a key outage (D34 misses it);
- monorepo `yarn setup` (the D26 exit gate) still starts the server without a key (D33 puts the fill in `dev.mjs`, but `yarn setup` runs `init` from `packages/starter` first);
- the contributor path in `CONTRIBUTING.md` (`cp .env.example` → `yarn dev:greenfield`) exits 78, because greenfield runs `init --reinstall` and D36 refuses to fill a key there.

Each fix is a spec edit. Two of them need an owner decision first (D36 and rotation).

Spec: `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` · PR #11602 at `b47aa5a207` (stacked on #11582 head `351ac90fbe`, both open) · audited 2026-12-03.
- **Rules applied:** `BACKWARD_COMPATIBILITY.md` (§1–14 and the dated entries), spec template, root and `packages/shared` `AGENTS.md`, `.ai/qa/AGENTS.md`.
- **Scope:** Phase 2 only, mainly the D27–D36 revision.

## Earlier audits

`pre-implement-…-phase2-2026-12-03.md` (no-go). The revision resolved these:
- **Resolved:** I2 (Step 13 ordering), I3 (test oracles), I4 (jest key variable), I5 (three write gates), I6 (CrudForm section routes), I7 (D28 names staff login), I8 (AST gate; the counts were confirmed: 31 files, 25 already contain `tenantId:`), I10 (D31 details), I11 (`check` field), I12 (status line), BC warnings 3 and 4, and the D30 budget fix (byte sizes confirmed).
- **Resolved only in part:**
  - **Blocker 1 (D27):** see C1 below.
  - **Blocker 2 (D31):** see C3 below.
  - **Blocker 3 (signup):** see C2 below.
  - **Blocker 4 (`getDek` bridge):** see I2 below.
  - **Decision 4 (reinstall):** see C4 below.
  - **BC warning 1 (replacement service):** see I3 below.
  - **I9 (Step 8 test basis):** see I8 below.
- **Still open (nice-to-have):** `queue-job-inspector` is refused only when there is an actor tenant.

## ⛔ Blocking before implementation

1. **C1 — D32 does not reach hybrid-list custom fields** (Critical).
   - `decryptIndexDocCustomFields` catches every error per key and only sets `status.readKeyAvailable = false` (`packages/shared/src/lib/encryption/indexDoc.ts:41-48`).
   - The rethrow that D32 adds at `query_index/lib/engine.ts:1595-1606` never sees the error. Hybrid lists keep answering 200 with ciphertext, and the Step 13 "503, never ciphertext" test fails.
   - **Fix:** rethrow `EncryptionUnavailableError` inside `indexDoc.ts:46-48`. Decide what its other callers do with it: search `presenter-enricher.ts:441`, `reindexer.ts:690`, `indexer.ts:490`.
   - Related swallowing catches: the relation deep-decrypt (`subscriber.ts:539`) and the `secretStorage.ts:116-121` read resolver. List them, or say they are kept.
2. **C2 — D34 misses the onboarding start route** (Critical, account enumeration).
   - `onboarding/api/post/onboarding.ts:139-191`:
     - an existing user gets a notice and 202;
     - a new e-mail writes `onboarding_request`, a system-scoped map (`onboarding/encryption.ts`). Under `reject` with no system key, that write fails and the catch at `:269` answers 500.
   - D34's list of checked routes leaves it out.
   - **Fix:** pre-check the write key of the system key id before `:139`, give every e-mail the same answer, and add a unit test and an Integration Coverage row.
3. **C3 — D33's fill does not cover monorepo `yarn setup`** (Critical, the D26 exit gate fails).
   - `yarn setup` is `packages/starter/bin/om-start.mjs up`.
     - It runs its own preflight and copies the empty key into `ctx.env` (`packages/starter/src/steps.mjs:725-730`).
     - It then runs migrate and init.
     - Then it starts `dev.mjs` with that environment (`starter/src/cli.mjs:295,301`).
   - Two things then keep the key out:
     - `settingsFor` lets the environment win over the file (`scripts/dev-encryption-preflight.mjs:37`), so the inherited `''` hides the key that `init` wrote.
     - The database is no longer empty, so the launcher does not fill a key either.
   - There is also a contradiction: the spec says the launcher calls the helper "before `guardDatabaseMutation`, using the preflight's `empty` status", but that status is computed inside the guard (`dev.mjs:1009-1013`), and `:1014` assigns the empty value again.
   - **Fix:** one shared helper, called:
     - by the starter before `db:migrate`;
     - by `dev.mjs` inside the guard, after the probe, updating `process.env`, `env` and `settings`;
     - by `init`.
   - Also: a key in the file beats an inherited empty string. The launcher's `empty` check (no rows) and init's `no tenant` check should be the same check. Test both the monorepo and the standalone `yarn setup`.
4. **C4 — D36 breaks the documented contributor path** (Critical, contradicts D26; needs a decision).
   - `CONTRIBUTING.md:35-38` says `cp apps/mercato/.env.example apps/mercato/.env` → `yarn dev:greenfield`, and greenfield runs `initialize -- --reinstall` (`scripts/dev.mjs:2871,2882`). The same applies to `setup --reinstall` on a fresh database.
   - With D36 these paths exit 78.
   - D36's premise also fails: the lookup-hash risk does not exist on reinstall, because reinstall drops every table.
   - → Decision 1.

## ⚠️ Decisions for the spec owner

1. **Reinstall with an empty key (replaces D36).**
   - *Recommended:* reinstall fills the key under D31's environment conditions (not production, no Vault, no driver, no derived fallback), after the confirmation and before the drop. Any key it fills applies to a database that is about to be emptied.
   - *Alternative:* the launcher fills on greenfield when the preflight says `empty`, and `init --reinstall` keeps exit 78. `CONTRIBUTING.md` must then change.
2. **Rotation and D32 wrapping** (Important).
   - The rotation providers throw a plain `Error('[internal] ROTATION_*')` (`enterprise …/rotation-verification/keys.ts:24-35`, `vault-provider.ts:82-94`). Callers match on the message, not on a code or a cause (`coordinator.ts:337`, `runtime.ts:155`). D32's "inspect the cause" does not apply to them. Wrapping, and Step 4's "a throw means no key", turn `ROTATION_COVERAGE_UNSUPPORTED` into `ROTATION_FAILED`.
   - A service built with an explicit `opts.kms` (`entities/cli.ts:690`) also counts as the implicit profile, so under `plaintext` a rotation could write plaintext.
   - *Recommended:* for an explicit `opts.kms`, never wrap, keep the message, and always reject (never write plaintext).
3. **Replacement services: bridge or waiver** (Important, BC §9).
   - `BACKWARD_COMPATIBILITY.md:228` and the dated `2026-12-03 — #11582` entry show that requiring new methods on a replacement `tenantEncryptionService` needed a waiver from a named maintainer. Phase 2 plans a BC entry but no waiver.
   - The spec says "a fallback would store plaintext". That is not necessarily so: a fallback that fails closed and goes through `getWriteDek` would work, and `runWithPinnedWriteDek` is module-level `AsyncLocalStorage`.
   - *Choose:* a fail-closed bridge, or plan a named waiver like the #11582 one.

## 🔍 Gaps (Important)

- **I1 — `getTenantReadDeks` listing:** D32 says its throws are wrapped. Proposed Solution 2 (`:150`) says the listing stays caught (`tenantDataEncryptionService.ts:475-489`). Under a driver, that catch returns ciphertext for values sealed under an older key, which D27 forbids. Pick one.
- **I2 — D35 bridge is not symmetric:**
  - It reaches `getCurrentReadDek` (custom-field reads), but not `getWriteDek` (custom-field writes, `customFieldValues.ts:97`). An override would then write with the legacy key and read with its own key.
  - Step 5 says `resolveWriteDecision` probes with `getWriteDek`, while D35 says it calls the override. Reconcile the two.
  - The test at `write-and-read-key-resolvers.test.ts:236-243` needs `requireWriteDek` to replace the `getDek` call at `:395`, not run before it.
  - The spec does not say whether an override's throw is wrapped.
- **I3 — Step 5 probe is not cache-only until Step 13.** Once the gate at `subscriber.ts:290` is removed, every update flush for a cold tenant during a Vault-only outage waits for a Vault timeout. Make the probe cache-only in Step 4.
- **I4 — `requireWriteDek` with encryption off:** the null cases (`:330`) leave out the encryption toggle being off. Signup calls it directly, so a literal implementation blocks signup on installs with encryption off. Add signup tests for the toggle off and for `plaintext`.
- **I5 — selected-driver read residual on public auth routes:** only existing accounts decrypt, so only they throw during a driver outage:
  - staff login: 500 vs 401;
  - portal login: 500 vs 401;
  - staff reset: 500 vs 200 (`reset.ts:60` → `authService.ts:213`).

  D34's "staff reset is fine" holds only for writes. Either document it as a residual that occurs only with a selected driver, or pre-check the read key when the tenant is known.
- **I6 — `isEnabled()` gate has no defined scope:**
  - read-side callers outside the allowlist: `encrypted-sort.ts:62`, `actionLogService.ts:741`, `tenantDataEncryptionService.ts:668,685`;
  - the `isEnabled?.()` form escapes the pattern (`indexDoc.ts:67,95`, `vector-index.service.ts:257`).

  Define the gate by a file list or an AST rule, and allowlist the read-side callers with a reason each.
- **I7 — Step 10 Vault preflight:**
  - `sys/health` answers 429/472/473 on standby nodes, so an HA Vault exits 78 unless the request passes `standbyok` / `perfstandbyok`.
  - `capabilities-self` needs concrete `VAULT_KV_PATH`/`tenant_key_<probe>` paths.
- **I8 — Step 8 test basis:**
  - `encrypted-custom-fields.pg.test.ts` uses a stub KMS, not fake Vault; `fallback-key-recovery.pg.test.ts` already wires fake Vault.
  - The `test:pg-integration` regex in `packages/core/package.json` does not match the proposed `auth`, `customer_accounts` and `directory` `.pg` test names.
- **I9 — template sync:** the new helper needs a create-app template copy and a `template-sync.ts` entry. The starter's own copies are not under template sync.

## 💥 Backward compatibility

- **Unchanged:** event IDs, spot IDs, route URLs, schema, ACL, notifications and generated files.
- **Already disclosed:** the 503s, the init exit codes, the `.env` write and the `VaultKmsErrorCode` widening (Phase 3, additive).
- **Open:** the replacement-service requirement (Decision 3). It is a break of a STABLE §9 surface: it needs a bridge, or a waiver signed by a named maintainer with an `UPGRADE_NOTES.md` anchor, as #11582 had.

## Nice-to-have

- `derived-route-host.ts` `errorResponse` has to become async to translate. `translateCrudErrorBody` is importable from `../errors`. Forwarding headers is new work in both `CrudHttpError` and the factory (`errors.ts:5-17`, `factory.ts:705-709`); keep the private cache headers when merging.
- Signup: use `runWithPinnedWriteDek` rather than a bare pre-check.
- `agents:check-budget --update-baseline` only updates keys that already exist, so add `packages/shared` by hand.
- Use the `isTenantDataEncryptionEnabled` parser. Check that `OM_KMS_DRIVER` is undefined, not blank. `ensureEnvLoaded` needs a flag saying which file it loaded; in the monorepo that file is `apps/mercato/.env`.
- Line references have drifted:
  - Proposed Solution 2: 856→907, 333→371, 432-447→475-489;
  - `customFieldValues`: 132-142→158-168, 199-206→226-235, 70→75;
  - `indexDoc`: 64→67;
  - `secretStorage`: 106→116;
  - `kms.ts`: 506→356;
  - CLI gates: `auth/cli.ts` 276/378, `entities/cli.ts` 692/884/1478/1581;
  - bootstrap: 277-280;
  - `ensureEnvLoaded`: 398.
- `factory.ts:678-685` is `classifyCrudError`, not the 500 path.

## Verified correct (sample)

- **Encryption core:** the driver throw and its always-healthy status (`kms-driver.ts:321-345`); the implicit Vault, derived, fallback and no-op services return `null`; the query-engine catch lines; ORM reads, `findWithDecryption` and custom-field reads reach `getDek` or `getCurrentReadDek`; the D35 cites and the prototype check; the `subscriber.ts:325-371` re-seal; the Step 13 ordering rationale.
- **Routes:** D28 (`routeError.ts:38-45` only logs, `login.ts:141` is the only caller); the signup flow (`tenantId` is known at `:81` before `findByEmail` at `:122`, and the hash lookup needs no DEK); `invitations/accept` is token-gated; the Step 6 write gates; the CLI allowlist.
- **Init and launchers:** `dev.mjs:1000-1016`; `@next/env` sets only undefined variables; the create-app template copies are identical; compose and Railway paths have a key; the reinstall check can run before the drop; the table is named `tenants`; `probe` uses `lookup-self`; `HashicorpVaultKmsService` extends `VaultKmsClient`; bootstrap `240-241` / `382-383`.

## 📋 Remediation plan

1. Take Decisions 1–3. Fix C1–C4 and I1–I9 in the spec.
2. Re-audit the revision after #11582 merges and #11602 is retargeted to `main`.

## 🧪 Audit limits

- Read-only, at `b47aa5a207` (code identical to `351ac90fbe`). Three parallel scopes: the encryption core, the routes and auth, and init and the launchers.
- Every Critical was re-checked by hand: `indexDoc.ts:36-50`, `onboarding.ts:135-195,262-275` with `onboarding/encryption.ts`, `starter/src/steps.mjs:725-735` with `cli.mjs:295-301` and `settingsFor`, `CONTRIBUTING.md:35-38` with `dev.mjs:2866-2885`.
- Nothing was run: no tests, no build, no live outage.
- No prompt injection found.
