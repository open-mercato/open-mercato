# Full-text search providers (#12563)

## Goal

Register app-owned full-text providers and show their capabilities in Search Settings and the CLI.

## Non-goals

Changing authorization or qualifying managed deployments without an approved sandbox.

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| Support stock Meilisearch and optional Enterprise adapters | PR #12563 and the December 7 OSS and December 9 Enterprise full-text specs | High |
| Browser evidence covers full-text provider UI, live reindex, mobile, Polish locale, and CLI | Ephemeral production QA pass (8/8 steps, 739 records indexed, 0px mobile overflow, `TC-SEARCH-fulltext-provider` passed, `mercato search status` verified) | High |
| Live managed Enterprise cloud profiles remain explicitly deferred | `packages/enterprise-search-{kit,algolia,aws-opensearch,azure-ai-search,gcp-vertex-ai-search}/EVIDENCE.md` (marked Unverified/Unqualified outside supported production matrix pending approved non-production sandboxes) | High |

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
- [x] 2.2 Record managed profile qualification or explicit deferrals with the maintainer, align provider instrumentation/docs/standalone harness, run browser QA and review autofix, and make CI green. — 5551b9767b (aligned provider bootstrap/instrumentation, official docs, `create-app` standalone harness, and upgrade-notes/compatibility fragments in `b02c6f8ea0` + `5f8150f481` + `5551b9767b`; verified live browser QA + `TC-SEARCH-fulltext-provider` + `mercato search status`; live managed Enterprise cloud sandboxes explicitly deferred per each adapter's `EVIDENCE.md`)
