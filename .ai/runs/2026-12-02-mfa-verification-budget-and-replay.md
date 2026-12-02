# Execution plan — MFA verification budget and replay protection

Adopted from PR #9642 on 2026-12-02. PR author is the Open Mercato maintenance app.

## Goal

Preserve the tenant-scoped verification budget and TOTP replay protection specified for issue #9153 while integrating current main.

## Scope

Resolve the conflicting MFA service, provider, tests, and notification documentation. Verify the merged behavior with the configured checks and scoped browser QA.

## Non-goals

This run excludes release branch updates, human QA sign-off, and merging the PR.

## Evidence and assumptions

The PR description, issue #9153, and .ai/specs/enterprise/2026-11-16-mfa-verification-budget-and-replay.md define the behavior. The conflict resolution retains the newer localized setup errors and keeps enrollment counter persistence intact. Existing hosted results apply to the prior head.

## Risks

Authentication behavior and database migration require current-head verification and the existing human QA gate.

## Progress

> Convention: pending steps use unchecked boxes. Append the commit SHA when a step lands. Keep step titles stable.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Implement and test the MFA verification budget and TOTP replay protection — 6a1c63bdf0

### Phase 2: Integrate and verify

- [x] 2.1 Resolve main conflicts and pass the scoped security suites — 9f3f2b9d40
- [x] 2.2 Verify the updated branch with configured validation and review — 7d75733f66
- [x] 2.3 Verify the affected MFA flows in the browser — 7d75733f66

## Verification

- Local package builds and generation, translation checks, typecheck, app build, and template parity passed. The full workspace test run passed all 55 tasks after passing a short temporary directory through Turbo on macOS.
- The focused enterprise security run passed 630 tests, including the PostgreSQL MFA suite. Environment-gated tests retained their normal skips.
- Disposable Chromium passed all six scenarios from TC-SEC-003 and TC-SEC-014. Separate browser checks exercised transient lookup errors and recovery on both settings pages. [QA evidence](https://github.com/open-mercato/open-mercato/pull/9642#issuecomment-7344335413).
- The subsequent merge from main added documentation and prototypes only. The tested application source is identical.
- The implementing-agent review was recorded on the PR. Hosted checks on the final head, independent maintainer review, and human QA remain merge gates.
