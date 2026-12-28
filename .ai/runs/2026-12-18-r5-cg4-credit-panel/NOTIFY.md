# Notify — 2026-12-18-r5-cg4-credit-panel

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T14:11:17Z — run started
- Brief: CG4 of the eComm Release 5 re-landing — the Credit tab on customer person and company pages (part of #13099).
- External skill URLs: none
- Owner answer RL-44 (2026-12-18): the panel and adjust-dialog text are the "payments are not settled automatically" statement for Release 5; a follow-up docs issue covers a customer-groups apps/docs page.

## 2026-12-18T14:24:57Z — blocker: module coupling
- Steps 1.1–1.3 done (95f97b6e22, bd439b9aa5, a0158cbfdb).
- `yarn check:module-coupling --fail`: new pair `R1:customer_groups:customers` (credit-panel.tsx:140, the link to the company page). The host-owner exemption applies only to `widgets/injection-table.ts`; moving the link there was refused by the auto-mode classifier. Per the brief: stopped and reported, no baseline entry added.
- Decision: identical-to-English translations replaced (de Kreditlimit/Automatisch/Kasse, es Pago en tienda/Introducido a mano, pl Limit kredytowy/Automatycznie) so `i18n:check-values --baseline` stays clean.
- Decision: person-level accounts of a person with a company stay listed with their actions; the notice says checkout uses the company account.

## 2026-12-18T16:04:11Z — resume (om-auto-continue-pr-loop)
- Resumed at Step 1.4 on 0d448ccb5e (worktree reused; HEAD equals the pushed head). Claim run r5-cg4-continue-20261218-155936-5bcb98ed.
- Decision (owner, plan §7.3 RL-48, option b): declare `customers` in `optionalRequires` of `customer_groups` with the capability label `customer_groups.optionalRequires.customers` (5 locales + compat copies); the company link renders only when `useModuleEnabled('customers') === true`, otherwise the notice text alone. No baseline entry, no move into `injection-table.ts`. `yarn check:module-coupling --fail`: 0 new blocking pairs.
- BACKWARD_COMPATIBILITY.md: an added `optionalRequires` value is additive (ModuleInfo shape unchanged); noted in the upgrade-notes fragment.

## 2026-12-18T16:58:42Z — checkpoints 1 and 2
- Checkpoint 1 (Phase 1 close): targeted validation green (checkpoint-1-checks.md).
- Checkpoint 2: TC-CGRP-037 4/4 on the ephemeral environment after two harness fixes (GDPR notice at 390 px, mobile Details/Activity switch); TC-CGRP-018/033/035/036 green.
- Decision: the adjust POST keeps `apiCallOrThrow` with a justified `om-ds/require-loading-state` disable (CrudForm owns the pending state), following `forms/ui/public/PublicFormRunnerPage.tsx`.
- Follow-up docs issue #13144 (RL-44).

## 2026-12-18T18:31:02Z — resume end
- Final gate recorded; om-auto-review-pr --autofix: 5 Low findings fixed in 0106e64147; TC-CGRP-037 re-run 4/4.
- PR flipped to ready, labels set, status complete. https://github.com/open-mercato/open-mercato/pull/13134
