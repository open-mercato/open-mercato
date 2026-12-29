# Query-index design provenance reconciliation

## Goal

Preserve the unique design record from #12516 as documentation, reconciled with merged implementation #12518 and current operator documentation.

Source doc: .ai/specs/2026-12-14-query-index-entity-exclusions.md
Source PR: https://github.com/open-mercato/open-mercato/pull/12516
Source SHA: 641f01dbea2512fbae85ab6abea5c2288341a2ad
Runtime merge: 0920ce4f5a2e5a421788962c11de02c5bf6b00dc
Base: d6b3e3a7cd111c5733e8d5a4493f66aa80d3fa5f (fresh origin/main)
Claim-Run: b55fad90-158e-4b0e-8227-75c2412a8f12

## Scope

Only the original spec path and this plan. Reuse this isolated linked worktree on a new branch from fresh origin/main. Preserve the source commit's author, email, date and source SHA; acknowledge the source approval as historical provenance only.

## Non-goals

No runtime edits, parent regression commits, dependencies, app/database startup, source closure, ready promotion, base merge, history rewrite, or deployment assertion. The parent independently validates the replacement and owns final transitions.

## Implementation Plan

### Phase 1: Preserve and reconcile

1.1 Publish this plan as an immediate draft PR.
1.2 Carry the original authored spec commit and reconcile it with current code, tests and docs.

### Phase 2: Review and documentary verification

2.1 Review/autofix and docs QA round 1: configuration, writes and cleanup boundaries.
2.2 Review/autofix and docs QA round 2: query routing, operational recovery and coverage.
2.3 Review/autofix and docs QA round 3: full final traceability, compatibility, provenance and rendered/parsed Markdown.
2.4 Publish exact evidence, leave both PRs open and replacement draft, release own claims and clean processes.

## Risks

Merged code does not establish deployment. Historical rows and tokens require distinct cleanup caveats; do not imply a privacy erase. Three documentation rounds do not establish runtime QA or independent native approval. Evidence reports live outside the branch in cockpit artifacts and PR comments. Only narrow documentary checks apply; configured runtime build/generate/i18n/typecheck/test gates do not apply to this Markdown-only delta.

## Evidence and handoff

Three substantive documentation review/autofix and QA rounds are published on draft #12869. Each round parsed both Markdown surfaces and checked the diff, code/doc/test grounding and its focus. Final verification also checks every local link fragment, table shape, source-author metadata and the exact two-file scope. The first strict heading check flagged the plan's required repeated Phase headings; the checker was corrected to require unique headings in the spec only, and the final check passes.

No native self-approval, runtime QA or deployment claim is made. The PR stays draft and source #12516 stays open for independent parent validation. Ordinary draft-skipping triage and native approval gates remain for the parent; the three author-run specification reports do not replace them. Owned claim release and process cleanup are recorded after the final push in the external query-index-provenance-basket.md handoff.

## Progress

PR: #12869

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preserve and reconcile

- [x] 1.1 Publish this plan as an immediate draft PR. — 79f335e61804db313dd4d18a5c571e44ade8f735
- [x] 1.2 Carry the original authored spec commit and reconcile it with current code, tests and docs. — 18557c0a54b9bbf14b5687c83ced39a950a5c53a

### Phase 2: Review and documentary verification

- [x] 2.1 Review/autofix and docs QA round 1: configuration, writes and cleanup boundaries. — 5a339cd1a1a3af3edf4330d3c06b6134e173cf19
- [x] 2.2 Review/autofix and docs QA round 2: query routing, operational recovery and coverage. — fa0ba0673d0ade2607fc8a8f53f6e42e24fc02fe
- [x] 2.3 Review/autofix and docs QA round 3: full final traceability, compatibility, provenance and rendered/parsed Markdown. — d0afd862d6 (full SHA and reports in external evidence)
- [x] 2.4 Publish exact evidence, leave both PRs open and replacement draft, release own claims and clean processes.
