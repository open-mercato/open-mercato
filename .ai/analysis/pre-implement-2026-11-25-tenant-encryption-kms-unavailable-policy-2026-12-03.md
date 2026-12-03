# 🔍 Pre-implementation analysis: Tenant data encryption when the KMS is unavailable — Phase 1

**Readiness for Phase 1: conditional.** As audited, the spec was a no-go: three statements would have produced wrong code (two of them a data-exposure or first-write regression). All three are fixed in the spec on this branch. Four decisions are left for the spec owner; none of them needs new research.

- Spec: `.ai/specs/2026-11-25-tenant-encryption-kms-unavailable-policy.md`
  - audited at `d95c48830c` (the four local commits on top of merged PR #11519);
  - revised at `b1d661ee10` (this audit's fixes).
- Code baseline: `main` @ `67e6432c32` (2026-12-03).
- Judged against: `BACKWARD_COMPATIBILITY.md` (14 categories and dated entries), the spec template `.ai/skills/om-spec-writing/references/spec-template.md`, root and package `AGENTS.md`, `.ai/lessons.md`.
- Scope: Phase 1 ("Dual-key read") only. Phases 2 and 3 were read for consistency, not re-audited.
- Method: this report combines the three earlier audits (2026-11-30, 2026-12-02 Phase 1, 2026-12-02 re-audit) with four independent readings of the code done on 2026-12-03: service and subscriber paths (A), integration credentials and raw-KMS readers (B), PR #11514 and other open PRs (C), and a cross-check of the hook order, provisioning and rotation paths (root).

| Phase | Verdict | What decides it |
|---|---|---|
| 1 — Dual-key read | conditional | four owner decisions (below); blockers fixed in the spec |
| 2 — Policy and enforcement | not re-audited | must be re-grounded on #11514 before it starts |
| 3 — No derived-key writes | not re-audited | same |

## ⛔ Blockers found in this round (all fixed in `b1d661ee10`)

1. **B1 — `beforeUpdate` would write decrypted fields back in the clear.**
   - Spec said: every decrypt gate moves from `isEnabled()` to "toggle on + cached read key", including `subscriber.ts:429`.
   - Code: `beforeUpdate` is `decrypt()` then `encrypt()` (`subscriber.ts:554-557`), and `encrypt()` still returns early on `!isEnabled()` in Phase 1 (`:290`). MikroORM merges the hook's diff into the UPDATE.
   - Effect: Vault-only install, instance marked unhealthy, a row loaded as ciphertext, its key reaches the process-global cache before the flush. The hook decrypts every encrypted field and does not re-seal them, so they are stored as plaintext. Today both steps skip together.
   - Fix applied: `beforeUpdate` keeps `service.isEnabled()` as its decrypt condition until Phase 2 Step 5 removes the encrypt gate. Only the load-side hooks and `:618` move. One regression test (encrypted columns byte-identical after the update).
2. **B2 — first-write key provisioning was dropped.**
   - Spec said: write paths move to `getWriteDek`, and `getWriteDek` never provisions.
   - Code: `customEntityDoc.ts:32`, `customFieldValues.ts:75-80` and `secretStorage.ts:77-80` create the tenant key on the first write (`getDek() ?? createDek()`).
   - Effect: a tenant without a DEK would get `KMS_UNAVAILABLE` on its first custom-entity document, a 503 on its first encrypted custom field, and a web-search secret stored in the clear.
   - Fix applied: Phase 1 uses `getWriteDek() ?? createDek()` behind the unchanged `isEnabled()` write gates; `requireWriteDek` replaces the pair in Phase 2. The getter gate does not cover `createDek(`. One test per path.
3. **B3 — the OAuth pin wrapper turned a wrong key into a permanent `no_dek`.**
   - Spec said: the wrapper gains `getCachedTenantDek` (forwarded), and `undecryptable` needs "the KMS implements no `getCachedTenantDek`" or a cached key.
   - Code: `DerivedKmsService` has no `getCachedTenantDek` (`kms.ts:212-233`). Behind a wrapper that always defines it, an env-key-only install would report every unopenable grant as `no_dek`; `connectUnderLock` then answers `persist_failed` and never reaches `replaceUnreadable` (`grant-service.ts:779-784`).
   - Fix applied: the wrapper defines the optional members only when the wrapped KMS has them; the single-key test is now "implements no `getTenantReadDeks`"; one test behind the pin for each mode.

## ⚠️ Decisions for the spec owner

These are the only open items. Each has a recommendation; the spec text for the recommended option is short.

1. **Where the read-gate moves live ("reads follow the cache").**
   - Fact: with the gates moved in Phase 1 and the write side unchanged until Phase 2, a Vault-only outage has an interim state. Reads return decrypted values for tenants with a cached key while writes on the same instance still fail open. Decrypted values can then be copied into rows written in the clear (for example an audit snapshot).
   - (a) Keep in Phase 1 with the `beforeUpdate` exclusion and state the interim state.
   - (b) Keep in Phase 1 and require Phases 1 and 2 in the same release.
   - (c) Move the gate moves, the cache-only helper and their tests to Phase 2, next to "cache before health". **Recommended:** Phase 1 becomes smaller and matches its own promise ("no behaviour change for healthy setups"), and B1 cannot occur. The search-guard status signal (D18) stays in Phase 1.
2. **D19 under `force`.**
   - Fact: only `tillio` and `sync-shopify` read before they save. Eight other presets skip the read under `force` and save blind (`gateway-stripe/lib/preset.ts:143-150` and the same pattern elsewhere). "The stored blob is never overwritten" is therefore not true as written.
   - (a) Every preset inspects first, also under `force`. `force` then fails with `no-dek` during a Vault outage, where it works today.
   - (b) D19 covers the presets that read before saving; `force` on the others stays a full replacement from env values; the system-email presets stay out of scope. **Recommended** (no behaviour change for an explicit operator action).
3. **Merge order with #11514.**
   - Fact: the driver spec names the *enforcement* (#10648, Phase 2 here) "or a reviewed equivalent" as its prerequisite (`2026-11-25-pluggable-kms-drivers.md:157`), not Phase 1. #11514 and Phase 1 share `kms.ts` and the three preflight copies, with no overlapping hunks. #11514 is open, conflicting on `Dockerfile` and in human QA.
   - Order-neutral: Phase 1 starts on `main` now; whichever lands second rebases. **Recommended.**
   - Or keep "Phase 1 first", or "#11514 first" (then about twenty `kms.ts` references move, seven of them into `kms-driver-vault/client.ts`).
4. **An outer `credentials` layer that no key opens.**
   - Fact: the spec answers `no-dek` (503) whenever the outer field-level layer is still sealed. The inner envelope is normally sealed with the same tenant key, so after a wrong-key or changed env-key the outer check always wins: the admin `GET` and `PUT` answer 503 for good, and there is no `DELETE` route. Today the form loads empty and the admin can re-enter the credentials.
   - (a) Apply the envelope rule to the outer layer as well: try the read keys; `undecryptable` when the current key was in hand, else `no-dek`. **Recommended.**
   - (b) Keep "always `no-dek`".

## 📋 Readiness gate (Phase 1)

| # | Criterion | State | Evidence |
|---|---|---|---|
| R1 | Declared status | ✅ | "In progress — Phase 1 partly shipped" |
| R2 | No blocking open questions | ⚠️ | four owner decisions above |
| R3 | Traceability | ✅ | every Phase 1 Delta item has a named test; five rows added to Integration Coverage |
| R4 | Contracts defined | ✅ | `getWriteDek`, `resolveReadDeks`/`resolveWriteDek`, the status signal, the credentials reason rule (ordered list), the getter gate (file, pattern, allowlist) |
| R5 | Phases are deliverable | ✅ | "Depends on" and exit gate per phase; the Phase 1 gate now includes the BC entry and the repository test |
| R6 | Grounded in the codebase | ✅ | ten stale line references corrected; caller lists re-grepped and complete (see Audit limits) |

## 💥 Backward compatibility (Phase 1)

| Surface | Change | Class | Bridge / disclosure |
|---|---|---|---|
| `TenantDataEncryptionService.getDek`, `createDek` | `@deprecated`, results unchanged | deprecation | JSDoc, one runtime warning, `UPGRADE_NOTES.md`, removal no earlier than `0.14.0` |
| `KmsService.getTenantDek`, `createTenantDek` | not tagged; "do not call directly" JSDoc | none | repository test with allowlist |
| `TenantDataEncryptionService.getWriteDek`; `resolveReadDeks`, `resolveWriteDek`; `KmsService.resolveTenantWriteDek?` | new | additive | — |
| `decryptEntityPayload` options, `decryptIndexDocForSearch`, `decryptIndexDocCustomFields`, `DecryptCustomFieldOptions`, `resolveCiphertextGuard` | optional `status` | additive | behave as today without it |
| `QueryEncryptionService`, `EncryptedFieldNameSource` | optional `options` parameter | additive | — |
| `CredentialsEncryptionUnavailableReason` | gains `'undecryptable'`; `isCredentialsUndecryptableError` | additive | an exhaustive `switch` gets a new case |
| `LayeredCredentialRead` (`no_dek` kind) | reason narrowed to `'no-dek' \| 'sealed-while-disabled'` | type narrowing, module-internal | — |
| Credentials service `getRaw` / `resolve` / `saveField` | throw where they returned `{}` | **behaviour change** | dated BC entry and `UPGRADE_NOTES.md` in the Phase 1 PR, listing the consumers below |
| `PUT /api/integrations/:id/credentials` | 409 `CREDENTIALS_UNDECRYPTABLE` for a masked merge on an unopenable blob | new error on an existing route | same entry |
| Database schema, events, ACL, DI keys, widget spots, CLI commands | none | — | — |

Consumers that receive an error where they received `{}` (single tenant, for the BC entry): `integrations/lib/health-service.ts:102`, `payment_gateways/lib/descriptor-service.ts:68`, `gateway-service.ts:250`, `shipping_carriers/lib/shipping-service.ts:103`, `communication_channels/lib/system-email.ts:223`, `data_sync/lib/sync-engine.ts:697,931`, `data_sync/api/validate.ts:46`, the `storage-s3`, `gus-regon`, `sync-akeneo` and `gateway-autopay` routes, `webhooks/lib/integration-settings.ts:14`, `agent_orchestrator/lib/trace/otel/exportDestination.ts:115,143`, `integrations/lib/crud-form-outbox.ts:39`. The two cross-tenant loops (carrier webhook, inbound webhook endpoint) catch per candidate (D17).

No frozen or stable surface is broken. The Phase 1 dated entry has to be measured against the standalone harness budget together with every pending disclosure (lesson: check pending compatibility disclosures as a union); the spec now says so in the Phase 1 exit gate.

## ⚠️ Important findings (fixed in `b1d661ee10` unless marked)

- **Credentials reason rule had an ordering gap.** The disabled-mode check must come before the empty-list check (`NoopKmsService` returns an empty list), and a throwing lookup needs a named catch point. The spec now has one ordered list of six checks, used by `getRaw` and `readCredentialRowLayered`, and a walk-through per KMS shape.
- **Second cross-tenant loop.** `packages/webhooks/.../api/inbound/[endpointId]/route.ts:116-128` resolves credentials for every tenant's config outside its `try`. It follows D17 now (catch per config, report, continue), with a unit test.
- **`tillio` preset.** A kept blob falls through to the state upsert and a health check whose `resolve` would throw. It returns `skipped` right after the inspection.
- **Search-guard status for custom fields.** The signal had no path into the custom-field half of an index document. `decryptIndexDocCustomFields` and `DecryptCustomFieldOptions` gain the optional `status` (additive).
- **Per-call key cache.** The read and write variants of `resolveDekKey` shared one map entry that callers outside the file read (`reindexer.ts:685`, `query_index/cli.ts:221`). The write variant gets its own entry (`write:<tenantId>`).
- **Getter gates had no mechanism.** They are now one jest repository test, `packages/core/src/__tests__/encryption-key-getter-callers.test.ts`, with a receiver-form pattern and a per-file allowlist that is green on the current tree. When #11514 is on `main`, `kms-driver.ts` joins the allowlist.
- **Rotation oracle contradicted itself.** A derived-sealed value is re-sealed by rotation only when `--old-key` is the fallback key; otherwise it is reported, fails the command or raises `WRONG_KEY`. Phase 1 Step 3, the risk row and Phase 3 Step 3 now say the same.
- **Reads on a throwing lookup.** The helper, `getReadDeks` and `decryptEntityPayload` let the throw propagate as `getDek` does today; only `getWriteDek` returns `null`. An explicitly selected driver (#11514) has no cache-only mode; that is stated and left to the Phase 2 re-grounding.
- **Test doubles.** The `isEnabled()` fallback covers the gates only. Twenty test files stub `getDek` and six stub `createDek`; they gain `getReadDeks`/`getWriteDek` stubs in the Phase 1 PR (list at the end).

## 🔍 Minor (left for the implementation PR or a later phase)

- `saveField` has no in-repo caller; its tests are unit tests of the service.
- The admin page renders an empty form on a 503 because `loadCredentials` ignores a non-OK answer (`backend/integrations/[id]/page.tsx:513-539`). No overwrite risk (the `PUT` answers 503 too). An error state is a UI follow-up; the spec now says "the API answers 503".
- `NoopKmsService` with the toggle on costs one extra call per read, nothing else.
- Alignment item (4) with #11514 is only partly true: this spec's `absent` is #11514's `not_found`, #11514 has no `bad-route` class, and `VaultKmsClient.probe()` collides by name with the Phase 2 `probe()`. Phase 2 and 3 matter; to be corrected with decision 3.
- The user-docs section that Phase 2 Step 12 edits is renamed by #11514.

## Resolved since the earlier audits

| Audit | Finding | State on 2026-12-03 |
|---|---|---|
| 11-30 | No exit gates, no phase dependencies, no test oracle for banner and CLI (R3, R5) | resolved in the spec |
| 12-02 Phase 1, 1 | Cache-only rule missed `decryptEntityPayload` | resolved (one private helper); line now `:856` |
| 12-02 Phase 1, 2 | "Already current?" checks classified as decrypts | resolved (`getWriteDek`); oracle wording corrected today |
| 12-02 Phase 1, 3 | Search guard had no per-row signal | resolved (status object); custom-field half added today |
| 12-02 Phase 1, 4 | Credentials split could overwrite good credentials during an outage | resolved; ordering and pin-wrapper gaps closed today (B3) |
| 12-02 Phase 1, I1–I10 | `getWriteDek` cache-only, deprecation target, double fallback, pin wrapper, API-key re-seal, read path provisioning, preset callers, #11523, #11514, test file name | resolved; I3 and I4 refined today |
| 12-02 re-audit, B1 | `getRaw` second route to `{}` through the outer layer | resolved; decision 4 above asks whether "always `no-dek`" is the right answer |
| 12-02 re-audit, B2–B5 | D10 rollback, pin revocation, setup pin, subscriber key id (Phase 2) | resolved in the spec (D13–D16); not re-audited today |
| 12-02 re-audit, items 6–10 | Five mis-descriptions of current code | resolved |
| 12-02 re-audit, decisions | D17–D21 | recorded; D17 extended to the inbound webhook endpoint, D19 reopened as decision 2 |
| 12-02 re-audit | Merge order with #11514 | decided "Phase 1 first", but with a rationale the driver spec does not support; decision 3 |

## 📝 Spec completeness and repo rules

- Template: all required sections present, including Final Compliance Report and Changelog. The compliance report has to be re-dated after the owner decisions.
- Integration coverage: every Phase 1 API path has a named test; rows added for the inbound webhook endpoint, the `beforeUpdate` case, first-write provisioning and the getter gate.
- Canonical mechanisms: encryption helpers only; no raw `fetch`; errors recorded in a catch are also reported (`reportError`), including the two webhook loops.
- Tenant scope: the two cross-tenant loops report with the candidate's own tenant.
- i18n: one new key (`integrations.credentials.errors.undecryptable`) in the five `integrations` locales.
- No new entity, migration, ACL feature, event or DI key in Phase 1.

## 📋 Remediation plan

1. Owner answers the four decisions.
2. Spec: apply the answers (TLDR #11514 block, D19 and Delta wording, outer-layer rule, phasing of the gate moves), record them as D22–D25, re-date the Final Compliance Report, add the changelog entry.
3. Hand off Phase 1 to `om-implement-spec`. Suggested commit order: characterization tests → `kms.ts` helpers and exports → `getWriteDek` and the caller moves with the repository test → credentials split with the route, webhook and preset changes → status signal → (gate moves, if they stay in Phase 1) → BC entry and `UPGRADE_NOTES.md`.
4. Tell the #11514 author three things: allowlist `kms-driver.ts` in the getter gate, the `probe()` / `not_found` naming overlap, and that an explicit driver needs a rule for reads during an outage before Phase 2.

## 🧪 Audit limits

- Verified by reading code at `67e6432c32`: every caller list in Phase 1 Step 3 (`getDek`, `createDek`, `isEnabled` decrypt gates, `decryptEntityPayload`, `getEncryptedFieldNames`, raw `getTenantDek`/`createTenantDek`), the hook order, the three provisioning paths, the credentials service and route, the pin wrapper and its nine reader call sites, both webhook loops, the preset pattern, the three preflight copies (byte-identical), and the #11514 diff.
- Not executed: no test was run and no Vault outage was reproduced. The B1 effect is derived from the hook code and the characterization run the spec already cites (MikroORM 7.1.14), not from a new run.
- Open PRs that will move line numbers: #11456 (`subscriber.ts`), #11548 (`tenantDataEncryptionService.ts`, `policyMemo.ts`), #11514 (`kms.ts`). Re-grep at implementation time, as the spec already asks.
- Phases 2 and 3 were not re-audited.

## Appendix — test files that stub the legacy getters

`getDek` (20): `customers/api/people/__tests__/encrypted-custom-fields.pg.test.ts`; `auth/__tests__/cli-rotate-encryption.test.ts`, `cli-rotate-encryption-maintenance.test.ts`, `cli-rotate-encryption.integration.test.ts`; `audit_logs/services/__tests__/actionLogService.history.test.ts`, `actionLogService.apiKeySelfView.test.ts`; `dashboards/services/__tests__/widgetDataService.test.ts`; `query_index/__tests__/hybrid-engine.test.ts`; `entities/__tests__/cli-backfill-system-encryption.test.ts`, `cli-rotate-encryption.test.ts`, `cli-system-scope-guards.test.ts`; `entities/lib/__tests__/helpers.test.ts`; `agent_orchestrator/lib/webSearch/__tests__/secretStorage.test.ts`; shared `encryption/__tests__/customFieldValues.plaintext-fallback.test.ts`, `customFieldValues.test.ts`, `customEntityDoc.test.ts`, `indexDoc.custom-field-kinds.test.ts`; shared `crud/__tests__/custom-fields.test.ts`, `custom-fields.null-scope.test.ts`; shared `data/__tests__/engine.custom-entity-encryption.test.ts`.

`createDek` (6): `entities/lib/__tests__/helpers.test.ts`; `agent_orchestrator/lib/webSearch/__tests__/secretStorage.test.ts`; shared `data/__tests__/engine.custom-entity-encryption.test.ts`; shared `encryption/__tests__/customEntityDoc.test.ts`, `customFieldValues.plaintext-fallback.test.ts`, `customFieldValues.test.ts`.
