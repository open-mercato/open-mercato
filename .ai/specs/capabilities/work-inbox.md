# Capability: work-inbox

Unified Work Inbox projection that lists and pages actionable work items across core workflow tasks and optional module providers in one globally ordered queue.

## Requirement: Globally ordered candidate pagination
The system SHALL select one canonical candidate page before materializing records.

### Scenario: Interleaved sources and a deep page
- WHEN two admitted sources interleave and offset is 100000 with limit 100
- THEN the candidate page equals a global canonical reference slice, and total materialized keys/full records stay within the bounded budget (`<= L` healthy, `<= (S + 1) * L` under attributable hydration failures) independent of offset.

Source: .ai/specs/2026-11-22-bounded-work-inbox-pagination.md

## Requirement: Entity-hidden diagnostics
The system SHALL retain candidate totals and report only entitled current-page entity refusals, explicitly identified as page-scoped diagnostics.

### Scenario: Every selected candidate is hidden
- WHEN a view_all caller's selected page contains only entity-refused candidates
- THEN data is empty, diagnostics explain those page candidates without content, total includes eligible hidden candidates, and hasMore uses consumed keys.

Source: .ai/specs/2026-11-22-bounded-work-inbox-pagination.md

## Requirement: Unsupported provider disclosure
The system SHALL report unsupported/failed admitted providers explicitly without executing their prefix list operation.

### Scenario: An admitted legacy provider lacks the bounded capability
- WHEN that source is registered beside a healthy bounded provider
- THEN the healthy provider supplies an exact page of its source set and the response identifies the excluded source in degradedKinds/sourceIssues.

Source: .ai/specs/2026-11-22-bounded-work-inbox-pagination.md
