# Notify — 2026-12-18-r5-av2b-commit-conversion

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T10:30:00Z — run started
- Brief: Step AV2b of the eComm Release 5 re-landing plan — availability.commit (in-place conversion, recovery, terminal stock_lost, ops notification) on #13011's order demand lock.
- External skill URLs: none
- Owner answer AV2b-D1 = A (2026-12-18, plan §7.3 RL-38): build on #13011; D-R5-AV2 superseded. Wave-6 tracker #13099.
- #13081 (docs registry count) is open at run start; #13074 and #13055 conflict mechanically and are not touched.

## 2026-12-18T10:16:51Z — checkpoint 1
- Steps 1.1–1.5 landed (1e6844c4f0, 15bb4751ab, 277a9cd4ca, cfdafe5635, 573ae1bbf7). Targeted checks green; see checkpoint-1-checks.md.
- Decision: availability declares `optionalRequires: ['notifications', 'sales']` (module-coupling R1); the notification link is omitted when sales is disabled.
- Docs registry test: red only for the pre-existing customer_groups row (#13081 open).

## 2026-12-18T13:16:26Z — final gate
- Steps 2.1–2.5 landed (b4b2269e8c, e452a5d82e, 79d9bd2206, d1102a942a, 380451c07a); origin/main merged (f110ed4e64), docs count conflict resolved to 97, docs registry test now green.
- Final gate on f110ed4e64: green except pre-existing/load-related failures (bc-guard CPU cap, Polish-locale tests, promotions P95, bwrap sandbox tests); build:app needed the 16 GB heap. See final-gate-checks.md.

## 2026-12-18T13:27:48Z — run complete
- om-auto-review-pr --autofix: one major (recovery locked wms rows before the hold row; deadlock with release) and one minor (uppercase orderId replay) fixed in c0d0a0fe00; balance-order residual recorded for AV3. Review posted as COMMENT (self-approval blocked).
- PR flipped to ready, left in `review`: https://github.com/open-mercato/open-mercato/pull/13108
