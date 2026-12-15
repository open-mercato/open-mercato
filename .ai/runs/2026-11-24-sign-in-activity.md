# Implement Sign-in activity

Source doc: .ai/specs/enterprise/2026-11-13-sign-in-activity.md

Refs #9435

## Goal

Record tenant-scoped staff sign-ins, let admins and staff review their respective history, and deliver optional new-device alerts.

## Scope

Implement the four phases in the design. E1 (GDPR erasure registration) remains the design’s tracked follow-up. Include the required manual erasure and replay-suppression runbook.

## Decision and risks

The maintainer directed autonomous continuation after the Phase 1 delivery change was identified for approval. Proceed with durable login events and queue-only delivery for persistent subscribers. Audit existing consumers and document worker prerequisites and retention for queue and webhook copies before rollout. Preserve the login HTTP contract. Actual deployment privacy and queue capacity checks belong to the operator rollout. The current codebase already fails closed on unexpected MFA errors. Preserve that behavior even where the original spec describes a fail-open fallback. Audit-only failures preserve the existing authentication outcome.

## Progress

PR: #10541

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: OSS seam

- [x] 1.1 Add a `resolveLoginClientMeta(req, container)` helper in `packages/core/src/modules/auth/lib/` returning `{ ip, userAgent, occurredAt }` (take `occurredAt` at emission, not request start) via `getClientIp(req, rateLimiterService.trustProxyDepth)` (service resolved from the container, `null` ip when unavailable) and a 512-char truncated `user-agent`. Unit test: depth 0 → null ip; depth 1 with `X-Forwarded-For` → client ip; long UA truncated. — 7febe2dde1
- [x] 1.2 Generate the stable `attemptId` (existing session UUID on success; fresh server UUID on failure) once and pass it with the meta into every `emitAuthEvent` emission, including the new `role_denied` one, in `auth/api/login.ts`; add `userId/tenantId/organizationId` to failures when `user` resolved; emit `auth.login.failed` with `reason: 'role_denied'` before the `requiredRoles` 403. Pass `{ persistent: true, skipPersistentSubscribersInline: true, tenantId, organizationId }` on every emission, with canonical resolved scope (null for unknown users), and report enqueue failures without PII. Unit tests assert payloads and options for success, `invalid_password`, `invalid_credentials`, `account_deactivated`, `role_denied`; response bodies and status codes unchanged. Verify persistent consumers execute only through queue dispatch in both single-delivery modes, non-persistent consumers remain inline, retries preserve identity, unknown-email input cannot supply trusted tenant scope, and enqueue failures are reported. Obtain the delivery-semantics approval described above before runtime changes. — 5e1b5ca0f3
- [x] 1.3 Document delivery timing/retry changes, worker prerequisites, queue/dead-letter/webhook PII retention and purge/replay operations in `UPGRADE_NOTES.md` and operator docs; audit exact/wildcard consumers and verify the deployment privacy gate. Document the new optional fields in `apps/docs` events reference and `auth` AGENTS.md events list. — 5e1b5ca0f3

### Phase 2: Persistence

- [x] 2.1 `security/lib/user-agent.ts` parser + table-driven unit tests (Chrome/Edge/Firefox/Safari/Opera/Samsung, Windows/macOS/iOS/iPadOS/Android/Linux/ChromeOS, bots, empty). — 7512cfcaa9
- [x] 2.2 `SignInAttempt`, `KnownDevice`, MFA receipt and notification intent entities, plus nullable `MfaChallenge.signInAttemptId`, `security/encryption.ts` map, `yarn db:generate` → keep only the intended tables/column migration + snapshot. `yarn generate`. — b8adf01a0a
- [x] 2.3 `security/lib/sign-in-activity-config.ts` reading the three env vars with `parseBooleanWithDefault` and clamped ints; mirror into `.env.example` + template. — 1465cfb56a
- [x] 2.4 `subscribers/sign-in-activity-success.ts`, `sign-in-activity-failed.ts` and `sign-in-activity-mfa-verified.ts` (`persistent: true`), shared `SignInActivityService` registered in `di.ts`. Unit tests: scoping, unresolved failure skipped, atomic new-device upsert (two concurrent calls → one new), exact MFA correlation, reversed delivery, duplicate events, missing identity handling and disabled switch no-op. Extend the MFA interceptor and optional challenge-creation argument; atomically persist/project MFA receipts during challenge creation and verification. Unit-test the policy snapshot and typed interceptor matrix: enforcement off + no methods → `not_required`; enforcement on + no compliant methods → `enrollment_required`; emergency bypass → `bypassed`; active compliant methods → `pending`. A provider-unavailable error (also 400), database failure, invalid claims and unavailable service leave `unknown` and each calls `reportError` with the specified stable code and no PII. Assert unchanged HTTP responses, enrollment redirects and receipt-write failure reporting; exercise receipt-before-attempt and attempt-before-receipt order. Never select latest pending attempts. — 5e1b5ca0f3
- [x] 2.5 Retention worker + single global stable-UUID schedule (soft-optional scheduler); unit test batch deletion, known-device pruning, window clamp and idempotent registration. — eb48a1aff0

