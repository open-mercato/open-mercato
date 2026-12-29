# Notify — 2026-12-16-r5-pr2-delivery-promotions

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T12:45:46Z — run started
- Brief: Step PR2 of the eComm Release 5 re-landing plan — delivery_method rule and DELIVERY_DISCOUNT benefit authorable; gross-basis resolution for in-process callers.
- External skill URLs: none

## 2026-12-16T12:45:46Z — decision: RL-23 applied
- Owner answer (2026-12-16, plan §7.3 RL-23): `EvaluateInput.deliveryCost` is `Money`, not a decimal string. Replaces the prompt's default option A of PR2-D1 and its "stop and report" clause. Currency mismatch → no effect; SPEC-055 amendment in Step 4.1.

## 2026-12-16T13:32:20Z — checkpoint 1
- Steps 1.1–4.1 done (c9d741427b, e7e9add515, d8856a865c, d7597b3147, ff6f812b71). Targeted unit suites, promotions typecheck, core compat and cart tests green; the P95 performance benchmark fails on the loaded host on main's engine too (pre-existing).
- UI pass skipped: no runnable dev environment in the worktree; TC-PROM-094/095 first run is CI.

## 2026-12-16T14:44:23Z — final gate
- validation.commands: build, generate, i18n checks, typecheck and build:app pass; yarn test 123/127 with 4 pre-existing or host-bound failures (cli bc-guard CPU cap, promotions P95 benchmark, core locale/base-commit tests, create-app bwrap). Details in final-gate-checks.md.
- Integration suite not run locally (no runnable app); CI is the first run of TC-PROM-094/095.

## 2026-12-16T14:52:55Z — review and run end
- om-auto-review-pr pass (independent reviewer subagent): 1 blocker (TC-PROM-094 radio locator), 5 minors fixed as 5.1–5.4; the applied-with-no-effect major documented as known engine behaviour (plan card QA step); 2 nits left. Re-gate: promotions test + typecheck pass.
- PR https://github.com/open-mercato/open-mercato/pull/12766 marked ready; lock released.
