# 🔍 Pre-implementation analysis: Tenant data encryption when the KMS is unavailable

**Readiness: no-go** — the spec still describes four pieces of current code incorrectly, and one of them leaves the credential-overwrite hazard of the previous audit reachable in Phase 1. The design holds; the fixes are spec edits.

Spec: `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` as on the local branch `docs/encryption-kms-unavailable-phase1-fixes` @ `d0b1fd4d62` · audited 2026-12-02 against `BACKWARD_COMPATIBILITY.md` (14 categories + dated entries), template `.ai/skills/om-spec-writing/references/spec-template.md`. Code baseline: `main` @ `8f477e3f83`.

Per phase:

| Phase | Verdict | What decides it |
|---|---|---|
| 1 — Dual-key read | no-go, one blocker (B1) plus small edits | `getRaw` still returns `{}` through a path the new rule does not cover |
| 2 — Policy and enforcement | no-go, four blockers (B2–B5) | D10 rollback, pin revocation, setup pin, subscriber key id |
| 3 — No derived-key writes | conditional | three unstated breaker rules (G1–G3) |

## ⛔ Blocking before implementation

**Phase 1**

1. **B1 — `getRaw` has a second route to `{}`.** The `credentials` column is itself a field-level encrypted column (`integrations/encryption.ts:5-6`). When that outer layer stays sealed, `normalizeCredentialsRecord` returns `{}` (`credentials-service.ts:82-88`, reached at `:372`) and `decryptCredentialsBlob` returns it at `:374`, before any envelope check. The service's own comment says so (`:281`), and `credentials-and-logs.integration.test.ts:249-252` freezes it.
   - Effect: in a Vault+fallback outage with no cached Vault key the read keys are `[derived]`, the outer layer does not open, the admin form loads empty, and a full save or `saveField` re-seals with the derived key over good Vault-sealed credentials. This is the scenario blocker 4 of the previous audit was meant to close. The Delta item "the form does not load empty" is therefore not delivered as written.
   - Fix: in `getRaw`, a `credentials` value that is still a ciphertext-shaped string raises `no-dek`. Add it to Architecture "Raw-KMS callers", the Delta item and Phase 1 Step 5 (one test).

**Phase 2**

2. **B2 — D10 does not roll back.** The spec says the tenant-create command "runs inside the command bus and rolls back cleanly" (decision D10, Delta, Edge Cases). `directory/commands/tenants.ts:56` creates the tenant through `createOrmEntity`, which is `persist(...).flush()` with no transaction (`shared/lib/data/engine.ts:760-764`), and the DEK step follows at `:73-85`. A failing DEK step leaves the tenant row.
   - Fix: resolve the DEK before the tenant write, or put `:56-85` in one transaction. Update the D10 test oracle ("leaves no tenant row") accordingly.
3. **B3 — Deferred pin revocation has no mechanism.** Proposed Solution 7 ("Nesting and revocation", "Ambient atomic replay") says the bus defers revocation until its completion callback has run. Completion callbacks run in the async context of whoever completes the transaction lifetime (`transaction-lifetime.ts:77-79`, called from `flush.ts:190,200`), not in the bus's scope, and `runWithPinnedWriteDek(keyId, fn)` exposes no handle to re-enter. The CrudForm facade case works because the facade completes the lifetime inside its own pin.
   - Fix: either define a pin handle (create, enter, revoke) in the Architecture bullet, or narrow the rule to "an ambient caller must hold the pin", as the facade does, and drop the generic deferral.
4. **B4 — `setupInitialTenant` cannot pin "the DEK created there".** The tenant id exists only inside the first transaction (`auth/lib/setup-app.ts:398`), while the pin must span the second transaction and `runTenantCreatedHooks` (`:442-518`). A callback-scoped `runWithPinnedWriteDek(keyId, fn)` that resolves the key itself cannot be opened around work whose key id is not yet known.
   - Fix: a pin variant that accepts an already-resolved DEK, or restructure so the tenant id is generated before the first transaction.
