# Notify — 2026-12-18-r5-ch1b-session-routes

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T10:10:00Z — run started
- Brief: CH1b of the eComm Release 5 re-landing plan — checkout session routes with buyer binding, step navigation, rate limits, session expiry and the expiry schedule for existing tenants.
- External skill URLs: none
- Owner decisions applied: D-CH1b-1 = A (checkout.register-schedules at 0.12.0), D-CH1b-2 = A (no step skipping).
- Prerequisites on origin/main bde665a5ee: all present (grep).

## 2026-12-18T09:58:58Z — checkpoint 1 (Steps 1.1–1.5)
- Draft PR #13102 opened and claimed (lock ref refs/om-locks/pr-13102, claim comment 7836617590).
- Checkout unit suite and typecheck green; db:generate quiet for checkout after the @Unique fix.
- Decision: mutation-guard resourceKind is `checkout.session` (the optimistic-lock resource kind, cart precedent `cart.cart`), logged as PLAN D7.
- Decision: `completedSteps` never lists `review` (submit completes it); `availableTransitions` is empty once the session left `open`.

## 2026-12-18T14:03:05Z — final gate, review and run end
- Final gate: validation.commands pass. `yarn test` failures are pre-existing or environmental except core auth-null-command-context, fixed in 2.6. build:app needs a 16 GB heap here. Playwright TC-CHKT-053…056 pass after the 2.7/2.8 test fixes. The real-PG suite passes.
- Decision: the review ran as an independent read-only subagent (om-code-review checklist). Its findings were checked against the code and fixed in 2.9-review-fix: per-IP limits fall back to token-hash keys without a client IP; create store-scope 404; consentFlags caps; 503 before the token peek.
- Follow-up: the create-path mutation-guard identity (anonymous vs the identified buyer).
- PR: https://github.com/open-mercato/open-mercato/pull/13102, flipped to ready; lock released after this commit.

