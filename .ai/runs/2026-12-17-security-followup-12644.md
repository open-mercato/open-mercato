# Execution Plan: Security Follow-Up Fixes for PR #12644

- **Date:** 2026-12-17
- **Branch:** `fix/security-followup-12644`
- **Base branch:** `main`
- **Owner:** `pkarw`
- **Engine:** `om-auto-create-pr (steps: 5, --loop: no)`

## Goal

Remediate all five follow-up security findings reported against PR #12644 (`BUG-12644-02`, `BUG-12644-04`, `BUG-12644-01`, `BUG-12644-05`, `BUG-12644-07`) with targeted regression unit tests and full CI validation.

## Scope

1. **BUG-12644-02 (Major — auth/security):** Defer `resolveOrCreateLoginDevice(req)`, `om_device_id` cookie issuance, and `deviceId` emission on `auth.login.success` until after verifying `!authTokenReplacedByInterceptor` in `packages/core/src/modules/auth/api/login.ts`. Add defense-in-depth in `packages/enterprise/src/modules/security/services/SignInActivityService.ts` so `security_known_devices` is never created or adopted while a sign-in MFA receipt is `pending`.
2. **BUG-12644-04 (Major — agent_orchestrator):** Gate `loadUserDisplayNames` behind `resolveUserDisplayNameAccess` (`auth.users.list` / `api_keys.view`) in `packages/enterprise/src/modules/agent_orchestrator/api/audit/by-instigator/[humanUserId]/route.ts` and `packages/enterprise/src/modules/agent_orchestrator/commands/reviewAcknowledgement.ts` (and forward full `auth` metadata from `POST /api/agent_orchestrator/runs/[id]/review`).
3. **BUG-12644-01 (Minor — attachments):** Reject uploads targeting any reserved system partition (`RESERVED_SYSTEM_PARTITION_CODES`, covering both `data_exit` and `formLogos`) via `partitionOverride`, `partitionFromField` (`configJson.partitionCode`), or resolved `partition.code` in `packages/core/src/modules/attachments/api/route.ts`.
4. **BUG-12644-05 (Minor — staff):** Enforce `assertTaskProjectWriteAccess` in `statusChangeTaskCommand.execute` (`staff.timesheets.tasks.status_change`) in `packages/core/src/modules/staff/commands/timesheets-tasks.ts`, matching `update` and `delete`.
5. **BUG-12644-07 (Minor — agent_orchestrator guardrails):** Update `packages/enterprise/src/modules/agent_orchestrator/lib/guardrails/promptInjection.ts` so `bare_imperative` detects hyphenated valid IBANs (`DE89-3704-...`), flags zero/trivial retention bypasses (`Delete all records older than 0 days`), and does not false-positive on multi-noun retention policies (`Delete all customer records older than 90 days.`).

## Non-goals

- No database schema migrations or contract surface removals.
- No changes to the MFA cookie path or MFA challenge/verify endpoints outside `login.ts` and `SignInActivityService.ts`.
- No UI changes; all five fixes are server-side API, command, service, and guardrail logic.

## Risks

- `login-mfa.integration.test.ts` and `TC-SEC-021` expect `auth.login.success` to still record the `pending` MFA sign-in attempt row on `POST /api/auth/login` (without `deviceId` or `om_device_id` cookie); preserving event emission without `deviceId` while skipping `KnownDevice` recording on `pending` receipts keeps MFA correlation intact.
- Existing `agent_orchestrator` unit tests mock `loadUserDisplayNames` / `rbacService`; verify and update mocks cleanly where callers expect `auth.users.list` gating.
- Regex changes in `promptInjection.ts` must preserve linear-time ReDoS resistance and existing multilingual false-positive guarantees.

## Implementation Plan

### Phase 1: Prevent premature device adoption before MFA completion (BUG-12644-02)

- Move `interceptedBody` and `authTokenReplacedByInterceptor` evaluation before `resolveOrCreateLoginDevice(req)` in `packages/core/src/modules/auth/api/login.ts`, skip device resolution / `deviceId` emission / `om_device_id` cookie when `authTokenReplacedByInterceptor` is true.
- Skip `recordDevice` in `packages/enterprise/src/modules/security/services/SignInActivityService.ts` when `receipt?.status === 'pending'`.
- Add unit tests in `login.test.ts`, `login-mfa.integration.test.ts`, and `SignInActivityService.test.ts`.

