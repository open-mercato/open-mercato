# Readable view-only forms

Source doc: .ai/specs/2026-11-30-readable-view-only-forms.md
Design PR: #11240
Issue: #11227
Engine: om-auto-create-pr (steps: 4, --loop: no)

## Goal and scope

Keep shared `CrudForm` read-only values legible and place its existing notice above the form. Preserve write guards, public props, permissions, data and editable behavior. The design document merges separately through #11240.

## Implementation Plan

### Phase 1: Readable view-only presentation

1.1 Characterize current read-only presentation and blocked submission before changing source.
1.2 Move the supplied notice above the guarded body, removing dimming and covering layers; update shared-form tests.
1.3 Add self-contained Customer Groups viewer integration coverage and run the ordered configured validation gate using the local runner.
1.4 Archive the design Delta and obtain the requested independent final review.

## Risks

Custom widgets must remain noninteractive; readonly presentation cannot grant mutation access. Grouped and ungrouped layouts must agree. Notice content can be long or absent. Optional native better-sqlite3 failed installation because make is unavailable; report any resulting validation blocker.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Readable view-only presentation

- [x] 1.1 Characterize current read-only presentation and blocked submission before changing source. — a4efaefb15
- [x] 1.2 Move the supplied notice above the guarded body, removing dimming and covering layers; update shared-form tests.
- [ ] 1.3 Add self-contained Customer Groups viewer integration coverage and run the ordered configured validation gate using the local runner.
- [ ] 1.4 Archive the design Delta and obtain the requested independent final review.
