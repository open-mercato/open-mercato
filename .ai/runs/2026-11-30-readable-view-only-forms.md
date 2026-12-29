# Readable view-only forms

Source doc: .ai/specs/2026-11-30-readable-view-only-forms.md
Design PR: #12987 (supersedes #11240)
Issue: #11227
Original PR: #11241 (carried forward on `carry/pr-11241-ready`)
Engine: om-auto-create-pr (steps: 4, --loop: no)

## Goal and scope

Reconcile runtime implementation with the merged design spec in PR #12987: add opt-in `readOnlyDisplay="readable"` to shared `CrudForm` so visible built-in `text` and `textarea` values render as labelled, selectable, wrapping display text with the caller notice above the body, preserve existing `overlay` default, `fields` mode, automatic record-access selection, and mutation guards, and opt Customer Groups edit page into `readOnlyDisplay="readable"` when view-only.

## Implementation Plan

### Phase 1: Readable view-only presentation

1.1 Characterize current read-only presentation and blocked submission before changing source.
1.2 Add opt-in `readOnlyDisplay="readable"` with safe text/textarea presentation, isolated `inert` custom/injection boundaries, stale-callback guards, localized empty-value placeholder, and comprehensive shared-form unit/render tests.
1.3 Opt Customer Groups edit page into `readOnlyDisplay="readable"` when view-only, add self-contained Customer Groups viewer/manager API + browser + optimistic-lock integration coverage, and run validation + local browser QA with screenshots.
1.4 Publish credited carry-forward replacement PR, verify CI, close #11241 as superseded, and queue for merge.

## Risks

Custom widgets and injected/group components must remain disabled/inert without wrapping readable built-in text blocks; stale field/section callbacks must not mutate once read-only; grouped, ungrouped, and embedded layouts must agree; long unbroken tokens must wrap cleanly at 320px/1440px/200% zoom.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Readable view-only presentation

- [x] 1.1 Characterize current read-only presentation and blocked submission before changing source. — a4efaefb15
- [x] 1.2 Add opt-in `readOnlyDisplay="readable"` with safe text/textarea presentation, isolated `inert` custom/injection boundaries, stale-callback guards, localized empty-value placeholder, and comprehensive shared-form unit/render tests.
- [x] 1.3 Opt Customer Groups edit page into `readOnlyDisplay="readable"` when view-only, add self-contained Customer Groups viewer/manager API + browser + optimistic-lock integration coverage, and run validation + local browser QA with screenshots.
- [x] 1.4 Publish credited carry-forward replacement PR, verify CI, close #11241 as superseded, and queue for merge.
