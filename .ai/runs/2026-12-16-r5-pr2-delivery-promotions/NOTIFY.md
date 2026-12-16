# Notify — 2026-12-16-r5-pr2-delivery-promotions

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T12:45:46Z — run started
- Brief: Step PR2 of the eComm Release 5 re-landing plan — delivery_method rule and DELIVERY_DISCOUNT benefit authorable; gross-basis resolution for in-process callers.
- External skill URLs: none

## 2026-12-16T12:45:46Z — decision: RL-23 applied
- Owner answer (2026-12-16, plan §7.3 RL-23): `EvaluateInput.deliveryCost` is `Money`, not a decimal string. Replaces the prompt's default option A of PR2-D1 and its "stop and report" clause. Currency mismatch → no effect; SPEC-055 amendment in Step 4.1.
