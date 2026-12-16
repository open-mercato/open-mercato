# 🔍 Pre-implementation analysis: Tenant data encryption when the KMS is unavailable — Phase 2

**Readiness: no-go.** If implementation started now, four parts of Phase 2 would ship behaviour the spec itself forbids:
- reads under a selected KMS driver answer 500, or 200 with ciphertext, instead of the promised 503 (D27);
- the first `yarn setup` / `yarn dev` after a copied `.env.example` still runs without a key, so the D26 exit gate fails (D31);
- customer signup becomes an account-existence oracle during a key outage;
- Step 13 removes the `getDek()` subclass override that #11582 restored on purpose.

Every blocker is a spec edit. Three of them need an owner decision first (listed below).

Spec: `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` · spec PR #11602 at `8b94cdd33a` (stacked on #11582) · audited 2026-12-03.
- **Code baseline:** #11582 head `351ac90fbe`, which contains current `main` with #11514.
- **Rules applied:** `BACKWARD_COMPATIBILITY.md`; template `.ai/skills/om-spec-writing/references/spec-template.md`.
- **Scope:** Phase 2 only. Phase 1 is on #11582. Phase 3 was not audited.

## Earlier audits

- **2026-12-03 Phase 2 readiness audit (no-go, not saved as a file).** Its outcomes are recorded in the spec and resolved by this PR:
  - the four open decisions are now D28–D31;
  - the re-grounding on #11514 is done;
  - D27 is added.
  This audit finds new defects *in* D27, D28 and D31 (below).
- **The 2026-11-30 audit and the Phase 1 audits.** No reopened item. Their Phase 1 fixes hold at `351ac90fbe`.

## ⛔ Blocking before implementation

1. **D27 has no implementation path** (Critical, codebase mis-description). A selected driver throws `TenantDataEncryptionError(KMS_UNAVAILABLE)` (`kms-driver.ts:337-345,375-377`). Nothing converts it on reads:
   - ORM `onLoad`/`afterFind`, `findWithDecryption` and custom-field reads let it escape. The factory's `handleError` answers **500 `INTERNAL_ERROR`** (`crud/factory.ts:678-685`).
   - Both query engines catch it and return the row **as stored, with 200** (`shared/lib/query/engine.ts:1593-1598`; `query_index/lib/engine.ts:1581-1586,1595-1606`).
   - No step owns the conversion, and no test covers a driver outage on reads. → Decision 1.
2. **D31's key never reaches the dev server** (Critical, the D26 exit gate fails).
   - `scripts/dev.mjs` `guardDatabaseMutation` runs before `initialize` and copies the parsed `.env`, including `TENANT_DATA_ENCRYPTION_FALLBACK_KEY=''`, into its own `process.env` (`dev.mjs:1014`; `settingsFor` in `dev-encryption-preflight.mjs:32-39`).
   - `init` then fills the file, but the server, workers and scheduler that dev.mjs starts inherit the empty string.
   - `@next/env` sets a key only when it is `undefined` in the original env (checked in `@next/env/dist/index.js` `processEnv`), so the filled `.env` is ignored.
   - Result: the motivating path (create-app "own services", `cp .env.example .env` → `yarn setup` / `yarn dev`) runs keyless. Every command answers 503 under `reject` until a restart.
   - The Step 10a test runs inside the `init` process and cannot see this.
   - Fix (no decision needed): do the fill in one shared helper. dev.mjs / setup call it before `guardDatabaseMutation`, using the preflight's `empty` status as the empty-database check; `mercato init` calls it for direct CLI use. Alternatively, have dev.mjs stop propagating empty encryption keys and re-read `.env` after `initialize`. Add an exit-gate test that goes through `yarn setup --no-infra` from a copied `.env.example` and sends the first create through the HTTP server.
