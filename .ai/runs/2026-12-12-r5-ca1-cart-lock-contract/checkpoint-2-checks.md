# Checkpoint 2 — review fixes (Step 4.1-review-fix)

**Recorded:** 2026-12-12T13:29:53Z
**Head:** 9ce66cb02b
**Runner:** local mode

| Check | Result |
|---|---|
| `npx tsc --noEmit -p packages/cart/tsconfig.json` | pass |
| `yarn workspace @open-mercato/cart test` | pass — 35 suites, 604 passed, 35 skipped (pg-gated) |
| `yarn workspace @open-mercato/cart test:pg-integration` | pass — 6 suites, 36 tests (incl. TC-CART-LOCK-09/12, TC-CART-ENC-01, CA0, CA0b) |

The fixes touch only the cart module and the cart spec, so the monorepo gate of final-gate-checks.md stands.

## Review findings and outcome

| Finding (independent review, all minor/nit) | Outcome |
|---|---|
| Warning caller module lost after awaits | Fixed: `cartService` records the caller synchronously per command context (`lib/sessionBinding.ts`); tests via a `vm` frame in `modules/checkout/` |
| Static guard misses `apps/**` and `checkoutSessionId: undefined` | Fixed: scans `packages/**` and `apps/**`, rejects `: undefined`/`: null`. `external/official-modules` stays out (uncommitted submodule, off-limits for this run) |
| One failing cart aborts the stale-lock sweep | Fixed: per-cart catch with logger + `reportError`; the tick fails only when every cart failed |
| Legacy omitted-id `markConverted` converts a lapsed lock | Kept (§16a: the bridge keeps Release 4 behaviour); stated in the rev 10.10 changelog |
| Spec header not bumped | Fixed: rev 10.10 |
| `@deprecated` on the field strikes correct callers | Declined: §16a prescribes the field-level JSDoc |
| `CartLockResult.extended` required | Declined: §9.1 types it `extended: boolean`; additive for callers, documented for replacements in the upgrade note |
| Unknown `purpose` coerced to `order`, non-integer TTL accepted | Declined: trusted in-process input typed `'order' \| 'quote'`; no spec error code for it |
