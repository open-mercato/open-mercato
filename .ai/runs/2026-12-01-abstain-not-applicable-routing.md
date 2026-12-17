# Clarify that `not_applicable` integrity outcomes are not routed to a reviewer

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md

## Goal

Make the designed behaviour of the `abstain_or_review` integrity rule explicit, so the product requirement
"'Not applicable' and 'needs review' routed to a reviewer" (PR #9648 coverage matrix, feature row 34) is
checked against the agreed reading: only `needs_review` is routed; `not_applicable` is a correct answer.

## Scope

- Spec only: `abstain_or_review` section and a dated changelog entry in the output-integrity spec.
- State what a `not_applicable` outcome produces (a `pass` check, `integrity.outcome='not_applicable'`,
  visible in the run API, trace card and evals) and what it does not (no event, notification or Traces
  `needs-review` facet match).
- Document the authoring pattern for teams that want a human to see "nothing found" runs: declare the
  signal under `needsReview` with `route: 'review'`.

## Non-goals

- No code change: no `route` on `notApplicable`, no change to notifications or the Traces facet
  (option 2 of the analysis was declined by the owner in favour of this clarification).
- No new user docs page: `apps/docs` has no output-integrity page yet; writing one is out of scope.
- The row's other note ("fallback recipients can't open the link") is a separate item.

## Implementation Plan

### Phase 1: Spec clarification

1. Add the routing statement and authoring pattern to the `abstain_or_review` section.
2. Add a 2026-12-01 changelog entry recording the decision and the requirement reading.

## Risks

- The product owner may still read the requirement literally; the changelog records the decision so a
  later opt-in `route` on `notApplicable` stays an additive follow-up.

## Progress

PR: #11424

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Spec clarification

- [x] 1.1 Document routing and authoring pattern in the abstain_or_review section — 60a1235954
- [x] 1.2 Add changelog entry — 60a1235954
