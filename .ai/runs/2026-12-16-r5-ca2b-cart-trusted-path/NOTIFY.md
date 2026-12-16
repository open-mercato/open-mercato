# Notify — 2026-12-16-r5-ca2b-cart-trusted-path

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T09:15:00Z — run started
- Brief: step CA2b of the eComm Release 5 re-landing — trusted `cart.create` resolves the named buyer through `resolveForBuyer` with the §6a.4 absence/refusal answers, a system context creates `pay_link` carts only (guest fallback), and pay-link lines can carry a merchant-fixed `unit_price_override` that no re-price overwrites.
- External skill URLs: none
- Prerequisites verified on origin/main (`60340bed37`): `resolveForBuyer?` (F3), `buildTrustedCommandContext` + `CommandRuntimeContext.systemActor`/`tenantId` (F1), `tryResolve`, `MoneyColumns`, `assertBuyerIdentityChangeAllowed` + `lib/customerSession.ts` (CA2 #12567), `cartCommandRaceHarness.ts` (CA0b).
- Decision: D-CA2b-1 = A (owner, RL-22, 2026-12-16): `MoneyColumns` + basis column; input `{ amount: Money, basis }`.
- Decision: branch prefix `feat/` (new capability).
- Environment: the shared disk filled during the first `yarn install` (several wave-4 worktrees installing at once); install re-run once space returned.

## 2026-12-16T10:40:00Z — checkpoint 1 (Steps 1.1–1.5)
- PR #12746 opened as draft and claimed (lock `refs/om-locks/pr-12746`, comment 7765222316).
- Cart unit suite and typecheck green; real-PG suites skipped locally (no `OM_PG_INTEGRATION`).
- Decision: override checks also refuse an unknown basis and a negative amount (400); re-price keeps the stored tax rate when the catalog resolves none; a plain add/bulkAdd merging into an override line keeps the override (PLAN "Implementation decisions").
- Environment: the shared session scratchpad was wiped by a parallel run mid-session; logs moved to the worktree's ignored `.ai/tmp/ca2b/`.

## 2026-12-16T13:39:12Z — final gate and review
- Final gate: `validation.commands` green except `yarn test`, whose 4 failing tasks are host noise in packages this PR does not change (load-bound timing in cli/core/promotions, Polish locale in core, bwrap in create-mercato-app); `build:app` passes at CI's 12 GB heap and runs out of heap at the 8 GB local default. Comment 7772174735.
- Review (`om-auto-review-pr --autofix`, independent reviewer subagent): changes requested — M1 override lines stored one unit side only, so promotions read the other as `0`; m2 override privilege not scoped to the cart's tenant/org. Fixed in Step 3.1-review-fix; re-review approved.
- Decision: `cart.merge` dropping an override (review m1) is deferred to CH3 — refusing non-storefront merge sources vs carrying the override over is a merge-contract choice outside this slice; recorded in the spec changelog rev 10.12.
- Subagent delegation: one independent code reviewer (review + delta re-review).

## 2026-12-16T13:40:29Z — run end
- PR https://github.com/open-mercato/open-mercato/pull/12746 marked ready; labels `merge-queue`, `feature`, `needs-qa`, `priority-medium`, `risk-high`. Summary comment 7772661500, manual QA comment 7772654222.
- Lock released after this commit.
