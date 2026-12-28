# Calendar Hub provider setup

Source doc: .ai/specs/2026-11-19-calendar-sync-hub-google-calendar.md

## Goal

Plan the pre-merge refactor of #12649 so people connect a calendar where they manage sync.

## Scope

Specify provider discovery, authorization, return, recovery and account management in the existing Open Mercato shell. Exclude runtime changes, new adapters and changes to mailbox ownership.

## Implementation Plan

### Phase 1: Design
1.1 Trace the PR and document the proposed delta, compatibility and test matrix.
1.2 Build a clickable offline mockup and verify the flows at desktop and mobile widths.

## Risks

The unmerged implementation may move. Pin the reviewed revision and recheck before implementation. Simulated authorization cannot prove live OAuth behavior.

## Progress
PR: #12669

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Design

- [x] 1.1 Specify provider setup and acceptance coverage — 8326fa2ed3
- [x] 1.2 Build and verify the offline mockup — 3e372bd62a
