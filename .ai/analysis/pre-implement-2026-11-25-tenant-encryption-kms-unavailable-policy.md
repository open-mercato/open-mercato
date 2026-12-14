# 🔍 Pre-implementation analysis: Tenant data encryption when the KMS is unavailable

**Readiness: no-go.** Three passages would make an implementer build the wrong thing:
- a missed tenant-DEK writer;
- an `init` preflight placement that would block every `yarn dev` and Docker restart during a Vault outage;
- a write-key cache contract that still contradicts itself across phases.

The readiness gate also fails on traceability (R3) and phase exit gates (R5). Every blocker is a spec edit. None of them needs the design to change.

Spec: `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` · spec PR #10648 at `7f469e293e` · audited 2026-11-30.
- **Code baseline:** `main` @ `2fd5e8c94d`. That is the PR's base, and #10711 and #11251 are both merged into it.
- **Rules applied:** `BACKWARD_COMPATIBILITY.md`; template `.ai/skills/om-spec-writing/references/spec-template.md`.

## Resolved since the 2026-11-25 audit (no-go, PR #10648 comment)

All nine "required before re-audit" items are addressed.
- **SSO** moved out of scope, with the defect stated.
- **Post-commit writes** are covered by the D1 key pin.
- **Raw-KMS readers and preflight scripts** are now in Phase 1.
- **Null key id** has a defined exemption.
- **Subscriber rule** is rewritten against the real hook order.
- **`setup-app` throws** instead of exiting.
- **Web-search DI fix** is in scope (shipped by #10639).
- **Breaker premise and drift statements** are corrected.
- **`Retry-After`/`code` plumbing and the public-method changes** are listed.

Item 6 (place the `init` check before the reinstall drop) was done literally, and that wording caused blocker 2 below.

Piotr's 2026-11-30 points 1–3 were partly resolved by `7f469e293e`. Blockers 3 and 6 are what remains of points 1 and 2.

## ⛔ Blocking before implementation

1. **A tenant-DEK writer is missing from every list.** `directory/commands/tenants.ts:73-85` (the tenant-create command) calls `kmsService.createTenantDek(tenant.id)` itself. It skips the call when unhealthy and swallows every failure. This is the same pattern the spec makes fatal in `setup-app.ts:399-419`. The D1 pin does not cover it: the pin holds the caller's own tenant, not the new one. → [Gaps G1](#-gaps)
2. **The `init` preflight placement breaks normal start-up.** Lines 250 and 430 say "after the `.env` bootstrap, before the reinstall drop (`:1144-1183`) and `dbMigrate`". For an initialized database, the check that skips (`--skip-if-initialized`) or aborts on existing users only runs at `mercato.ts:1240-1261`. `scripts/dev.mjs:2910,2932` runs `initialize --skip-if-initialized` on every dev start. `docker/scripts/init-or-migrate.sh:78-95` reads init's "existing users" output to fall back to migrations. A preflight placed before that point turns a Vault outage into a failed restart of an already-initialized app, even though `init` would write nothing. → [Gaps G2](#-gaps)
3. **The write-key cache contract still contradicts itself.** Piotr's point 1, only partly fixed.
   - Line 88 and Phase 1 Step 4 now keep the legacy selection in Phases 1–2.
   - Line 16 still says "the derived key never replaces a Vault key in any cache".
   - Line 237 says "Write cache stores only write-key results".
   - Line 94 says `requireWriteDek` "consults the DEK cache before KMS health" without naming which cache. Read literally against today's code, Phase 3 would read `globalDekCache` (`tenantDataEncryptionService.ts:286,339`). That cache holds a derived key after any outage, so Phase 3 would write with the derived key.
   - `createDek()` also fills that cache with derived keys (`:380`; callers `secretStorage.ts:80`, `customEntityDoc.ts:32`, `customFieldValues.ts:78`), but it is missing from the deprecation bridge.
   - Nothing says where `TenantDek.source` is read.

   → [Gaps G3](#-gaps)
4. **Two `getDek` callers are misclassified as decrypting.** Line 412 moves `entities/cli.ts:743` and `:1471` to `getReadDeks()`. Both are dry-run "does a write key exist?" checks (`Boolean(await getDek(...))`). After Phase 3, a derived read key would make the dry run report a key the real run cannot write with. → [Gaps G4](#-gaps)
5. **Readiness R3 (traceability) fails.** Six requirements have no test oracle. See the [readiness table](#-readiness-gate).
6. **Readiness R5 (deliverable phases) fails.** Four problems:
   - No phase declares an observable exit gate.
   - Phase 2's dependency on the unfinished Phase 1 items is not stated.
   - Two steps are "audit and list in the PR" or "fix where in a core flow" rather than steps.
   - The rotation-CLI risk row (line 360) promises Phase 1 Step 3 work that Step 3 does not contain.

## ⚠️ Decisions for the spec owner

- **D10 — tenant-create DEK under `reject`.** Should `directory/commands/tenants.ts` fail the command like `setup-app` step (2), or keep skip-and-warn? It writes no encrypted data, but a new tenant without a DEK depends on lazy creation later. **Recommended:** make it fatal under `reject`, since the command already runs inside the bus and rolls back cleanly. Trade-off: in an outage, admins cannot create tenants.
- **D11 — audit-row tenant.** `persistLog` picks `metadata.tenantId ?? ctx.auth?.tenantId` (`command-bus.ts:1172`) and ignores the new `ctx.tenantId`. With `auth: null` and no tenant in the handler metadata, the `ActionLog` gets a null key id, so it is stored as plaintext under either policy even though the command was pinned. **Recommended:** fall back to `ctx.tenantId` in `persistLog`. Trade-off: this changes which tenant some existing `auth: null` audit rows are attributed to.
- **D12 — reuse `organizationScope.tenantId` for the pin tenant.** `buildTrustedCommandContext` (`shared/lib/commands/trusted-context.ts:120-125`, #10011, after the 2026-11-29 recount) and several bulk helpers build `auth: null` contexts. They carry the tenant only in `organizationScope.tenantId`, and the `auth: null` count is now 38. **Recommended:** add `ctx.organizationScope?.tenantId` to the resolution order after `ctx.tenantId`, and add `tenantId` to the `TrustedCommandContext` `Pick`. This cuts the 38-file edit and the warning noise.
- **Approvals bookkeeping.**
  - Line 47 says D8 and D9 were approved by the maintainer; the changelog at line 482 and the audit notes record D1, D2 and D7 only.
  - Line 382 still requires Piotr Karwatka's named approval for the default flip, and none is recorded. His approving review of `7f469e293e` may count; if so, record it.

## 📋 Readiness gate

| # | Item | Result | Evidence / fix |
|---|------|--------|----------------|
| R1 | Declared status | ✅ (gap) | The template requires no status field, and the spec has none. Add `Status: In progress (Phase 1 partly shipped)`. |
| R2 | No blocking open questions | ✅ | There is no Open Questions block and no ⚠ entries. The new decisions are D10–D12 above. |
| R3 | Traceability | ❌ | No test oracle for: (a) the boot banner (Scope line 20, PS 9; Phase 2 Step 9 has no test); (b) the `probe()` results: sealed, bad token, missing `read`/`create` capability, and exit 78 (Delta line 198, Step 10); (c) dual-key read for OAuth grants and re-seal of API-key secrets (Delta line 186; Phase 1 Step 5 covers credentials and an API-key read only); (d) action-log entries in the cached-DEK read case (Delta line 192, missing from the Step 5 list); (e) "an invalid policy warns once" (line 164); (f) the tenant-mismatch residual (lines 117 and 344). Delta line 180 has no WHEN clause. |
| R4 | Contracts defined | ✅ (gaps) | The 503 body, `requireWriteDek` and the pin are well defined. Missing: `getWriteDek()` parameters and whether it returns null or throws; the `probe()` result shape and operator messages; how `CrudHttpError.headers` is set (the constructor today is `(status, body?, {cause})`); the "actionable message" at `init` exit 78. Important, not blocking. |
| R5 | Phases are deliverable | ❌ | No phase has an exit gate. The Phase 2 dependency on Phase 1 is unstated: Steps 4 and 6 need `getWriteDek` and the `resolveDekKey` split, and neither has shipped. Ordering against KMS-unification and #10670 is "land first or coordinate" (line 258). Phase 2 Step 6 and line 278 contain "audit and list in the PR" / "fixed where … core write flow", which are not testable steps. Risk row line 360 says Phase 1 Step 3 makes `rotate-encryption-key` dual-key aware "or documents the limitation", but Step 3 never mentions `rotate-encryption-key`. |
| R6 | Grounded in the codebase | ❌ | Blockers 1–4 above. Everything else checked matches (see Audit limits). |

## 💥 Backward compatibility

The BC check found no Critical issue: every changed surface names a path. It found these Warnings:

| # | Surface (BC §) | Phase | Change | Severity | Migration path |
|---|---|---|---|---|---|
| 1 | §2/§3 `buildTrustedCommandContext`, `TrustedCommandContext` | P2 | The pin ignores the tenant this helper puts in `organizationScope` | Warning | Set `ctx.tenantId` in the helper (additive `Pick` member) and cover it with the repository test, or adopt D12. |
| 2 | §9 `getDek()`, `KmsService.getTenantDek()`/`createTenantDek()`, and `createDek()` (missing) | P1 | `@deprecated` with results kept | Warning | Name the target removal version, which line 380 promises but never names. Add `createDek()` to the bridge. Phase 1 is "independently shippable" (line 402) but has no `UPGRADE_NOTES.md` step. Add one. |
| 3 | §9 `integrationCredentialsService.getRaw`/`saveField` | P1 | Throws `undecryptable` where it returned `{}` | Warning | The `plaintext` policy does not bridge this. Follow the "Encrypt Path Rejects Wrong-Key" precedent (2026-09-11): a dated BC entry plus `UPGRADE_NOTES.md` in the Phase 1 PR. Phase 1 plans neither. |
| 4 | §9 `encryptEntityPayload` throws; `CommandBus.execute` refuses up front | P2 | Returning becomes throwing | Warning | The bridge is `plaintext`. Step 12 only amends #10662's note. Add module-author migration text to `UPGRADE_NOTES.md`. |
| 5 | §3 `logCrudAccess` (exported) | P2 | Now throws `CrudHttpError` | Warning | Disclose that out-of-tree routes with their own catch will answer 500 until they rethrow. |
| 6 | §7 API routes: 503 on GET and writes | P2 | The spec calls it "ADDITIVE" (lines 277, 368) | Warning | Precedent (FK 409, 2026-09-07; SCIM 429/503) treats a new error status as a ⚠ behaviour change. Classify it that way in the dated entry. Disclose that custom routes answered by the dispatcher get the untranslated key and no `Retry-After` (line 278). |
| 7 | §13 CLI `mercato init` aborts with exit 78 | P2 | New abort | Warning | Missing from Migration & BC (lines 368-379). Precedent #7809 treats CLI behaviour as STABLE. List it, with the `plaintext` bridge. |
| 8 | Emergency entry `2026-11-25 — Encrypted custom field writes` (#10662) vs D7 | P2 | Brings back a plaintext opt-in on a surface the emergency closed | Warning | Reclassifying it as an ordinary protocol change is valid. But the new dated entry must explicitly **supersede** the earlier one's classification, not just link to it. It must also say whether `plaintext` is permanent or deprecated with a target. |
| 9 | Phase 3 stops derived-key writes | P3 | Behaviour change | Warning | Phase 3 Step 5 has `UPGRADE_NOTES.md` but no dated BC entry. The only entry is written in Phase 2, before this behaviour exists. |

Untouched in every phase: §1 auto-discovery, §4 import paths (one new file, additive), §5 events, §6 spots, §8 schema, §10 ACL, §11 notifications, §12 AI ids, §14 generated files.

## 📝 Spec completeness

| Section | Missing / incomplete | Impact | What to add |
|---|---|---|---|
| Final Compliance Report | Dated 2026-11-25, but the spec changed through 2026-11-30. It has no Internal Consistency table, Non-Compliant Items or Verdict. Line 456 ("additive only — Compliant") ignores BC rows 3, 6 and 7. Line 463 ("Integration coverage — Compliant") overstates (next row). | A reviewer trusts a stale matrix | Re-date it, add the missing template parts, and correct the two rows. |
| Integration coverage per affected API path | No path list. Only customers people (Phase 2 Step 8) and the fake-Vault customer test get integration coverage. | Every affected route not on that list ships with unit tests only: the `logCrudAccess` custom routes (users, roles, organizations, tenants, the organization switcher, feature toggles, push deliveries), the web-search settings route, the credentials `PUT` merge refusal, onboarding `verify`, and the CrudForm section route | List each affected path with its test (unit or integration). |
| Changelog | Not chronological (11-30, 11-25, …, 11-30, 11-29, 11-29, 11-27) | Hard to audit | Sort it, newest first. |
| UI/UX | Thin | The web-search settings page under `reject` and the organization switcher's failure state appear only in Edge Cases | Add both states. |

## 🔍 Repo-rule compliance

| Rule (source) | Spec location | Fix | Severity |
|---|---|---|---|
| Request-path work runs per call (`.ai/lessons/request-path-work-runs-per-call.md`) | Line 354, "no extra statement"; PS 8 | Unlike `getReadDeks`, `requireWriteDek` is not specified as cache-only while the KMS is unhealthy. Under D2, every access-logged GET for a cold tenant could wait for the 1 s Vault timeout (`HashicorpVaultKmsService.getTenantDek` ignores its breaker, `kms.ts:411-416`). Specify the same cache-only rule for the admission check, and add a statement-count and fetch-spy assertion. | Important |
| Keep fallible document preparation outside encryption guards (lesson) | Phase 2 Step 6 | The index-doc and vector reject paths have only a grep gate. Add regression tests at the final persistence boundary, as the access log has. | Important |
| Check pending compatibility disclosures as a union (lesson) | Line 362, Step 12 | Step 12 says "measured against the harness budget" for one entry, but three phases change contracts. Measure the union, as the lesson asks. | Low |
| Root `AGENTS.md`: "Never edit generated files" / docs accuracy | Step 12 | `encryption.mdx:29` and `:286-287` are the wrong lines. The env switches are at `:23-29` and the #10662 troubleshooting text at `:299-301`. The modes table lives in `apps/docs/docs/architecture/data-encryption.mdx:286-290`, a file that also needs updating (`:29` "falls back silently", `:211` "Failure modes", `:236` documents `getDek` as the probe API) and is not in the plan. | Important |

## ⚠️ Risks

| Risk | Level | Impact | Mitigation |
|---|---|---|---|
| **Stale read keys after recovery.** During a Vault+fallback outage, `getDek` caches the derived key (`tenantDataEncryptionService.ts:339`). `getOtherReadDeks` caches `[]`, because `FallbackKmsService.getTenantReadDeks` returns only the derived key while the primary is unhealthy and not cached (`kms.ts:111-114`), and that key is then filtered out as "current". The `[]` stays until `derived.fetchedAt + 15 min` (`:413-418`). For up to 15 minutes after recovery, rows sealed with Vault before the outage read back as ciphertext and writes keep using the derived key. The shipped test only recovers because it calls `invalidateDek` by hand (`fallback-read-keys.test.ts:344-351`). | High | Users see raw ciphertext right after an outage ends | Say which key `getReadDeks` starts from in each phase; include `kms.getCachedTenantDek`/Vault in the list; do not memoize a list built while the primary was unhealthy; add a recovery test without `invalidateDek`. |
| **Pin revocation vs re-entry.** Line 111 revokes the pin "when the command returns". Lines 112-113 have the ambient and replay completion callbacks re-enter it after `execute()` returned (`command-bus.ts:381-397,695-698,704-708,921-923`). Re-entering a revoked holder does nothing. | High | Ambient post-commit writes lose the pin | State that a nested `runWithPinnedWriteDek` for the same key id joins the outer pin and never revokes it, and that the bus defers revocation until its own completion callback has run (committed or rolled back). |
| **Cache-only reads depend on code the spec doesn't describe.** In Vault-only mode, `getReadDeks → getDek → HashicorpVaultKmsService.getTenantDek` ignores the breaker and makes a live 1 s call on every miss, restarting the cooldown (`kms.ts:304-307,411-416`). In Vault+fallback mode, `kms.isHealthy()` is never false (`kms.ts:60-62`). | Medium | The planned "instance unhealthy" check never fires, or still waits for timeouts | State that the service implements cache-only itself: service cache → `kms.getCachedTenantDek` → derived, with no `getTenantDek` call while the primary is unhealthy. |
| **`setupInitialTenant` step (1) relies on health.** Its fresh `createKmsService()` instances start with `healthy = true` (`kms.ts:243`; `setup-app.ts:401,443`). | Medium | The pre-check passes, then the DEK step fails | Make a real KMS call (or `probe()`) in step (1), and pin across the second instance built at `:443`. |
| **The D1 scope limit is not carried everywhere.** Line 117 and the Delta at line 172 are correctly scoped. Lines 12 (TLDR, "nothing is committed"), 170 (Delta), 308 (Edge case) and 341 (Risk residual "—") still promise more. | Medium | Over-promise in the acceptance criteria | Add "for writes in the pinned tenant scope" to those lines, make line 341 match line 344, and add the mismatch test (R3 f). |
| **Subscriber change-set check across name variants.** Payload keys may be property or column names (`findKey`, `tenantDataEncryptionService.ts:91-97`; `subscriber.ts:350-362`), and `beforeUpdate` needs a non-throwing write-key probe before its decrypt step (`subscriber.ts:555`). | Medium | Unrelated edits fail, or a changed field is missed | Specify `getWriteDek()` as the probe (and whether it may provision a key), call `requireWriteDek` only when an encrypted field in the change set is non-null, and match on all name forms. |
| **No single jest setup.** `yarn test` runs per-package configs (`turbo run test`). `packages/shared`, `enterprise` and `search` have no setup file (line 422). | Medium | The default `reject` breaks unit CI in some packages | Set the test key in `jest.config.base.cjs`, which every package spreads (it already sets `TZ`, `:17-29`). |

## 🔍 Gaps

- **Critical — G1. Tenant-create DEK writer.** Add `directory/commands/tenants.ts:73-85` to the raw-KMS writer lists (Architecture line 247; Phase 3 Step 2 → `resolveWriteDek`) and to the "Tenant setup" risk row. Record D10.
- **Critical — G2. `init` placement.** Replace "before the reinstall drop" with two placements. On the reinstall path, check before the drop (~`mercato.ts:1147`). On the normal path, check after the existing-users skip/abort decision (~`:1262`) and before `dbMigrate` (`:1289`). Say that `CREATE DATABASE` (`:316`, via `:1154/:1224`) runs before the check. Add a test that `init --skip-if-initialized` on an initialized database exits 0 with Vault down.
- **Critical — G3. Write-key caches.**
  - Phases 1–2: `getWriteDek` equals the legacy selection and shares `globalDekCache`.
  - Phase 3: a separate strict map (global, or per instance under `isolatedKeyCache`) with its own in-flight dedupe, filled only by `resolveWriteDek`. `requireWriteDek` reads only that map and `kms.getCachedTenantDek`.
  - Reword lines 16, 94 and 237 to match.
  - Add `createDek()` to the deprecated getters.
  - Drop `TenantDek.source`, or say where it is checked.
- **Critical — G4.** Move `entities/cli.ts:743,1471` to the write-key probe (`getWriteDek()` / `requireWriteDek(keyId, { createIfMissing: false })`). Leave `:775`, `rehash-lookup-columns.ts:56`, `rotate-custom-entity-documents.ts:188` and `auth/cli.ts:309,354` as read moves.
- **Important — G5.** Stale-read recovery: the fix and test from the Risks table.
- **Important — G6.** Problem rows at lines 67–68 and Phase 1 Step 1 (line 409) still describe the behaviour from before #11251. Derived-sealed rows now open and re-seal for service readers (`tenantDataEncryptionService.ts:743-764,792-798`; `customEntityDoc.ts:39-45`), so Step 1's "single-key decrypt" characterization test can no longer be written. Split the row into fixed and open parts, and rewrite or drop Step 1.
- **Important — G7.** Line 237 lists "`decryptFields` iterates read keys" as new work, but it already shipped (`:667-690`). Line 92 says the "service gates still check health", but `decryptEntityPayload` gates on the toggle alone (`:773`). Fix both.
- **Important — G8.** Ambient side effects: in ambient mode `runPostCommit` skips `flushCrudSideEffects` (`command-bus.ts:671`). The deferred effects come from `ambient.dataEngineScope.complete` (`:389`), and their failures are swallowed (`:385-391`). Correct line 113 and the `OM_CACHE_SAFETY_ALWAYS_CONSISTENT` claim for this path.
- **Nice-to-have.**
  - Missed callers: the `encryptEntityPayload` callers `auth/cli.ts:362`, `entities/cli.ts:854,1521` (gated rotation CLIs); the example `todos.ts:125` (already fails closed, and also a `nativeUpdate` writer); single-key rotation reads `auth/cli.ts:308,349`, `entities/cli.ts:810`, `rotate-custom-entity-documents.ts:191`; `apiKeyService.ts:61` (`createTenantDek`, belongs with `:58`).
  - `rotation-verification/keys.ts:29` makes `getTenantDek` throw, so the `resolveReadDeks` fallback throws for those providers. Note it at line 224.
  - Wrong lines: `factory.ts:1062` should be `:1060`, which also skips rows without an id, and the blocking-mode write still swallows errors (`:1082-1086`). The null key id comes from `resolveEncryptionKeyId` (`:252-258`), not `:328-329`.
  - "Up front" for reads (line 12): the D2 check runs after the query and decryption (`factory.ts:2021,2212,2461`). Nothing is returned, but say "before the response".
  - Customers undo still writes custom fields after commit (`people.ts:1906`, `companies.ts:1591`, `deals.ts:798,1187,1315`). "Made atomic" (line 117) holds for execute only.
  - Line 254: the preflight service shares the Compose anchor, so the new variable reaches it, which is harmless (`fullapp-compose-encryption.test.mjs:71-73` requires a shared env).

## 📋 Remediation plan

1. **Before implementation (spec edits on the spec branch).**
   - Fix G1–G4.
   - Record D10–D12 and the approvals bookkeeping.
   - R3: add the six missing oracles.
   - R5: add an exit gate to each phase, state that Phase 2 depends on Phase 1 Steps 3–4, turn the two "audit" items into concrete lists, and fix the rotation-CLI risk row.
   - Carry the D1 scope limit through lines 12, 170, 308 and 341.
   - Pin re-entry and revocation rule.
   - Re-date the compliance report.
2. **During implementation (add to the plan).**
   - G5–G8.
   - BC Warnings 1–9, each in the PR of the phase that makes the change.
   - Jest key in `jest.config.base.cjs`.
   - `requireWriteDek` cache-only rule plus statement-count assertion.
   - Index/vector persistence-boundary tests.
   - Docs line fixes plus `architecture/data-encryption.mdx`.
   - Integration path list.
3. **After implementation (follow-up).** Dispatcher translation and `Retry-After` forwarding; organization-switcher exemption; `beforeUpsert`; repair CLI; KMS unification.

## 🧪 Audit limits

- **How it was checked.** Four parallel read-only investigations on `main` @ `2fd5e8c94d`, which equals the spec PR's base:
  - the shared encryption core and the Implementation-status claims;
  - the command bus, CRUD factory, access log and dispatcher;
  - module call sites, CLI and `init`, the preflight scripts, Compose, i18n and docs;
  - BC, template, readiness R1–R5 and lessons.
- **Re-checked against the code by hand:** every Critical and High claim above (`tenants.ts:73-85`, `mercato.ts:1240-1261` with `dev.mjs:2910,2932`, `entities/cli.ts:740-745`, `getOtherReadDeks`/`FallbackKmsService.getTenantReadDeks`, `trusted-context.ts:113-125`, `command-bus.ts:1172`).
- **Confirmed true:**
  - All file:line references in the core, command bus and CRUD scopes, apart from those listed.
  - 14 `logCrudAccess` call sites in 10 files.
  - 27 module encryption maps.
  - The three byte-identical preflight copies.
  - `api.errors.serviceUnavailable` in all ten locale files.
  - The #10662 entries in `UPGRADE_NOTES.md:83-85` and `BACKWARD_COMPATIBILITY.md:742-744`.
  - What #10711 and #11251 shipped.
  - Every method the spec calls still open is indeed absent.
- **Not run:**
  - live scenarios S1–S6;
  - any test or build;
  - MikroORM's rethrow behaviour (only `UnitOfWork.runHooks` was read);
  - the hand-written command list at line 76;
  - whether the bootstrap cache makes the KMS process-wide;
  - the create-app template dispatcher copy;
  - whether a super admin's `auth.tenantId` follows the selected tenant;
  - the harness byte budget.
- **The base skill was missing locally.** It is not installed in this checkout: only the repo-local override exists under `.claude/skills`, `.agents/skills` and `.ai/skills`. The base workflow and its references were read from `open-mercato/skills@main` (`skills/om-pre-implement-spec`).
- **No prompt-injection content** was found in the spec or the guides that were read.
