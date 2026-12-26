# Notify — 2026-12-23-r5-as5-buyer-thread-routes

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-23T15:39:21Z — run started
- Brief: Step AS5 of the eComm Release 5 re-landing plan — buyer thread routes bound to the cart token and the signal-only /thread/events (wave 9, tracker #14189).
- External skill URLs: none
- Owner answers applied: D-AS5-1 = B (RL-73), D-AS5-2 = B (RL-74).

## 2026-12-23T15:53:04Z — checkpoint 1
- Steps 1.1–2.5 verified (one Step past the 5-Step mark): assisted-selling tests 494/494, package typecheck, i18n:check-sync all pass. UI pass skipped: no UI in this change.
- Decision: a missing rate limiter answers 503 even when RATE_LIMIT_ENABLED=false (prompt rule: all four routes fail closed without a limiter; the service is registered whenever the config is valid).

## 2026-12-23T15:58:35Z — checkpoint 2
- Steps 2.6–2.8 verified (Phase 2 close): assisted-selling 563/563, typecheck, generate without drift, core guard suites 520/520. UI pass skipped: no UI.
- Decision: an invalid `since` is a zod validation error (400 invalidInput with issues, §6.10 "a `since` this route did not issue"); it is checked after the binding and before the thread read.

## 2026-12-23T18:38:15Z — final gate
- Validation commands: build:packages, generate, i18n x3, typecheck, build:app (16 GB heap) pass. `yarn test`: one real failure fixed (3.4-gate-fix, auth-null command context without tenantId); remaining failures pre-existing (module-facts bc-guard CPU 102 s vs 90 s, Polish-locale cli/core tests, create-app bwrap sandbox).
- Card extras pass: module-coupling, money check, db:generate (assisted_selling no changes; unrelated output deleted).
- Playwright on an ephemeral stack: TC-ASSIST-002/006/008/009 6 passed, 1 skipped (rate-limit mode). UI/DS pass skipped: no UI.

## 2026-12-23T18:47:25Z — review and run end
- om-auto-review-pr --autofix: no blockers/majors; fixes 3.5-review-fix (eb0d4140aa) and 3.6-review-fix (f3111f312e); assisted-selling 565/565 + typecheck after fixes. One minor deferred (thread-level customerUserId check, beyond spec as written).
- Run end: PR #14190 https://github.com/open-mercato/open-mercato/pull/14190 marked ready, left in `review`.