### Phase 3: Admin page

- [x] 3.1 ACL feature `security.sign_ins.view` + `defaultRoleFeatures` for admin; `yarn generate`. — 66ba46c9d9
- [x] 3.2 `GET /api/security/sign-ins` and `/[id]` with zod query, scoping and OpenAPI. Unit tests for filter → hash mapping and scope clauses. — 918fef4194
- [x] 3.3 `/backend/security/sign-ins` page, filters, drawer, menu entry, `security.sign_ins.list` extension host, i18n (5 locales). — 32caa9c433
- [x] 3.4 Integration tests TC-SEC-016/017/019 (admin assertions only), TC-SEC-020/021 and the persistence/MFA portion of TC-SEC-022. Profile assertions wait for Phase 4. — 47414a07b1

### Phase 4: Profile + notification

- [x] 4.1 `GET /api/security/profile/sign-ins` + unit tests. — 918fef4194
- [x] 4.2 `profile-recent-sign-ins` injection widget into `security.profile.sections`; i18n. — 32caa9c433
- [x] 4.3 Notification type `security.sign_in.new_device` + atomic intent creation inside `recordSignInAttempt`, retryable delivery worker and recovery sweep using deduplicated `createBatch`; failure injection at every durable boundary, including notification commit before acknowledgement. — 32caa9c433
- [x] 4.4 Integration tests TC-SEC-016/017/019 (profile assertions), TC-SEC-018 and the notification/recovery portion of TC-SEC-022; assert persisted notification body/metadata contain no IP, email or raw UA. Update enterprise README spec table. — 47414a07b1


## Validation

Local runner. Package and production app builds, code generation, monorepo typecheck (42 tasks), and the full unit suite (51 tasks) passed. The focused checks covered the translation catalogues, template parity, notification registry, classic DI registration, and exact-count DataTable pagination.

Eleven Playwright scenarios passed across two isolated runs. The manual queue run passed the browser cases and forced rollback/recovery cases. The managed-worker rerun passed role denial and both concurrent MFA completion orders. The first shared-port QA attempt was discarded after a port collision.

Independent review approved after the fixes. [Browser screenshots](https://github.com/open-mercato/open-mercato/pull/10541#issuecomment-7137088184) show the admin list, drawer, and profile history. The original verification covered mapped MFA challenges. The review follow-up also projects successful recovery-code completion onto the exact session attempt.

## Main integration & CI / autofix readiness (2026-12-14)

- Merged `origin/main` (`b93b465707`) and resolved all 19 conflicts across auth login, customer-portal MFA (`MfaVerificationService`, `entities.ts`, `setup.ts`, `index.ts`, `injection-table.ts`), security i18n (sorted across all 5 locales), `integration.ts`, `notification-delivery.mdx` (96 types), migration snapshot, and RLS table inventory.
- Migrated the upgrade note out of `UPGRADE_NOTES.md` into `upgrade-notes/unreleased/2026-12-14-durable-staff-login-events.md` to satisfy `scripts/check-upgrade-notes-fragments.mjs`.
- Extended `packages/enterprise/src/modules/security/privacy.ts` and `lib/privacy.ts` to cover `security_sign_in_attempts`, `security_known_devices`, `security_sign_in_mfa_receipts`, and `security_sign_in_notification_intents` for GDPR subject count/export/erase and `auth.user.deleted` cleanup (`privacy-table-coverage.test.ts` passes).
- Added `principalType: PrincipalType.USER` filtering to `subscribers/sign-in-activity-mfa-verified.ts` (`mfa-principal-filter-coverage.test.ts` passes).
- Addressed the High/major review finding in `MfaVerificationService.verifyRecoveryCode`: the audit challenge lookup/update transaction is now isolated as audit-only so a DB/commit failure never fails an already-consumed recovery code, reports a sanitized error, and queues persistent `security.mfa.verified` reconciliation by `signInAttemptId` (covered by unit and `/api/security/mfa/recovery` route regression tests).
- Verified compatibility with `om-auto-review-pr --autofix` and `om-auto-qa-pr --autofix`: PR #10541 is a same-repository branch (`open-mercato/open-mercato`) authored by `pkarw` (`author_association: MEMBER`, trusted and not in `excludeAuthorAssociations`), all local validation gates pass (package builds, `yarn generate`, i18n sync/values/usage, template sync, upgrade-notes guard, scoped typecheck across `shared`/`events`/`webhooks`/`core`/`enterprise`/`cli`/`app`, core guards, auth/events/webhooks/RLS/security unit suites).
- Remaining remote-only CI blocker: commit `7b01a0349e` on `origin/feat/sign-in-activity` was authored by `Codex <noreply@openai.com>`, which triggers Enterprise Contribution Guard (`guard`) and `license/cla` until rewritten to an allowlisted maintainer author with force-push approval.
