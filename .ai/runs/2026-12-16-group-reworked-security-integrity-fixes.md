# Execution Plan: Group Reworked Security & Data-Integrity Fixes

Date: 2026-12-16
Slug: `group-reworked-security-integrity-fixes`
Branch: `fix/group-reworked-security-integrity-fixes`
Base: `origin/main` (`a4d392b009`)
Maintainer BC Waivers: `@pkarw` (2026-12-16 Emergency Security Exceptions)
Supersedes: `#9600`, `#9683`, `#9690`, `#9793`
Closes: `#9110`, `#8328`, `#9101`, `#9017`, `#9112`

## Goal

Consolidate four maintainer-approved security and data-integrity rework PRs cleanly onto `origin/main`, resolving every outstanding review blocker/major/minor finding, preserving original contributor authorship (`Co-authored-by`), and shipping all BC Emergency Security Exception and upgrade disclosures strictly as per-PR fragments under `upgrade-notes/{unreleased,security-exceptions}/`.

## Scope

1. **Warranty claims portal permissions (`#9600`, Closes `#9110`)** — enforce live customer RBAC (`portal.warranty_claims.view`, `portal.warranty_claims.manage`, `portal.orders.view`) across all 15 portal route methods and page metadata, expose warranty portal features in customer role editor (5 locales), enforce atomic `PESSIMISTIC_WRITE` evidence-lifecycle lock on `PUT`/`DELETE` attachments, gate Replace/Delete UI buttons by both `canManage` and editable status, and fix integration fixtures (`#10215` `TC-WC-005`, `TC-WC-9743`). (`packages/ui` `InjectionSpot.tsx` is already fixed on `origin/main` via `85520dcc52` / `useOptionalPortalContext`.)
2. **Translations soft-delete preservation & undo reindex (`#9683`, Closes `#8328`, `#9101`)** — retain translations on owner soft delete, purge via scoped orphan cleanup on hard delete, reindex after translation undo with a transactional outbox for durable enqueue failure recovery, reconcile pre-upgrade unscoped reindex jobs during rolling upgrades via authoritative DB owner scope, validate authoritative event scope on both `cleanup` and `cleanup-retry` (and emit trusted scope from all `query_index.delete_one` producers), and serialize concurrent `query_index` refreshes with `pg_advisory_xact_lock` before reading translations.
3. **Messages attachment source authorization & email delivery auth (`#9690`, Closes `#9017`)** — fresh minimal fix on post-`#11545`/`#11942`/`#12513`/`#12695` `origin/main`: stamp server-only `uploadProvenance` on uploads, batch `assertAttachmentOwnersAccess` (`requireProtected`), enforce message attachment source authorization with copy-on-link fresh IDs/URLs (preserving `TC-API-MSG-025` purge semantics on own staging/draft copies), constrain undo relinking, recheck live `messages.email` + non-draft status in `send-email.worker.ts`, and read email attachment bytes via `attachmentService.readScoped`.
4. **Storage S3 tenant credential isolation (`#9793`, Closes `#9112`)** — fresh minimal fix on post-`#12513` `origin/main`: introduce explicit `credentialSource: 'tenant_integration'` provenance so operator-managed partitions (`settings`, IAM role / `workload_identity`, `credentialsEnvPrefix`) retain full support while tenant marketplace S3 credentials strictly require explicit `accessKeyId` + `secretAccessKey` at save time (`data/guards.ts`, `integration.ts`, `credential-secret-fields.ts`) and runtime (`S3StorageDriver`, `driver.ts`, `storage-validation.ts`, `di.ts` outside legacy `try/catch`, `health.ts`, standalone S3 routes, `signed-upload/[token]`, `quota-recovery`).

## Non-goals

- Do not edit `UPGRADE_NOTES.md`, `BACKWARD_COMPATIBILITY.md`, `.ai/lessons.md`, or commit `.ai/runs/*` from original PRs.
- Do not modify `packages/ui/src/backend/injection/InjectionSpot.tsx` (already resolved on `origin/main` by `#9878`).
- Do not touch `packages/core/src/modules/warranty_claims/__integration__/helpers/actionConflictFixtures.ts`.
- Do not close `#9600`, `#9683`, `#9690`, or `#9793` in this run.

## Implementation Plan

### Phase 1: Warranty claims portal customer-role permissions (#9600 / #9110)
- **1.1** Add `portal.warranty_claims.*` ACL/setup/i18n, `resolveAuthorizedLinkedCustomerAuth` (with RLS execution context), shared `isPortalEvidenceEditableStatus`, and `beforeLock` hook in `removeAttachmentRecord`.
- **1.2** Enforce portal RBAC on all 15 warranty portal route methods, atomic `PESSIMISTIC_WRITE` evidence-lifecycle lock on `PUT`/`DELETE` attachments, customer role editor options, and status-gated Replace/Delete buttons in portal UI.
- **1.3** Port/add unit & integration tests (including atomic lifecycle TOCTOU tests and `#10215` `TC-WC-005` + `TC-WC-9743` fixture fixes) and write upgrade-notes & security-exception fragments.

### Phase 2: Translations soft-delete retention & undo reindex (#9683 / #8328, #9101)
- **2.1** Add translation reindex outbox entity, migration, snapshot, privacy exemption, RLS table inventory, outbox helper, worker, and schedule seeding.
- **2.2** Implement soft-delete retention, authoritative event-scope validation on `cleanup` & `cleanup-retry` plus all `query_index.delete_one` producers, rolling-upgrade legacy reindex job reconciliation, and transactional outbox recording on translation save/delete/undo.
- **2.3** Serialize concurrent `query_index` refreshes with `acquireQueryIndexRefreshLock` (`pg_advisory_xact_lock`) before reading translations while preserving `origin/main` `searchEventScope`.
- **2.4** Port/add unit & integration tests (legacy job reconciliation, outbox recovery after rejected enqueue, cleanup scope mismatch, concurrent refresh lock) and write upgrade-note fragment.

