# Release routing after a merged backport

## Goal

Address the release-routing question raised on #13087 by documenting what maintainers and reviewers need to decide when a conflicted backport has already merged. [Review B1](https://github.com/open-mercato/open-mercato/pull/13087#pullrequestreview-6407671673)

## Scope

Update the contributor release guide and PR workflow reference on `main`. Backport #13044 and repair #13087 both merged into `release/v0.10.x`. The upstream fix reached `main` in #12786, and the integration rerun for #13087 passed. [Release repair](https://github.com/open-mercato/open-mercato/pull/13087) · [CI rerun](https://github.com/open-mercato/open-mercato/actions/runs/50258283150/attempts/2)

### Non-goals

Application changes, release automation, label semantics, and changes to either merged PR.

## Implementation plan

### Phase 1: Release repair documentation

- 1.1 Document how maintainers route a merged backport repair, including the evidence for the forward-port decision.
- 1.2 Align the PR workflow with the release guide and verify their cross-references against the reviewed case.

## Risks

The recovery guidance must preserve the main-first rule, release maintainer authority, and workflow-owned backport provenance. The v0.10 review also recorded a missing hosted translation-values baseline step as a validation gap. The follow-up changes Markdown on `main`.

## Progress

PR: #13107

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Release repair documentation

- [x] 1.1 Document how maintainers route a merged backport repair — 731f74ca22
- [x] 1.2 Align the PR workflow with the release guide — 731f74ca22
