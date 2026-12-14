# Notify — 2026-12-14-r5-ca2-cart-identity-binding

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T15:24:16Z — run started
- Brief: step CA2 of the eComm Release 5 re-landing — an identified basket answers on every `/api/cart/current/*` route, and as the merge `sourceToken`, only to its own buyer's customer session (D-R5-21).
- External skill URLs: none
- Prerequisites verified on origin/main (`cdd9407c10`): `extendOnly` in commands/lock.ts and lib/sessionBinding.ts (CA1 #12389); `assertCartTokenHashUnchanged` in lib/token.ts and the in-lock `sourceToken` hash re-check in commands/merge.ts (CA0 #10008); `resolveCurrentCart`, `getCustomerAuthFromRequest`, `isModuleEnabled`/`hasEnabledModulesRegistry`.
- Open PRs overlapping textually, not taken over: #9582 (customerAuth.ts), #10806 (merge.ts), #12321 (cart locales and core copies).
- Decision: D-R5-21 is recorded as an Emergency Security Exception with `waiver_by: pending` (RL-17 still open). Step 3.1 (named signer) stays `todo`, so the PR stays a draft after the gate and review.
- Decision: branch prefix `fix/` (corrective security work, as CA0 and CA0b).

## 2026-12-14T15:39:26Z — checkpoint 1
- Steps 1.1–1.5 done (`9481cb0b30`..`8efe876ef4`); cart unit, typecheck, 8 real-PG suites, core compat + customer_accounts suites, module coupling and i18n checks pass.
- Decision: the session read lives in one helper (`lib/customerSession.ts`, module guard + dynamic import), so `currentCartRoute.ts` and `merge.ts` never reference customer_accounts.
- Decision: `cart.merge` resolves the requester's session once before the cart locks, unconditionally, so no session I/O runs under the locks.
- Decision: the optional real-PG case is added (the CA0b harness forces the race with `holdCartLock` in a few lines); it needed `import '../merge'` to register the command on the harness bus.
- Size: +105 code / +729 test lines.
