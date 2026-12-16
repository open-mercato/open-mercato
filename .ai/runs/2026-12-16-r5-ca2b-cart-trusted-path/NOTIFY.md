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
