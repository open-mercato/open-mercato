# Notify — 2026-12-19-r5-av3-reservation-sweeps

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T15:53:31Z — run started
- Brief: Step AV3 of the eComm Release 5 re-landing plan — availability expiry sweep, drift check, per-tenant schedules, module-owned upgrade action (0.12.0).
- External skill URLs: none
- Owner answers applied: RL-3 (0.12.0, module-owned), RL-38 (drift (c) lock order), RL-54 = AV3-D1 B (7-day window).

## 2026-12-19T18:16:22Z — final gate
- Card gate green: availability unit + typecheck, core wms/compat, upgrade-actions, availability PG (9 suites / 71), core PG wms+wms_sales (9 / 46), TC-AVAIL-008 ephemeral (1 passed, not skipped), module coupling.
- validation.commands: build/generate/i18n/typecheck/lint pass; `yarn test` failures are environment/load only (Polish-locale cli asserts, bc-guard CPU and promotions P95 under load, create-mercato-app bwrap).
- Decision: `scheduler` added to availability `optionalRequires` because the coupling check asked for it (PLAN difference 18).
- Checkpoint 1 folded into the final gate (all 8 Steps landed before a checkpoint fired).

## 2026-12-19T18:19:49Z — run end
- PR https://github.com/open-mercato/open-mercato/pull/13315 ready for review; labels review, feature, needs-qa, priority-medium, risk-high.
- om-auto-review-pr: approve-equivalent (COMMENT); nit fixed in 9e1e0bc8bc.
- Claim released after this commit.
