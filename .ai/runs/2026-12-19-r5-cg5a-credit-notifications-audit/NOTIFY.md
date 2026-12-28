# Notify — 2026-12-19-r5-cg5a-credit-notifications-audit

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T18:27:00Z — run started
- Brief: Step CG5a of the eComm Release 5 re-landing — credit.limit_exceeded notification with the Credit-tab link, limit-exceeded subscriber, per-organization credit exposure audit worker, audit schedule via seedDefaults / onOrganizationCreated / module-owned 0.12.0 upgrade action.
- External skill URLs: none
- Claim run id: 52e17252-eccc-46fe-89f6-f4dfb7a51d28
- Owner answers: RL-3 (0.12.0, module-owned), RL-55 (D-CG5a-1 = A, no customer name).

## 2026-12-19T18:36:05Z — PR opened and claimed
- Draft PR #13351; lock refs/om-locks/pr-13351 (SHA 6c74a70e58), claim comment 7872452712.

## 2026-12-19T18:36:05Z — checkpoint 1
- Steps 1.1–1.5 done; customer-groups unit 961 pass, typecheck, generate, money, i18n sync green.
- Decision: amounts are rendered from the parsed `MoneySnapshot.amount` (the `snapshotMoney` string, e.g. `10000`), as CG8 does; the audit renders `snapshotMoney` of its computed exposure and the account limit so both callers show the same form.
- Decision: the `sourceType: 'order'` rule lives in `createCreditLimitExceededNotification` (the subscriber forwards sourceType/sourceId, f60f629db5), so the subscriber sends nothing for a reinstatement.

## 2026-12-19T19:06:29Z — checkpoint 2
- Steps 2.1–3.2 done; customer-groups unit 974 + PG 80 pass, core compat/eligibility/decoupling 508 pass, docs registry 7/7, coupling, money, i18n green.
- Decision: TC-CGRP-040 waits up to 120 s for `onOrganizationCreated` (persistent subscriber), as TC-CHANNEL-API-012 does.
- Decision: the upgrade action registers with `{ em, afterCommit }` only when the runner supplies `deferAfterCommit`, otherwise plain `register`, mirroring #13242.

## 2026-12-19T23:01:23Z — final gate, review and run end
- Final gate: validation.commands pass except pre-existing cli/core Polish-locale asserts (pass with LANG=C.UTF-8) and create-mercato-app bwrap. TC-CGRP-039 + TC-CGRP-040 pass in an ephemeral app; browser QA (bell card, companies-v2/people-v2 Credit tab, upgrade banner) passed.
- Delegated an independent code review to a subagent (read-only).
- Review fixes 4.1–4.4 (merge of main for #13332 first). Decision: recipient fallback on a 404 from the notification service instead of reading `users` (no new module coupling).
- PR flipped to ready; lock released. PR: https://github.com/open-mercato/open-mercato/pull/13351