3. **Customer signup leaks account existence under `reject`** (Critical, breaks D28's own rationale).
   - `customer_accounts/api/signup.ts:120-170`: an existing e-mail → 202 with no encrypted write.
   - A new e-mail → a `CustomerUser` write (`email` and `display_name` are mapped, `customer_accounts/encryption.ts`) inside `em.transactional`. Its `.catch` rethrows everything except a unique violation (`:174-186`), and the handler has only `try/finally` (`:114,235`).
   - So during an outage an anonymous caller gets 202 for registered addresses and an escaped 503 `ENCRYPTION_UNAVAILABLE` for unregistered ones. Today both answer 202.
   - D28 covers only `handleAuthRouteError` users, and the only one is staff login (`auth/api/login.ts:141`). → Decision 2.
4. **Step 13 drops the `getDek()` override bridge that #11582 shipped** (Critical, mis-describes shipped code; breaks a deprecated contract inside its window).
   - The `getDek` JSDoc (`tenantDataEncryptionService.ts:336-341`) promises that "a subclass override keeps applying" to entity encrypt/decrypt and `getReadDeks`. `:395,434,907` keep that promise, and `write-and-read-key-resolvers.test.ts:209-260` tests it. The spec changelog records it too ("`getDek()` overrides apply again…").
   - Step 13 says `getReadDeks` and `decryptEntityPayload` "neither calls `getDek` directly". Step 4's `requireWriteDek` would bypass the override on writes too. → Decision 3.

## ⚠️ Decisions for the spec owner

1. **Who turns a driver throw on a read into a 503 (D27)?**
   - *Recommended:* the service. The read-key helper wraps a throw from `kms.getTenantDek` / `getTenantReadDeks` as `EncryptionUnavailableError`. Both query engines and the hybrid custom-field catch rethrow it instead of returning the stored value.
   - *Alternative:* the factory and the dispatcher map `TenantDataEncryptionError(KMS_UNAVAILABLE)` to the 503 body. The engines still need the rethrow.
   - *Or:* restate D27 as a known limitation.
   - Trade-off: the service wrap covers custom routes too, but it touches the hot read path. Mapping in the factory leaves custom routes on 500.
   - Add a Step 13 test: under a throwing driver, an ORM detail read, a basic and a hybrid list, a custom-field read and `findWithDecryption` each answer 503 and never ciphertext.
   - Related: staff login decrypts the user (`authService.ts:32,43`), so under a driver outage a cold login answers the D28 generic 500. The Edge case row "Staff login during outage → works" holds only for the implicit profile; qualify it.
2. **What does a public route whose answer depends on account existence return during a key outage?**
   - *Recommended:* extend D28. Signup pre-checks `requireWriteDek(tenantId)` before `findByEmail` and answers the same generic error (with log and `reportError`) for every e-mail.
   - *Alternative:* catch the error and answer the same 202, dropping the signup silently.
   - Add the rule to Step 6 ("a public route whose answer depends on account existence answers identically during a key outage"), a unit test with both e-mails, and an Integration Coverage row. The audit checked staff reset, customer `password/reset-request` and `magic-link/request`: they write no mapped entity. `invitations/accept` is token-gated.
3. **Keep the `getDek()` override bridge through Phase 2?**
   - *Recommended:* keep it. The cache-only helper calls `this.getDek(keyId)` when the method is overridden (`this.getDek !== TenantDataEncryptionService.prototype.getDek`) and the cache-only lookup otherwise; the same applies in `requireWriteDek` / `resolveDekForEncrypt`.
   - Reason: `getDek` is deprecated with "removal no earlier than 0.14.0", and Deprecation Protocol step 3 keeps the old behaviour for the window.
   - *Alternative:* drop override support, with a BC entry, an `UPGRADE_NOTES.md` line, and rewritten override tests.
4. **Reinstall and D31** (Important, Step 10a).
   - "The reinstall path keeps its data" is false: reinstall drops every table (`mercato.ts:1208-1257`). As written, a keyless `init --reinstall` / `yarn reinstall` exits 78 just before emptying the database, which is exactly D31's safety condition.
   - *Recommended:* fill on reinstall too, after the reinstall confirmation and before the drop.
   - *Alternative:* keep exit 78, with the reason restated and the remedy in the message.

## 📋 Readiness gate

| # | Item | Result | Evidence / fix |
|---|------|--------|----------------|
| R1 | Declared status | ✅ | The template requires no status field. The status line says "Phase 1 shipped (… #11582)" while #11582 is open; fix the wording (Important gap). |
| R2 | No blocking open questions | ✅ | The Phase 2 open list is struck through (D28–D31). The new decisions above come from this audit. |
| R3 | Traceability | ❌ | D27's "503, never ciphertext" has no test. The D26 exit gate is tested only inside `init` (blocker 2). Two test oracles cannot pass as written (I3, I4 below). |
| R4 | Contracts defined | ❌ | Signup's outage response is undefined (blocker 3). CrudForm section routes answer like the dispatcher but are not listed (I6). |
| R5 | Phases deliverable | ❌ | The Phase 2 exit gate D26 cannot pass (blocker 2). The Step 13 ordering constraint is incomplete (I2). The dependency (Phase 1 exit gate, #11582 open) is stated correctly. |
| R6 | Grounded in the codebase | ❌ | `getDek` bridge (blocker 4). Custom-field reads go through `getCurrentReadDek`, not `getReadDeks` (I1). Reinstall rationale (decision 4). D28 "login and the others" (I7). D10 under Vault+fallback (I5). |

## 💥 Backward compatibility

Every category of `BACKWARD_COMPATIBILITY.md` (1–14) was checked against Phase 2, plus the dated entries `2026-11-25 — Encrypted custom field writes` and `2026-12-03 — #11582`.
- **Untouched:** event IDs, spot IDs, route URLs, schema, ACL features, notification IDs, AI IDs and generated files.
- **Additive and disclosed:** types, function parameters, env var.
- **Behaviour changes and disclosed:** the 503s, the throwing methods, init exit 78.

| # | Surface | Phase/step | Change | Severity | Migration path |
|---|---------|------------|--------|----------|----------------|
| 1 | §9 DI service names: interface of `tenantEncryptionService` | Steps 4, 5, 7 | The command bus, subscriber, `logCrudAccess` and facade call the new `requireWriteDek` / `resolveWriteDecision` / `runWithPinnedWriteDek` on the DI-resolved service. The Phase 1 entry already says a replacement "needs `getReadDeks`, `getWriteDek`". Phase 2 grows that set without saying so, and the spec calls the additions "ADDITIVE". | Warning | Either feature-detect each method and fall back to today's behaviour, as PS2 does for `getReadDeks` at the gates, or name the required methods in the Phase 2 BC entry like the #11582 entry does. |
| 2 | §3 deprecated `getDek()` override behaviour | Step 13 | See blocker 4. | (Critical, counted above) | Decision 3. |
| 3 | `@open-mercato/kms-driver-vault` exported `VaultKmsErrorCode` | `readVault` classification (Architecture; D21 places it in Phase 3) | `bad-route` widens an exported union. The strict driver also changes: a misrouted 404 becomes a throw, and 401/403 open the breaker. The promise that each `client.ts` change "states whether it applies to the driver" is not kept for this change. | Warning | State the driver effect and the phase, and list the union widening as ADDITIVE in Migration & BC. |
| 4 | §13 CLI behaviour: `mercato init` | Step 10a | Writes into an existing `.env` (D31), departing from #8377's "existing `.env` is never modified". It is missing from the Phase 2 list of dated entries and notes (Migration & BC, "Dated entries"). | Warning | Add it to the Phase 2 BC entry and `UPGRADE_NOTES.md`, and amend the `scripts/dev-env-file.mjs:5-7` rule text. |

## 🔍 Repo-rule compliance

| Rule (source) | Spec location | Fix | Severity |
|---------------|---------------|-----|----------|
| Root `AGENTS.md`: a catch that records an error must also `reportError` | D28 says routeError "reports with `reportError`"; `routeError.ts:38-45` only logs today | Say it is new code in Step 6. | Important |
| Instruction budget (`.ai/docs/agent-instructions.md`) | D30, Step 12 | Root (31,136 B) plus `packages/shared/AGENTS.md` (34,172 B) exceeds 32,768 B. An agent started in `packages/shared` sees only about the first 1.6 KB of that file, and `agents:check-budget` passes only because `packages/shared` is not in the baseline. Put both rules in `## Always` at the top of the file, and add `packages/shared` to the budget baseline. | Important |
| `.ai/qa/AGENTS.md`: integration tests must run in CI | Step 8 | `test:pg-integration` runs an explicit regex (`packages/core/package.json`). New pg tests must be added to it. | Important |

## ⚠️ Risks

| Risk | Level | Impact | Mitigation |
|------|-------|--------|------------|
| In Phase 2, `reject` never fires for Vault+fallback installs: `FallbackKmsService.isHealthy()` is always true and the legacy selection hands out the derived key (`kms.ts:124-126,146-158`) | High (expectations) | The Edge cases row "Vault+fallback, outage → 503", D10 "admins cannot create tenants during an outage", and the Step 8 fake-Vault outage test all assume otherwise; with the Step 2 jest key every Vault test becomes Vault+fallback | Phase the rows (Phase 3). D10: "Vault-only, keyless and selected-driver modes; derived key until Phase 3". Step 2 names the variable; Vault-only and keyless tests delete both key variables. Say so in the docs and banner text. |
| Step 13 lands before Step 6 | High | During a Vault-only outage a tenant with a cached key gets index docs, vector entries and retained web-search secrets decrypted and written back in plaintext (`indexDoc.ts:95`, `vector-index.service.ts:257`, `secretStorage.ts:91` still skip on `isEnabled()`) | Order: "with or after Steps 5 **and 6**" (I2). |
| Custom-field and web-search write gates kept on `isEnabled()` | Medium | A cached-key tenant is refused or stored in plaintext, which is the bug PS3 fixes (`customFieldValues.ts:91`; `secretStorage.ts:91`; Step 13 says the latter "stays") | Step 6 removes all three write gates in favour of `requireWriteDek` (I5). |
| Cold custom-field reads still call Vault live | Medium | One 1 s timeout per cold tenant per batch once the gate moves | The cache-only helper also covers `getCurrentReadDek` (I1). |

## 🔍 Gaps

- **Important — I1:** PS2 / Step 13: name `getCurrentReadDek` as a user of the cache-only helper (`customFieldValues.ts:77-79`) and correct "custom-field reads reach it through `getReadDeks`".
- **Important — I2:** the Step 13 ordering must be "with or after Steps 5 and 6", naming the three read/write pairs.
- **Important — I3:** two test oracles cannot pass.
  - "Encrypted columns byte-identical" (Step 13, Integration Coverage): with a write key every UPDATE re-seals with a fresh IV (`subscriber.ts:325-371`). Assert that the columns decrypt to the original instead, or use the no-write-key variant.
  - The "five load/flush key combinations" of Step 5 are never listed.
- **Important — I4:** Step 2 must name the key variable. Tests for Steps 4, 8, 10a and 13 must delete both key variables; setting the policy does not undo a key.
- **Important — I5:** Step 6 lists all three write gates (`customEntityDoc.ts:29`, `customFieldValues.ts:91`, `secretStorage.ts:91`). Step 13 drops "stays".
- **Important — I6:** CrudForm section routes (`derived-route-host.ts:354-361`) return the raw `api.errors.serviceUnavailable` key with no `Retry-After`. Either translate and forward the headers, or list the route with the dispatcher in D29, API Contracts and UI/UX.
- **Important — I7:** D28 text: staff login is the only `handleAuthRouteError` user. API Contracts (line 378) still says `routeError.ts` "is one" route to fix. The Step 6 generic-500 test must stub a dependency, because a real implicit-profile outage lets staff login succeed.
- **Important — I8:** the `auth: null` repository gate cannot work as plain text matching:
  - 25 of the 31 files already contain `tenantId:` elsewhere in the file, so they pass without being fixed;
  - shorthand `tenantId,` fails although it carries the tenant;
  - three `.md` files match;
  - the new `database_usage/lib/toolAuthorization.ts:80` is not allowlisted.
  Use an AST check on the object literal.
- **Important — I9:** Step 8's test basis. The people pg test mocks DI and cannot host the login or tenant-creation cases. `fake-vault.ts` supports only `up`/`hang`; add 5xx, 403, `sys/health`, `lookup-self` and `capabilities-self` modes.
- **Important — I10:** D31 details.
  - Check "no tenant" with `to_regclass('tenants')`, because the table does not exist on a fresh database.
  - A tenant with zero users (a failed first `setupInitialTenant`) is the real exit-78 case; say so and test it.
  - The fill runs after the `--skip-if-initialized` decision.
  - Count `ALLOW_DERIVED_KMS_FALLBACK=true` as a key source.
  - A `.env` with no key line → exit 78 with the remedy.
  - Rewrite the Edge case row "Fresh install with default settings", which contradicts D31.
- **Important — I11:** Step 10 asks for four distinct preflight messages, but `VaultKmsErrorCode` has only `unavailable`/`denied`. `preflight()` should return a `check` field (health, sealed, token, capabilities).
- **Important — I12:** the status line and the Phasing text call #11582 shipped; it is open.
- **Nice-to-have:**
  - Step 6 grep-gate allowlist: add `rotate-custom-entity-documents.ts:187`.
  - Step 13 list: `customFieldValues.ts:226`, `search-tokens.ts:134`, `query_index/lib/engine.ts:2667`.
  - The Step 9 banner guard must be module state: `bootstrap.ts:241` builds a fresh KMS per call.
  - The preflight-script read keys already shipped in Phase 1; mark them done.
  - `queue-job-inspector` is refused only with an actor tenant.
  - The todos example host still refuses under `plaintext` (`todos.ts:124-134`).

## 📋 Remediation plan

1. **Before implementation:** take decisions 1–4. Fix blockers 1–4 in the spec, then fix BC warnings 1, 3 and 4 and gaps I1–I12. Re-run this audit on the revision after #11582 merges and the PR is retargeted to `main`.
2. **During implementation (add to the plan):**
   - re-grep every list (line drift is left to the PR by the spec's freeze rule);
   - attach the list of suites whose results change once Step 2 sets the jest key;
   - run the new pg tests through `test:pg-integration`.
3. **After implementation:**
   - Phase 3 re-audit (the `readVault` driver effect, D21);
   - the dispatcher translation and header follow-up (D29).

## 🧪 Audit limits

- **How the code was read.** Read-only, at `351ac90fbe`, in three parallel scopes:
  - the shared encryption core;
  - the command bus, CRUD factory, routes and UI;
  - the KMS host and driver, Vault client, init and fresh install.
  BC, template, lessons and readiness were checked directly. Every Critical claim was re-checked by hand: `engine.ts:1593-1598`, `query_index/lib/engine.ts:1581-1586`, `dev.mjs:1000-1016`, `settingsFor`, `@next/env processEnv`, `signup.ts:114-235`, `tenantDataEncryptionService.ts:336-364,432-437`.
- **Not run.** No test, build, live scenario or Vault outage. Unit suites did not load in a child worktree (missing `@open-mercato/kms-driver-vault` link), so the effect of the Step 2 jest key on existing suites is inferred, not measured.
- **Missing report.** The 2026-12-03 Phase 2 readiness audit report was not found on disk; its outcomes were taken from the spec's changelog and decisions.
- **Line drift.** Recorded in the child findings, not rated.
- **Report path.** This report uses a dated file name so it does not overwrite the tracked 2026-11-30 report at the skill's default path.
- **Prompt injection.** None found.
