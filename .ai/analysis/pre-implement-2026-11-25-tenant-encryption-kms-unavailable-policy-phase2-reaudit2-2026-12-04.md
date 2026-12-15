# 🔍 Pre-implementation re-audit 2: Tenant data encryption when the KMS is unavailable — Phase 2 (revision D37–D43)

**Readiness: no-go, one Critical, fixable by a spec edit.** The revision resolves all four Criticals of the 2026-12-03 re-audit. One new Critical remains: in the monorepo, `turbo run initialize` strips the environment, so the D31/D40 key fill inside `mercato init` cannot see a key, Vault or driver that is set only in the environment, and writes a second key that the app never uses. The fix is small (a decision on turbo `passThroughEnv`). Ten Important gaps should be written into the spec in the same edit; none of them needs a new owner decision except I1.

Spec: `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` · PR #11602 at `451edbab6a` · code read at `main` `64991d6651` (#11582 merged) · audited 2026-12-04.
- **Rules applied:** `BACKWARD_COMPATIBILITY.md` (§1–14, Change Records since #11665), spec template, root, `packages/shared`, `packages/core` and `packages/create-app` `AGENTS.md`, `.ai/qa/AGENTS.md`.
- **Scope:** Phase 2 only, mainly D37–D43 and the 2026-12-04 corrections. The implementation PR #11616 (open, head `168b8332f7`) was not reviewed.

## Earlier audits

`pre-implement-…-phase2-reaudit-2026-12-03.md` (no-go, four Critical). Resolved by this revision:
- **C1 (hybrid-list ciphertext):** D37. Resolved in design; the indexer and reindexer anchors are wrong (I3).
- **C2 (onboarding enumeration):** D38. Resolved; `reportError` is new code there (I1).
- **C3 (monorepo `yarn setup`):** D39. Resolved for file-supplied keys; env-supplied configuration is the new Critical C1.
- **C4 (`CONTRIBUTING.md` path):** D40. Resolved.
- **Decisions 1–3:** taken as D40, D41 and D42 (bridge, waiver reversed). D41's scope leaves a gap (I2).
- **I1–I9:** resolved (listing wraps, symmetric D35 bridge, cache-only probe, encryption off, residual documented, AST gate, HA `standbyok`, test basis, template sync). Two have follow-ups: the D43 residual states the wrong status (I1), and the template-sync plan cannot give the helper one source (I6).
- **BC (Decision 3):** resolved by the D42 bridge; no waiver needed. The record location follows #11665 (verified: `BACKWARD_COMPATIBILITY.md:350-352`, `UPGRADE_NOTES.md` → "Compatibility change records").

## ⛔ Blocking before implementation

1. **C1 — `mercato init` in the monorepo cannot see env-supplied encryption configuration** (Critical; a second key, data written under a key the app does not use).
   - Root `initialize`, `reinstall` and `db:migrate` run through `turbo run` (`package.json:43,45,47`; turbo `^2.10.12`, strict env mode by default; `generate` has to opt out with `--env-mode=loose`, `:42`).
   - `turbo.json` passes only `OM_INIT_DEV_AUTOSTART`, `DATABASE_URL`, `APP_URL`, `NEXT_PUBLIC_APP_URL` to `initialize` and `DATABASE_URL`, `OM_TENANT_RLS*` to `db:migrate`; `globalEnv` adds `NODE_ENV` and the enterprise flags. `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, `TENANT_DATA_ENCRYPTION_KEY`, `VAULT_ADDR`, `OM_KMS_DRIVER`, `ALLOW_DERIVED_KMS_FALLBACK`, `TENANT_DATA_ENCRYPTION` and `OM_ENCRYPTION_UNAVAILABLE_POLICY` never reach `init`.
   - Failure: the key (or Vault, or a driver) is set in the shell, CI or the starter's `ctx.env`; `apps/mercato/.env` is a copy of `.env.example`; the database is empty. The starter and launcher see the env key and correctly do not fill. `init` sees an empty key and no Vault, fills a new key into the file and seals the tenant with it. `dev.mjs` `settingsFor` lets the environment win (`scripts/dev-encryption-preflight.mjs:38`), so the server runs with the other key or with Vault. Same for `yarn dev:greenfield` (D40) and root `yarn reinstall`. The Step 10 `init` check and the policy are blind in the same way.
   - D33/D39's premise "every child inherits the key" holds for the dev server, not for turbo tasks. Standalone apps are not affected (`yarn mercato init`, no turbo).
   - **Fix (recommended):** add the encryption variables to the `passThroughEnv` of `initialize`, `reinstall` and `db:migrate` in `turbo.json` (Step 10a), with a test that runs the root `yarn initialize` with a key only in the environment and asserts no fill. *Alternative:* `init` fills only when the launcher or starter signals that it checked the full environment; direct root `yarn initialize` then never fills.

## ✅ Decisions taken (2026-12-04, by maintainer kmrosiek)

- **C1:** option A. `turbo.json` passes the encryption variables (`TENANT_DATA_ENCRYPTION*`, `VAULT_*`, `OM_KMS_*`, `OM_ENCRYPTION_*`, `ALLOW_DERIVED_KMS_FALLBACK`) through `passThroughEnv` for `initialize`, `reinstall` and `db:migrate`, plus a test (root `yarn initialize` with a key only in the environment → no fill) and an `UPGRADE_NOTES.md` sentence. A fresh install is unchanged: Docker, Railway and standalone apps call `mercato init` without turbo.
- **Decision 1:** generic error. Staff reset, portal login, signup and onboarding start send `EncryptionUnavailableError` through `handleAuthRouteError` (or an equivalent that logs and reports) and keep their existing generic error; tests assert that the body has no `code`. D43 then states 500 vs 401/200.
- **Report:** kept local; not committed to the PR branch.

## ⚠️ Decision for the spec owner

1. **Public auth routes answer 503 `ENCRYPTION_UNAVAILABLE`, not the generic error** (Important; contradicts D28, D34, D43).
   - `EncryptionUnavailableError` extends `CrudHttpError`. The dispatcher answers a `CrudHttpError` with its own status and body and calls no `reportError` (`apps/mercato/src/app/api/[...slug]/route.ts:762-773`; only the 500 path reports, `:777`).
   - Staff reset has no catch around `requestPasswordReset` (`auth/api/reset.ts:58-60`); portal login rethrows everything except the hasher-busy error (`customer_accounts/api/login.ts`, `findByEmail` outside it). Under a selected driver an existing account therefore gets 503 `ENCRYPTION_UNAVAILABLE` where an unknown one gets 401 or 200. That is the enumeration D43 accepts, and it also announces the key outage, which D28 forbids, and nothing is reported. Only staff login maps to 500 (`handleAuthRouteError` runs first).
   - Customer signup has no catch either (`signup.ts:112-234`). Implemented as written, every e-mail gets the dispatcher's 503 with `code`. The answer is uniform, but it is not D28's generic error, nothing is reported, and the Integration Coverage row ("same status and body") would pass on it.
   - *Recommended:* the public auth routes (staff reset, portal login, signup, onboarding start) send `EncryptionUnavailableError` through `handleAuthRouteError` (or an equivalent that logs and reports), so the answer is the route's existing generic error. Define that status and body per route, and have the tests assert that the body has no `code`. D43 then reads "500 vs 401/200", which is true. *Alternative:* keep 503 as the residual, and amend D28 and D43 to say so.

## 🔍 Gaps (Important)

- **I2 — D41 does not cover the OSS rotate CLIs.** `auth/cli.ts:262` (`rotate-encryption-key`) and `entities/cli.ts:691` without providers build a normal service, check `isEnabled()` once at the start, and then for each row: `encryptEntityPayload`, then UPDATE when the result differs from the stored value (`auth/cli.ts:378-387`, `entities/cli.ts:889-905`). Under `plaintext`, a key that disappears mid-run overwrites ciphertext with plaintext. Today's code already does this, and the Edge Cases row puts "ops services" under the policy, but Migration & BC promises "rotation services never writing plaintext (D41)". Set `strictProvider: true` on every rotate path, or have them refuse under `plaintext`; at minimum, correct the promise.
- **I3 — D37 anchors.** `query_index/lib/indexer.ts:490` has no catch: after D37 the rethrow fails the indexer job. Step 13 must add that catch. The reindexer (`reindexer.ts:690`) and the rebuild CLI (`cli.ts:226`) are caught one level down in `query_index/lib/batch.ts:346`, which already sets `guardCiphertext = true` and calls `recordIndexerError` but not `reportError`. Put the D37 handling there.
- **I4 — the launcher fill also runs after the app has started.** `guardDatabaseMutation` also fires for `mcp:ensure-api-key` (`dev.mjs:2402`, from the MCP lifecycle at `:2644`) and for recovery `db:migrate` (`:441`, `:1529`), after the server, workers and scheduler were spawned. Limit the fill to guard calls made before launch. Also: `dev:app` (no guard) and `OM_DEV_AUTO_MIGRATE=0` (`:234`) skip the launcher fill; say whether that is intended.
- **I5 — the empty-database check needs its edge cases.** The preflight reaches `pg` only through `@open-mercato/cli` in a child process, and its `empty` status means "no rows" or `3D000` (`dev-encryption-preflight.mjs:239-253`), not a tenant check. Define the helper's answer when the database does not exist yet (`init` creates it, `mercato.ts:1324-1331`), when it is unreachable, and when `@open-mercato/cli` is not installed. Recommended: fill only on a positive "no tenant" or "database does not exist" answer; any other answer means no fill.
- **I6 — "one source" for the helper is not achievable.** `packages/cli` is TypeScript and cannot import `scripts/*.mjs`. The precedent is a mirror (`cli/src/lib/env-example.ts` ↔ `scripts/dev-env-file.mjs`). That gives four copies (`scripts/`, the create-app template, `starter/src/`, `cli/src/lib`). `template-sync.ts` covers only the template copy, and the preflight copies are kept identical by tests (`starter/__tests__/encryption-preflight.test.mjs:247`, `database-write-guard.test.mjs:65`). Name all four copies and the parity test for each.
- **I7 — the D26 gate "through `yarn dev`" has no init.** Plain `yarn dev` (`runStandardDev`, `dev.mjs:2833-2847`, and standalone non-setup) only runs a best-effort migrate, so there is no tenant or user for a "first create through HTTP". `applyPendingMigrationsBestEffort` catches only `EncryptionCompatibilityError` (`:2748`), so any other helper error aborts `yarn dev`. Drop `yarn dev` from the gate, or test it after `yarn setup`; make the helper never throw on the `yarn dev` path.
- **I8 — Step 13 gate condition.** Step 13 says a gate keeps `isEnabled()` "when `typeof service.getReadDeks !== 'function'`". The superseded note (Proposed Solution 2) says gates use `canResolveServiceReadDeks` (`serviceKeys.ts:20-22`; already used at `query_index/lib/engine.ts:2476`), which is true for a `getDek`-only replacement. State one condition.
- **I9 — catches outside D37's list that answer 200 with wrong data.** They return no ciphertext, but under a throwing driver they silently change the result:
  - `customers/api/people/route.ts:258,280` and `companies/route.ts:279,304`: the exclusion lookup fails, logs "falling back to base result set", and the list comes back unfiltered;
  - `staff/api/timesheets/tasks/route.ts:205-214`: the support filter matches nothing;
  - `customers/ai-tools/_citations.ts:81`: empty map.

  Add them to D37 (rethrow `EncryptionUnavailableError`), or list them as kept with a reason. The degrade-only catches (names become null) can stay; list them as kept.
- **I10 — D31's documentation list is incomplete.** Not listed:
  - `installation/standalone.mdx:130,255,381`, `installation/docker.mdx:38`, `installation/vps.mdx:40`;
  - `setup.mdx:356,590` (only `:83` is listed), `monorepo.mdx:110,257,484`;
  - `docker/README.md:152`, `create-app/README.md:111,258,281,291,297`, `create-app/src/index.ts:721`;
  - template compose header comments (`fullapp.dev.yml:2`, `fullapp.yml:17`);
  - `templates.test.ts:1184-1304` (asserts the next-steps lines) and `scripts/test-create-app-integration.ts:323`.

  Re-grep `cp .env.example` at implementation time.

## 💥 Backward compatibility

- **Unchanged:** event IDs, spot IDs, route URLs, schema, ACL, notification IDs, AI IDs, CLI command names, generated files.
- **Disclosed and correct:** the 503s, the throwing methods, the `init` exit 78, the `.env` write (D31, D40), the `strictProvider` constructor option (ADDITIVE), the D42 bridge for replacement services (no waiver needed; matches #11582's promise in `UPGRADE_NOTES.md:20`), the D43 residual.
- **To correct:** the D43 record states 500 where the code answers 503 (Decision 1); the "rotation never writes plaintext" promise (I2); the `turbo.json` change is not a contract surface, but it changes which variables reach `init` and should be named in the `UPGRADE_NOTES.md` operator note (C1).

## Nice-to-have

- The Step 6 AST gate must tell encryption services from other receivers: Playwright `Locator.isEnabled()` in `core/src/helpers/integration/salesUi.ts` and `configs/services/upgradeActionsService.ts:13` also match.
- `actionLogService` is cited twice (Step 13 moves `:739`, Step 6 classifies `:741`); there is one site, now `:827`.
- `customFieldValues.ts:57` (`resolveTenantEncryptionService` fallback) is one more construction site; it stays non-strict and needs a D32 test.
- Onboarding start (D38): say whether the route hard-codes `keyScope: 'system'` or reads it from the map before calling `resolveEncryptionKeyId`.
- `dev-ephemeral.ts:1208-1212` runs `initialize -- --reinstall`: under D40 its fill would write into the developer's real `apps/mercato/.env`. Exclude it or point it at the ephemeral env.
- The starter keeps the key in root `.env` and copies it into the app `.env` only when it creates that file (`env-setup.mjs:96,113-123`); an empty `KEY=` in the app file then overrides the root key in `settingsFor`. Cover that case in the D39 precedence rule.
- The "key line present" check must use the generator's rule (`dev-env-file.mjs:19`, blank `KEY=` only); a `KEY=""` line is not matched.
- `push_notifications/api/deliveries/[id]/route.ts:95-97` maps `CrudHttpError` itself and drops `Retry-After` (D29 limitation; list it).
- Undo audit attribution is `log.tenantId ?? ctx.auth?.tenantId` (`command-bus.ts:947`); D11 covers execute only. Say whether undo follows.
- Integration Coverage: "staff login and portal login during outage work" holds only for the implicit profile; name it. A `*.integration.test.ts` name under `customer_accounts` already matches `test:pg-integration`, so only `auth` and `directory` need the regex change.
- Persistent `customer_accounts.user.created` subscribers (`autoLinkCrm`, `notifyStaffOnSignup`) run outside the signup pin and fail after the 202 under `reject` during an outage; document it.
- Line drift: `ensureEnvLoaded` `mercato.ts:404-460` (env path `:419`); reinstall `ensureEnvLoaded` `:1224`, npm-queue guard `:1225-1228`, drop log `:1229`; `settingsFor` `:38`; `getDek` on the encrypt path `:404`, in `decryptEntityPayload` `:926`; `listOtherReadDeks` `:485-497`; query-engine catches `shared/lib/query/engine.ts:1600-1605`, `query_index/lib/engine.ts:1587-1591`; `secretStorage.ts` gates `:94`/`:119`; `customFieldValues.ts:90`; `entities/cli.ts` `:691`/`:1480`; factory `logCrudAccess` `:1088`, call sites `:2115,2308,2557`; DATABASE_UNAVAILABLE `factory.ts:762-775`.

## Verified correct (sample)

- **Encryption core:** `strictProvider` is workable (inline options at `tenantDataEncryptionService.ts:310-317`; every listed construction site exists; `rotateCustomEntityDocuments` builds no service); rotation providers throw `[internal] ROTATION_*` and are classified by message (`coordinator.ts:337`, `runtime.ts:155`); the subscriber calls only `isEnabled`, `encryptEntityPayload` and `decryptEntityPayload`, so the D42 bridge items are all new code with no missing method; the D37 listed catches exist; the query-engine catches swallow today; the Step 13a gap is real (`kms-driver.ts:364-368` always defines `getCachedTenantDek`; `isCurrentKeyInHand` `credentials-service.ts:239-242`) and no other wrapper needs the flag; every encryption `isEnabled()` site is on a spec list.
- **Routes and commands:** signup and onboarding flows as described (tenant before lookup; the existing-email branch writes nothing encrypted); `resolveEncryptionKeyId` is exported and a `system:` pin does not conflict with Proposed Solution 7 (pins are keyed by key id); the D34 exclusions and D28's single caller; 14 `logCrudAccess` call sites in 11 files; the `auth: null` list (40 = 9 + 31, plus 8 allowlisted files and 4 comment hits); command-bus anchors; `CrudHttpError` has no `headers` today; `fake-vault.ts` (`up`/`hang`) and `fallback-key-recovery.pg.test.ts`.
- **Init and launchers:** starter subcommands (only `up` runs `initialize`, never `--reinstall`); the D40 entry points; byte-identical template and starter preflight copies; generators in both places; both `.env.example` files ship the key empty and `OM_KMS_DRIVER`/`VAULT_ADDR` commented out; table `tenants`; #11659 on `main` (blank `OM_KMS_DRIVER` throws, `kms-driver.ts:266-282`); the lookup-hash premise (`aes.ts:210-221`, pepper empty in both examples); `VaultKmsClient`, `probe()`, private `readVault`, `prepareKmsDriverFromAppRoot`, `KmsDriverError`; no reinstall confirmation prompt.

## 📋 Remediation plan

1. Decide C1 (recommended: `passThroughEnv`) and Decision 1 (recommended: generic error through `handleAuthRouteError`).
2. Write C1, I1–I10 into the spec; correct D41's promise (I2) and D43's status (Decision 1).
3. Check #11616 against D42 (reversed), C1, Decision 1, I2 and I3, since it was built before this revision.
4. No further full re-audit is needed if the edits stay within these findings; a short check of the changed paragraphs is enough.

## 🧪 Audit limits

- Read-only, at `main` `64991d6651` (spec at PR head `451edbab6a`). Three parallel scopes: the encryption core, the routes and auth, and init and the launchers.
- Re-checked by hand: `turbo.json` `initialize`/`db:migrate` `passThroughEnv` and `package.json:42-47` (C1); `reset.ts:33-60`, portal `login.ts` catches and the dispatcher `route.ts:755-785` (Decision 1); `indexer.ts:480-500` and `batch.ts:335-355` (I3); `auth/cli.ts:255-262,370-392` (I2); `BACKWARD_COMPATIBILITY.md` Change Records and `UPGRADE_NOTES.md:20`.
- Nothing was run: no tests, no build, no live outage, no turbo run.
- No prompt injection found.
