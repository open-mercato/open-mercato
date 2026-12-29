# Notify — 2026-12-18-r5-ca5-cart-abandonment-codes

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T13:16:13Z — run started
- Brief: Step CA5 of the eComm Release 5 re-landing plan — K9 abandonment payload, code-reservation release on abandon/expire/merge, scope on cart.cart.merged/.adopted.
- External skill URLs: none
- Decision: D-CA5-1 = A (owner, 2026-12-18; plan §7.3 RL-41). SWP-05 cart half moves CA8 → CA5; undo-merge does not re-reserve.
- Prerequisites verified on origin/main 9dfad48fdc.

## 2026-12-18T13:30:18Z — checkpoint 1
- Steps 1.1–2.2 done. Targeted validation green; see checkpoint-1-checks.md.
- Decision: the page-level code read and the single-cart read never throw either: a failed read is logged and reported (`cart.code_reservation_release_failed`) and the events still fire.
- Note: the Tasks table SHAs recorded at commit time are pre-amend; corrected in the final run-folder commit.

## 2026-12-18T15:01:28Z — final gate
- validation.commands green except pre-existing failures outside the diff (Polish locale in cli/core, module-facts.bc-guard CPU cap, create-app live-harness sandbox). Playwright not run locally; CI is its first run.

## 2026-12-18T15:01:28Z — review
- Delegated an independent review to one subagent, then ran om-auto-review-pr --autofix. One major fixed (4446c8ac17); minor on EM growth declined as a sweep-wide follow-up.

## 2026-12-18T15:01:28Z — run finished
- PR https://github.com/open-mercato/open-mercato/pull/13129 flipped to ready; labels review, feature, skip-qa, priority-medium, risk-medium. Tasks SHAs corrected to the pushed commits.