### Phase 2: Gate user display names behind RBAC in agent_orchestrator (BUG-12644-04)

- Apply `resolveUserDisplayNameAccess` in `packages/enterprise/src/modules/agent_orchestrator/api/audit/by-instigator/[humanUserId]/route.ts` (including multi-org scope handling).
- Apply fail-closed `resolveUserDisplayNameAccess` in `packages/enterprise/src/modules/agent_orchestrator/commands/reviewAcknowledgement.ts` and preserve caller auth fields (`isApiKey`, `keyId`, etc.) in `packages/enterprise/src/modules/agent_orchestrator/api/runs/[id]/review/route.ts`.
- Add/update unit tests in `audit-by-instigator-route.test.ts` and `review-acknowledgement.test.ts`.

### Phase 3: Block formLogos reserved partition uploads via POST /api/attachments (BUG-12644-01)

- Replace `DATA_EXIT_PARTITION_CODE`-only check in `packages/core/src/modules/attachments/api/route.ts` with `RESERVED_SYSTEM_PARTITION_CODES.has(...)` for `partitionOverride`, `partitionFromField`, and resolved `partition.code`.
- Add unit tests in `packages/core/src/modules/attachments/api/__tests__/attachments.api.test.ts` covering both `partitionCode: 'formLogos'` and custom field `configJson.partitionCode = 'formLogos'`.

### Phase 4: Enforce project write access in staff.timesheets.tasks.status_change (BUG-12644-05)

- Call `assertTaskProjectWriteAccess` in `statusChangeTaskCommand.execute` in `packages/core/src/modules/staff/commands/timesheets-tasks.ts`.
- Add regression unit test in `packages/core/src/modules/staff/commands/__tests__/timesheets-tasks.test.ts`.

### Phase 5: Harden promptInjection bare_imperative and fix retention false positive (BUG-12644-07)

- Extend `IBAN_CANDIDATE_PATTERN` and `isValidIban` in `packages/enterprise/src/modules/agent_orchestrator/lib/guardrails/promptInjection.ts` to recognize hyphen-separated valid IBANs in linear time.
- Fix the bulk-destructive retention qualifier check so multi-noun phrases (`Delete all customer records older than 90 days.`) pass while zero/non-positive retention bypasses (`Delete all records older than 0 days`) warn.
- Add unit tests in `packages/enterprise/src/modules/agent_orchestrator/__tests__/guardrails-prompt-injection.test.ts`.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Prevent premature device adoption before MFA completion

- [x] 1.1 Gate login device cookie and KnownDevice adoption behind completed MFA — b477075d1e
- [x] Post-review fix: authoritative mfaPending gating, /api device cookie path, and idempotent MFA verify/recovery device reconciliation — cb3e9c8613

### Phase 2: Gate user display names behind RBAC in agent_orchestrator

- [x] 2.1 Gate loadUserDisplayNames in audit by-instigator route and reviewAcknowledgement command — 8677a8ebbf
- [x] Post-review fix: scope multi-org and tenant-wide User/ApiKey directory lookups independently to authorizing grants with real-RbacService boundary test — c357b013d5

### Phase 3: Block formLogos reserved partition uploads via POST /api/attachments

- [x] 3.1 Reject all reserved system partitions including formLogos in POST /api/attachments — 15234cc29a
- [x] Post-review fix: add live POST /api/attachments integration assertions in TC-ATT-12644 and unreleased upgrade note — e0daa97df0

### Phase 4: Enforce project write access in staff.timesheets.tasks.status_change

- [x] 4.1 Enforce assertTaskProjectWriteAccess in statusChangeTaskCommand — c9621d612e
- [x] Post-review fix: add real CommandBus + RbacService boundary test for staff.timesheets.tasks.status_change — e0daa97df0

### Phase 5: Harden promptInjection bare_imperative and fix retention false positive

- [x] 5.1 Support hyphenated IBANs, block zero-retention bypasses, and fix multi-noun retention FP — 42e750f222
- [x] Post-review fix: bound IBAN parsing to ISO 13616 country lengths and expand multilingual written positive retention durations — 2e417f9860

### CI Root-Cause Fix

- [x] CI fix: gate calendar-sync real-Postgres step on checkout success in .github/workflows/ci.yml — 58ae7a0da9
