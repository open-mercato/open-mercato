# Notify — 2026-12-14-r5-cg2b-credit-service

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T15:22:52Z — run started
- Brief: step CG2b of the eComm Release 5 re-landing plan — row-locked `customerCreditService` and `customerCreditServiceFactory` with Money amounts, the five credit events after commit, and the real-Postgres concurrency proof.
- External skill URLs: none
- Claim run id: 60975a5c-ebc3-4e2d-acbb-71c02590479f
- Prerequisites verified on origin/main `cdd9407c10`: CG2a #12388 (`CustomerCreditLedgerEntry`, `amount_` MoneyColumns, `customer_credit_ledger_entries_tenant_idempotency_unique`), CG2a-0 #12306 (`rescaleMoney` in spec §5.5), CG1 #10005 (`organizationId?` on `resolveTerms`, `optionalBaseCurrencyService`), shared Money API, `test:pg-integration` script.
- Decision: spec wins over the card (R4); differences D1–D13 logged in PLAN.md. The spec audit's no-go predates the spec remediation of 2026-11-19 and does not stop this step.
- Decision: every Step runs inline (no executor dispatch).
- Size target: ~1,300 code / ~2,400 test lines; split proposal CG2b-1/CG2b-2 only if the diff passes about twice that.

## 2026-12-14T15:25:30Z — draft PR opened and claimed
- PR #12565 opened as a draft; atomic lock `refs/om-locks/pr-12565` (c7188d6d40), claim comment 7704081216, assignee and `in-progress` verified.

## 2026-12-14T15:39:33Z — checkpoint 1
- Steps 1.1–1.5 landed (64ecc84251, 2259a3ed63, ec02bddd9d, a647172d90, 90f86aa19e); targeted validation green (checkpoint-1-checks.md).
- Decision: `getAccountExposure` answers `no_account` for an account the scope cannot see (D13); a `Money` exposure needs the account currency.
- Decision: a reserve replay whose entry sits on another account of the same organization and currency is still a replay (reference behaviour, R1); its `check` describes that entry's account.
- UI pass skipped: no UI in this step.

## 2026-12-14T16:05:00Z — subagent delegation
- An independent review subagent (general-purpose, read-only, no author conclusions) reviewed the PR diff against the spec, the brief, the reference and the checklists while the final gate ran. It re-reviewed the fix commits afterwards.

## 2026-12-14T17:10:13Z — review and final gate
- Review findings fixed in e8821affa3 (2.3-review-fix): the savepoint now opens with `{ clear: true }`; the reviewer first rated this major and later corrected it to minor, because the leak needs a caller `em` in `FlushMode.COMMIT`. A reserve key held by another account of the same organization now answers `idempotency_key_mismatch`. This reverses the checkpoint-1 decision to keep the reference's cross-account replay, which conflicted with §13 second-company isolation. `hasRelease` and `computeOpenAmount` filter on organization. A spec line records the settle lock order.
- 14769f0aff (2.4-review-fix): the real-Postgres lost-race case now fails without the fix (verified both ways). Re-review: no actionable findings.
- Final gate: green except `yarn test`. Its failures are environmental and outside this diff (cli CPU budget under load, pl_PL locale, bwrap sandbox); details are in final-gate-checks.md. Playwright is left to CI.

## 2026-12-14T17:11:24Z — run ended
- PR https://github.com/open-mercato/open-mercato/pull/12565 is ready for review, with labels review, feature, skip-qa, priority-medium and risk-high. Status: complete.
- No CI follow-up from this run; CI starts on the ready PR and its required checks gate the merge.
- The PR lock is released after this commit; the worktree is removed.