5. **B5 — The subscriber pre-check cannot learn the key id.** Proposed Solution 4 has `beforeUpdate` call `getWriteDek(keyId)` after resolving the encrypted fields. The key id depends on the map's `keyScope` (`resolveEncryptionKeyId`, `tenantDataEncryptionService.ts:252-258`), but `getEncryptedFieldNames` returns names only (`:617-633`) and `resolvePolicy` is private (`:568`). For a system-scoped map (`onboarding/encryption.ts:5-6`) the subscriber would test the tenant key, or `null`, and take the skip/reject decision on the wrong key.
   - Fix: make the decision inside the service (one method that takes entity id, payload and scope and returns fields plus write key), or add a public key-id resolver. Name it in the Architecture `subscriber.ts` bullet.

**Mis-descriptions to correct in the same revision** (each is a wrong statement about current code, not a design problem)

6. `upsert_one.ts:178-200` is described as "not awaited"; it is awaited (`:177-181`), so it runs inside the pin. Pick another example of un-awaited work or drop it.
7. `reportSealedCredentials` (`credentials/route.ts:46-53`) only logs; it sends no telemetry and has no code. "Report it to telemetry like `reportSealedCredentials`" must name the real mechanism (`reportError`, required by the logging rule in root `AGENTS.md`).
8. `accessLogService.ts` has no `isEnabled()` skip to replace; it calls `encryptEntityPayload` (`:257-268`, `:336-346`).
9. Web-search settings: UI/UX says the 503 shows "as the form error". The `PUT` has no catch (`settings/route.ts:216-221`), so the error reaches the dispatcher, which returns the raw key `api.errors.serviceUnavailable`. Also `secretStorage.ts:82-84` swallows every error, so the throw may never surface. State which catch translates it.
10. #11514 now edits all three preflight copies, `kms.ts`, `core/bootstrap.ts` and `cli/mercato.ts`, not "`kms.ts` and the create-app copy".

## ⚠️ Decisions for the spec owner

- **Merge order with #11514 (still open).** #11514 is open and touches `kms.ts`, all three preflight copies, `bootstrap.ts` and `mercato.ts`, all of which this spec also edits. Recommended: agree the order before the Phase 1 PR starts; whichever lands second rebases and keeps the three preflight copies byte-identical. Tradeoff: starting Phase 1 first risks a wide rebase in `kms.ts`.
- **Vault+fallback tenant with no Vault key and an unopenable blob.** The spec says `no-dek` is acceptable because "an admin can retry once a key exists". In Phases 1–2 nothing creates a Vault key for that tenant (`kms.ts:83-95`, `credentials-service.ts:201-206`), so the 503 is permanent until Phase 3. Recommended: accept and say so, or allow the full-replacement path for this case.
- **Search-token guard in Vault+fallback mode.** "A cache-only miss never tokenizes ciphertext" is true for Vault-only. With a fallback key the helper returns the derived key for a cold tenant (`kms.ts:83-95`), `readKeyAvailable` is `true` and Vault-sealed fields stay sealed. This is today's behaviour, not a regression. Recommended: set `readKeyAvailable = false` when a field is still an unopened envelope after all read keys (`isUnopenedEnvelope`, `tenantDataEncryptionService.ts:172-181`); cheaper alternative: scope the sentence to Vault-only.
- **`hasStoredCredentials` shape.** A boolean does not fit `tillio/lib/preset.ts:165-169`, which uses the credentials object, and "never overwrites" is false under `force` (`tillio` `:194-195`, `sync-shopify` `:56-60`). Recommended: define the `force` behaviour on `undecryptable` explicitly (refuse) and let the helper return the object when it opens.

## 📋 Readiness gate

