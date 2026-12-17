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