### Phase 3: Messages attachment source authorization & email auth (#9690 / #9017)
- **3.1** Add server-only `uploadProvenance` stamping on attachment upload and batched `assertAttachmentOwnersAccess` (`requireProtected` / `requireParentEntityAccess`).
- **3.2** Enforce batched message attachment source authorization, copy-on-link with fresh IDs/URLs (preserving `TC-API-MSG-025` purge semantics), safe undo constraints, `send-email.worker.ts` live `messages.email` + draft checks, and `email-sender.ts` `readScoped` byte reads.
- **3.3** Add/update unit & integration tests (`uploadProvenance`, `attachments.security`, `email-sender`, `send-email.worker`, `TC-API-MSG-9017`) and write upgrade-notes & security-exception fragments.

### Phase 4: Storage S3 tenant credential isolation (#9793 / #9112)
- **4.1** Add strict `tenantS3CredentialsSchema`, `buildTenantS3DriverConfig` (`credentialSource: 'tenant_integration'`), `storage_s3.explicit-tenant-credentials` mutation guard, UI `integration.ts` + `credential-secret-fields.ts` updates, and 5-locale i18n.
- **4.2** Enforce fail-closed `credentialSource === 'tenant_integration'` checks across `S3StorageDriver`, `driver.ts`, `storage-validation.ts`, `di.ts` (outside legacy `try/catch`), `health.ts`, standalone S3 routes, `signed-upload/[token]`, and `quota-recovery`, preserving operator-managed IAM/ambient/`credentialsEnvPrefix` partitions.
- **4.3** Add/update `storage-s3`, `integrations`, and `apps/mercato` route tests and write upgrade-notes & security-exception fragments.

### Phase 5: Validation, PR finalization, and `om-auto-review-pr --autofix`
- **5.1** Run the full ordered local validation gate, changed-file ESLint, upgrade-notes fragment check, finalize PR body & labels, run `om-auto-review-pr --autofix` until clean, post summary & manual QA comments, promote draft to ready, release lock, and clean up worktree.

## Risks

- **Lock ordering under concurrent mutations:** Both warranty evidence `PUT`/`DELETE` (`WarrantyClaim -> Attachment`) and `query_index` refresh (`om:qi:refresh:... -> owner FOR SHARE -> entity_indexes -> om:st:...`) enforce strict lock hierarchies to prevent AB-BA deadlocks.
- **Migration & RLS inventory parity:** Phase 2.1 adds `entity_translation_reindex_outbox`; migration file, MikroORM snapshot, `privacy.ts`, and `tableInventory.generated.ts` must stay in sync (`yarn generate` + `node scripts/generate-rls-table-inventory.mjs`).
- **BC Emergency Security Exceptions:** Items 1, 3, and 4 intentionally tighten security boundaries with `@pkarw` waiver; documented solely via `upgrade-notes/{unreleased,security-exceptions}/*.md` fragments referencing the new PR number.

## Progress

PR: #12788

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Warranty claims portal customer-role permissions (#9600 / #9110)

- [x] 1.1 Add warranty portal ACL/setup/i18n, RLS-safe auth guard, editable status helper, and storageReferences beforeLock hook — 627ae38a8a
- [x] 1.2 Enforce portal RBAC on all 15 routes, atomic evidence lifecycle lock, role editor options, and portal UI gating — 09bddcae70
- [x] 1.3 Port/add unit & integration tests, fix TC-WC-005/TC-WC-9743 fixtures, and add warranty upgrade-notes fragments — 7f189e4e66

### Phase 2: Translations soft-delete retention & undo reindex (#9683 / #8328, #9101)

- [x] 2.1 Add translation reindex outbox entity, migration, snapshot, RLS inventory, helper, worker, and schedule seeding — dc3ef6c928
- [x] 2.2 Implement soft-delete retention, authoritative cleanup event scope, legacy reindex job reconciliation, and outbox recording — efca90abe8
- [x] 2.3 Serialize concurrent query_index refreshes with advisory lock before reading translations — c8906ba44c
- [x] 2.4 Port/add translation/query_index tests and add translation upgrade-note fragment — ec8a6c9fdf

### Phase 3: Messages attachment source authorization & email auth (#9690 / #9017)

- [x] 3.1 Add server-only uploadProvenance stamping and batched assertAttachmentOwnersAccess — bb7242d89e
- [x] 3.2 Enforce message attachment source auth, copy-on-link fresh URLs, safe undo, worker messages.email check, and readScoped email bytes — ce5a4e8591
- [x] 3.3 Add/update messages/attachments tests and add messages upgrade-notes fragments — f32d6a7782

### Phase 4: Storage S3 tenant credential isolation (#9793 / #9112)

- [x] 4.1 Add strict tenant S3 schema, credential builder, mutation guard, UI schema/form updates, and 5-locale i18n — 287d538060
- [x] 4.2 Enforce fail-closed tenant_integration checks across driver, enhancer, health, routes, and worker while preserving operator IAM/ambient partitions — 181ac02df8
- [x] 4.3 Add/update storage-s3, integrations, and app route tests and add storage-s3 upgrade-notes fragments — 785c599aed

### Phase 5: Validation, PR finalization, and review

- [x] 5.1 Run full validation gate, finalize PR & labels, complete om-auto-review-pr --autofix, promote ready, and clean up — b87e8ad132