| # | Item | Result | Evidence / fix |
|---|------|--------|----------------|
| R1 | Declared status | ✅ | "In progress — Phase 1 partly shipped"; the template defines no status vocabulary |
| R2 | No blocking open questions | ✅ | No Open Questions block. One open coordination item (#11514), listed under decisions |
| R3 | Traceability | ✅ | Delta items map to phases and named tests; Integration Coverage table present |
| R4 | Contracts defined | ❌ | Web-search 503 path (item 9); pin API (B3, B4); how `CrudHttpError.headers` is passed is unstated; `hasStoredCredentials` shape |
| R5 | Phases are deliverable | ✅ | Each phase has "Depends on" and an exit gate |
| R6 | Grounded in the codebase | ❌ | B1, B2 and items 6–10 |

## 💥 Backward compatibility

No Critical break. The Migration & BC section exists, with dated entries and `UPGRADE_NOTES.md` planned per phase. Categories 1, 4, 5, 6, 8, 9, 10, 11, 12 and 14 are untouched.

| # | Surface | Phase/step | Change | Severity | Migration path |
|---|---------|------------|--------|----------|----------------|
| 1 | Types (2): `EncryptedFieldNameSource` (`agent_orchestrator/lib/context/contextResolver.ts:77-83`, exported) | P1 S3 | Its caller at `:247` is to pass `ignoreRuntimeHealth`, but the type has no options parameter and is not in the BC list | Warning | Add the optional parameter; list it next to `QueryEncryptionService` |
| 2 | Function behaviour (3): `getRaw` / `resolve` consumers | P1 S3 | Callers that treat the result as "exists" now get a throw. The list misses `communication_channels/setup.ts:206-207` | Warning | Add it to the preset list, the BC entry and the `UPGRADE_NOTES.md` note |
| 3 | API routes (7): `shipping_carriers/api/webhook/[provider]/route.ts:109` | P1 S3 | No try/catch in the candidate loop: one tenant's unopenable blob fails the webhook for every candidate | Warning | Catch `undecryptable` per candidate and continue; add a test |
| 4 | Deprecation protocol step 2 | P1 S3 | Proposed Solution 2 and the Architecture `kms.ts` bullet still say the `KmsService` members are `@deprecated`; Migration & BC says they are not tagged | Warning | Point both passages at the Migration & BC rule |

## 📝 Spec completeness

| Section | Missing / incomplete | Impact | What to add |
|---------|----------------------|--------|-------------|
| Final Compliance Report | Says "Non-Compliant Items: None" and "Ready for Phase 1" | Contradicts this audit | Re-date after the fixes |
| Proposed Solution 7, "Enforcement" | No list of the `auth: null` files; count is 40, not 38, and 31 carry neither tenant field. The D12 rationale ("without editing 38 files") contradicts this | Implementer must rediscover the list | Add the list; correct the rationale; say how the repository test detects a context (9 false-positive files today; `feature_toggles/cli.ts:76` has no tenant at all) |
| Proposed Solution 8 | Third access-log writer outside `logCrudAccess` missing: `configs/lib/queue-job-inspector.ts:188` | Undocumented dropped rows | Add it to "Not covered by D2" and Phase 2 Step 6 |
| Phase 1 Step 3, grep gate | Pattern misses `kms?.createTenantDek?.(` (`tenants.ts:77`). Allowlist lacks `tenantDataEncryptionService.ts:333,366,379`, `auth/cli.ts:168`, `entities/cli.ts:400`, the three preflight copies, enterprise `rotation-verification/keys.ts:18` and `__benchmarks__/rotation.ts:39`. The "no `getDek(`" gate also hits a local helper at `entities/cli.ts:1086,1171` | Gate red on day one | Complete the pattern and allowlist; give the Phase 3 writers a temporary entry |

## 🔍 Repo-rule compliance

| Rule (source) | Spec location | Fix | Severity |
|---------------|---------------|-----|----------|
| A catch that records an error must also `reportError` (root `AGENTS.md`, Task Router → Structured logging) | Architecture, "Where the route catches it" | Name `reportError` with the code `integrations.credentials_undecryptable` | Important |
| User-facing errors go through i18n (root `AGENTS.md` → UI & HTTP) | UI/UX, web-search settings | The 503 reaches the client as a raw key (item 9); translate in the route | Important |

No violation found for module placement, zod validation, tenant scoping, encryption maps, cache, events, commands or the design system: the spec adds no entity, route, dialog or className.

## ⚠️ Risks

| Risk | Level | Impact | Mitigation |
|------|-------|--------|------------|
| Credentials overwritten during a Vault+fallback outage through the outer-layer `{}` path | High | Stored integration secrets lost | B1 |
| #11514 and Phase 1 edit the same files with no agreed order | High | Wide rebase; preflight byte-identity test breaks | Decision above |
| Phase 3: a cold tenant's write waits the Vault timeout on every call | Medium | Slow 503s during an outage | G1 |
| "One probe after the cooldown" holds only sequentially: lookups have no single-flight (`kms.ts:288-289`, `tenantDataEncryptionService.ts:328-341`) | Low | Phase 1 Step 5 test flaky under concurrency | Word the test for one request, or add single-flight |
| Cache-only is per `KmsService` instance; per-EntityManager services start healthy (`customFieldValues.ts:47-57`) | Low | One timeout per fresh instance, as today | State it next to the rule; the test must use one instance |

## 🔍 Gaps

- **Important (Phase 3) — G1.** `FallbackKmsService.resolveTenantWriteDek` does not say it answers the cached Vault key first and skips the live call while the primary's breaker is open (`kms.ts:411-416` ignores the breaker).
- **Important (Phase 3) — G2.** In Vault-only mode `createKmsService` returns the bare `HashicorpVaultKmsService` (`kms.ts:546`), which gets no `resolveTenantWriteDek`. The "only `absent` creates a DEK" rule must then live in `createTenantDek` (`kms.ts:425-456`); the spec states it only for the fallback service.
- **Important (Phase 3) — G3.** `denied` and `bad-route` "no longer mark the instance healthy", but the spec does not say whether they open the breaker. If they do not, `isHealthy()` stays true and the cache-only rule never engages.
- **Important (Phase 1).** `undecryptable` vs `no-dek` precedence: both rules match `NoopKmsService` with the toggle on (`kms.ts:168-172`) and a driver that returns `null`. State that an empty read-key list is checked first and always gives `no-dek`.
- **Important (Phase 1).** `readCredentialRowLayered` (`credentials-service.ts:309-315`) returns kinds; the outage rule is not stated for it, and it is the only reader behind the OAuth pin.
- **Important (Phase 2).** Undo pin tenant (`command-bus.ts:947`) skips `ctx.tenantId` and `organizationScope.tenantId`; no D11 fallback for the undo trace. Where the `execute()` wrap starts relative to interceptors and the redo guard (`:434-460`, `:630`) is not stated.
- **Important (Phase 2).** The organization switcher's inner cache catch (`organization-switcher/route.ts:209-218`) also catches the first throw; only the outer catch (`:308-310`) is named.
- **Nice-to-have.** Missing from lists that need no code change: ungated `decryptEntityPayload` callers `shared/lib/query/engine.ts:1559`, `query_index/lib/engine.ts:1555-1562`, `customers/api/interactions/route.ts:656` (the hot paths the Step 5 test should cover); `KmsService` implementations `integrations/api/post/test-oauth-grants/route.ts:122` and enterprise `rotation-verification/keys.ts:27`. Phase 1 Step 2 does not say what "update" means for the two CLI `DerivedKeyKmsService` classes.
- **Nice-to-have.** "Custom-field values need no signal of their own" is false for a system-scoped entity (entity key `system:<id>`, custom fields on the tenant key); one such map exists.
- **Nice-to-have.** `subscriber.ts:429` is said both to "move after scope resolution" and to never call `getReadDeks`; say which.
- **Nice-to-have.** The Delta "Dual-key read" sentence still implies API-key secrets are re-sealed. `enterprise-queue-rabbitmq`'s jest config does not spread the base config.
- **Nice-to-have — stale line references (about 50).** `tenantDataEncryptionService.ts`: `:837`→`:843`, `:667-690`→`:737-775`, `:788`→`:794`, `:402-424`→`:405-430`. `actionLogService.ts`: `:243/238/738`→`:244/239/739`. `core/bootstrap.ts`: `+1` throughout. `setup-app.ts`: `+3` (`:406`→`:409`, `:443`→`:446`). `credentials-service.ts`: `:377`→`:381`. Preflight decrypt `:117`→`:121`. `mercato.ts`: `+31..37` (`dbMigrate` `:1361`, `DROP` `:1247`, existing-users `:1293-1331`). `verify.ts` `:229`, `:358-370`. `authService.ts` `:112`, `:148-157`. Dispatcher `:729-747`. `dev.mjs` `:2902,2924`. `data-encryption.mdx` `:220`, `:295-299`.

## Resolved since the 2026-12-02 Phase 1 audit

- Blocker 1 (cache-only missed `decryptEntityPayload`): resolved. The shared helper fits both KMS modes.
- Blocker 2 (rotation "already current?" checks): resolved; the four call sites exist as cited.
- Blocker 3 (per-row search-guard signal): resolved. The batch loop is one row at a time, decrypt before guard (`batch.ts:301-363`), and the three callers are the only ones. Two caveats remain (decision and gap above).
- Blocker 4 (credentials split): resolved for the envelope only; B1 is the remaining half.
- I1, I3, I4, I6, I8, I10: resolved. I5: resolved except one Delta sentence. I7: resolved except the `tillio`/`force` case and one missing caller. I2: resolved in Migration & BC, still contradicted in two older passages. I9 (#11514): open.
- Confirmed true: the `getDek(` / `createDek(` and `isEnabled()` decrypt-gate lists are complete; no production service lacks `getReadDeks`; 14 direct `logCrudAccess` call sites in 10 files; command-bus ordering and both `init` placements; the three preflight copies are byte-identical; the BC entry `2026-11-25 — Encrypted custom field writes` and the cited precedents exist.

## 📋 Remediation plan

1. **Before Phase 1 (one small spec revision):** B1; items 7 and 10; BC rows 1–4; the precedence and `readCredentialRowLayered` gaps; the grep-gate pattern and allowlist; the three "decisions" that touch Phase 1 (#11514 order, guard in Vault+fallback, `hasStoredCredentials`); the Phase 1 line references. Re-date the Final Compliance Report.
2. **Before Phase 2 (second revision, can follow the Phase 1 PR):** B2–B5; items 6, 8, 9; the `auth: null` list and count; the third access-log writer; the undo pin tenant; the switcher's inner catch.
3. **Before Phase 3:** G1–G3.
4. **During implementation (add to the plan):** the Step 5 test covers the two query engines; the "one probe" test is worded for a single request and a single KMS instance.

## 🧪 Audit limits

- **How it was checked:** three parallel read-only code investigations at `912a02ff39` (`main` @ `8f477e3f83` merged with the spec branch): encryption core and read gates; raw-KMS callers and credentials; Phase 2–3 seams. Their findings are claims; I re-read the code for B1, B2, B3, B5 and items 6 and 9.
- **Not re-read by me:** B4 and the remaining findings rest on the investigations' own reading.
- **Reasoned, not traced:** in B1, the step "the outer layer does not open under `[derived]`" follows from `kms.ts:108-117`; the decrypt call inside `findOneWithDecryption` was not stepped through.
- **Not run:** any test, build, live Vault scenario or the MikroORM characterization.
- **Not searched:** `external/official-modules` is absent in this worktree, so out-of-tree callers and wrappers were not grepped. The credentials-consumer grep was filtered on "credential".
- **#11514:** state and file list only (`gh pr view`), no diff read.
- **Counts:** the `auth: null` count (40 files) comes from one regex plus manual classification.
