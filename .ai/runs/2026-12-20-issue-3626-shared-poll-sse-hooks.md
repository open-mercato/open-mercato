# Execution plan for the shared bell feeds (adopted from PR #13345)

**Origin** · Reconstructed by `om-auto-continue-pr` on 2026-12-20 from the existing implementation and independent review.
**PR** · [#13345](https://github.com/open-mercato/open-mercato/pull/13345) · **Branch** · `fix/issue-3626-shared-poll-sse-hooks` · **Base** · `main`
**Author** · @pkarw

## Goal

Finish the shared messages and notifications feeds for #3626 and preserve an accurate notification badge when SSE delivery overlaps a refresh.

## Scope

The notifications feed and its SSE wrapper, both transport characterization suites, and focused browser integration for the notification bell.

## Non-goals

API, event, or public hook changes, dependency changes, and ports of the feed refactor to patch releases.

## Evidence

| Conclusion | Source |
| --- | --- |
| The public poll and SSE hooks should share their feed logic | [Issue #3626](https://github.com/open-mercato/open-mercato/issues/3626) and the existing PR diff |
| The badge can double-count when list and count observe different snapshots | [Independent review on d48fa5afa6f](https://github.com/open-mercato/open-mercato/pull/13345#pullrequestreview-6426086602) |
| The existing CI suite passed at the reviewed head | [GitHub Actions](https://github.com/open-mercato/open-mercato/actions/runs/50522708217) |

## Assumptions

The unread-count endpoint is the badge's source of truth. A list snapshot alone cannot establish what the count included.

## Risks

The shared hooks power both top-bar badges. Test rapid delivery and refresh ordering without adding list requests to ordinary SSE delivery or changing the polling cadence.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Extract shared feeds and characterize their poll and SSE wrappers — d48fa5afa6

### Phase 2: Count reconciliation

- [x] 2.1 Preserve optimistic list updates and reconcile overlapping SSE delivery with an authoritative count — ed1295d4ec
- [x] 2.2 Verify the bell in browser integration and record release-line applicability — ed1295d4ec

### Phase 3: Verification and handoff

- [ ] 3.1 Record exact-head CI and independent review status and request human QA

#### CI against the published Search fix

The [first validation run](https://github.com/open-mercato/open-mercato/actions/runs/50588943538) on `6e5a10786c` passed both notification scenarios. Its sole failed integration case, `TC-SEARCH-10441`, also failed on [the previous main baseline](https://github.com/open-mercato/open-mercato/actions/runs/50594753732/job/156117390534).

[#13418](https://github.com/open-mercato/open-mercato/pull/13418) corrected that Search test on `main` at `06f9aa76d7638c0bc361e43b5dab4f0b216586b0`. Verify that the next PR run uses a merge ref containing the correction and passes all three cases before requesting re-review.
