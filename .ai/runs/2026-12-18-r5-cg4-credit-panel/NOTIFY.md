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
