# Execution plan — retire customer portal reset links after password changes

Source doc: .ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md

## Goal

After a customer portal password is set — by the customer (portal password change), by staff (admin reset-password) or through a reset link (reset-confirm) — every other outstanding password reset link for that customer stops working. Issuing a new reset link retires the earlier unused ones.

## Scope

- `packages/core/src/modules/customer_accounts/services/customerUserService.ts` — `updatePassword` deletes the user's unused `CustomerUserPasswordReset` rows in the caller's transaction, before writing the `customer_users` row.
- `packages/core/src/modules/customer_accounts/services/customerTokenService.ts` — `createPasswordReset` deletes the user's earlier unused reset rows and inserts the new one in one transaction, without locking the user row.
- Unit tests for both services; a PostgreSQL test (testcontainers, `OM_PG_INTEGRATION=1`) covering the three write paths, isolation across users and tenants, failed changes, and redemption racing a password change.
- Upgrade note in `upgrade-notes/unreleased/` and a Migration & Backward Compatibility entry in SPEC-060.

Model: Core staff auth (#12212, #12266) retires `PasswordReset` rows with `usedAt: null` when a password is set.

### Lock order

Every customer credential flow locks the `customer_users` row before any reset row (the Core staff auth approach). Reset confirmation locks the user row before consuming its link; `updatePassword` locks (`FOR UPDATE`) and writes the user row, then deletes links; issuance inserts the new link (foreign key key-share lock on the user row) before deleting older ones and takes no explicit user lock.

Decision change (review finding, 2026-12-14): the brief asked to delete links before the user write because reset confirmation locked its link first. Reviewer reproduction and PostgreSQL tests showed that order deadlocks with a second live link, with two concurrent redemptions, and with email verification (which locks the user row first) against a password change or link issuance. Reordering reset confirmation to lock the user row first removes all of them; issuance still takes no explicit user lock.

## Non-goals

- Retiring magic links on password change.
- Guaranteeing exactly one live reset link when two reset requests run concurrently.
- CLI `mercato auth set-password` (#12550).
- No schema change, no API or event contract change.

## Implementation Plan

### Phase 1: Retire links in the services

1. `updatePassword` deletes unused reset rows before the user write; unit tests.
2. `createPasswordReset` retires earlier unused links in a transaction; unit tests.

### Phase 2: PostgreSQL coverage

1. PostgreSQL test: three write paths, other users/tenants keep links, failed change keeps links, redemption concurrent with a password change neither deadlocks nor revives a link.

### Phase 3: Docs

1. Upgrade note and SPEC-060 Migration & Backward Compatibility entry plus changelog.

### Phase 4: Review fixes

1. Lock the user row first in every credential flow; PostgreSQL tests for each reviewer-reproduced deadlock.
2. Lock the user row in `updatePassword` so a concurrently issued link cannot outlive a password change.

## Risks

- Anonymize/hard delete (`CustomerUserService.anonymize`/`hardDelete`, `lib/privacy.ts`) delete child rows before the user row and can already deadlock with credential flows on main; out of scope, follow-up candidate.
- Email verification with a supplied password (`api/email/verify.ts`) also calls `updatePassword` and therefore also retires reset links. Intended: any password set retires older links.

## Progress

PR: #12569

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Retire links in the services

- [x] 1.1 updatePassword retires unused reset links before the user write — cbae551ee65
- [x] 1.2 createPasswordReset retires earlier unused links — 83ecef9439e

### Phase 2: PostgreSQL coverage

- [x] 2.1 PostgreSQL test for write paths, isolation, failures and concurrency — 66fdae2c016

### Phase 3: Docs

- [x] 3.1 Upgrade note and SPEC-060 compatibility entry — a36d010050c

### Phase 4: Review fixes

- [x] 4.1 Lock the user row first in every credential flow; concurrency tests — f048a733e90
- [x] 4.2 Lock the user row in updatePassword so concurrent issuance cannot outlive a password change — 30eff03a120
