# Notify — 2026-12-17-r5-cg7-approval-routes

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T12:50:00Z — run started
- Brief: step CG7 of the eComm Release 5 re-landing plan — staff and portal purchase-approval routes, four ACL features and their default grants, the §9.2 approval error map.
- External skill URLs: none
- Claim run id: 0e0f7be4-f107-4c13-97d7-3ce19218260e
- Prerequisites verified on origin/main `50a0d1f9a1`: CG6 #12745 (service exports, audience helper, DI keys, validators, `optionalRequires: ['scheduler']`), CG3a #12743 (`creditAccountScopeFromContext`, `isUuidListParam`, credit features), shared `enforceCommandOptimisticLockWithGuards`, `runRouteMutationGuards` with `userFeatures?`, `serializeMoney`/`moneyInputSchema`, customer auth helpers, `userHasAllFeatures`, stream `recipientUserIds`, `portalLogin`/`createCustomerRoleFixture`, `withClient`.
- Owner answers (2026-12-17, RL-35): portal users see the merchant decision note (option a); no upgrade action (RL-3 does not apply).
- Decision: spec wins over the card (R4); differences 1–18 logged in PLAN.md. Every Step runs inline (one module, tightly coupled files).
- Test id TC-CGRP-034 verified free on origin/main and on CG3b's branch `feat/r5-cg3b-credit-adjust` (033 CG3b; 035/036 CG3a).
- Size target: ~1,350 code / ~1,600 test lines; split CG7-1/CG7-2 only if the diff passes about twice that.

## 2026-12-17T13:00:00Z — draft PR opened and claimed
- PR #12974 opened as a draft; atomic lock `refs/om-locks/pr-12974` (d9491d4510), claim comment 7806431424, assignee and `in-progress` verified.

## 2026-12-17T13:03:26Z — checkpoint 1 (Steps 1.1–1.5)
- Package tests 742 pass, package typecheck pass, module coupling 0 new pairs, i18n sync/usage/values pass, core guard suites 970 pass.
- Decision: two i18n keys beyond the card list — `customer_groups.errors.approvalAccessForbidden` (translated portal 403 instead of the untranslated `requireCustomerFeature` body) and `customer_groups.errors.approvalDeciderRequired` (an API key without a bound user cannot fill the uuid merchant decider column). Logged as differences 11 and 19 in PLAN.md.

## 2026-12-17T15:19:18Z — final gate, review, run end
- Final gate: validation.commands pass apart from 4 known machine-specific test tasks outside this diff; build:app needed the 16 GB retry; test:pg-integration 61/61 against testcontainers Postgres.
- Skipped: local Playwright TC-CGRP-034 run (machine shared with two other wave-5 gates); CI is its first run.
- om-auto-review-pr --autofix: no blockers or majors; comment review because self-approval is blocked. No fixes needed.
- PR #12974 labelled and flipped to ready for review; run complete.
