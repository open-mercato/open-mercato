# Full-text search providers (#12563)

## Goal

Register app-owned full-text providers and show their capabilities in Search Settings and the CLI.

## Non-goals

Changing authorization or qualifying managed deployments without an approved sandbox.

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| Support stock Meilisearch and optional Enterprise adapters | PR #12563 and the December 7 OSS and December 9 Enterprise full-text specs | High |
| Browser evidence covers only part of the rollout | PR #12563 screenshot report for 92f35af66a and the TC-SEARCH-002 startup timeout | High |

## Assumptions

The draft stays open while qualification is incomplete. The author can narrow qualification by explicitly documenting deferred profiles.

## Risks

CI stops at the draft guard. Local provider checks cannot establish managed-service behavior.

## Progress

### Phase 1: Provider integration

- [x] 1.1 Register providers and expose diagnostics with scoped browser assertions — 9edaf66beb
- [x] 1.2 Reconcile CLI generation with main and test both provider groups — 7c3da8eb21

### Phase 2: Qualification

- [x] 2.1 Complete TC-SEARCH-002 and verify the full-text browser scenario. — 59f5292488
- [ ] 2.2 Record managed profile qualification or explicit deferrals with the maintainer, align provider instrumentation/docs/standalone harness, run browser QA and review autofix, and make CI green.
