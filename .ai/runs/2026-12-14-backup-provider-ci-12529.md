# Multi-destination backups (#12529)

## Goal

Verify the per-destination scheduling and storage implementation from the December 8 Enterprise multi-destination backups spec.

## Non-goals

Changing production dependencies, provider behavior or the CI workflow.

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| The provider workspaces need the same Jest environment as the root runner | Job 151858508720 and local reproduction with Jest 30 and environment 29 | High |
| Integration coverage is incomplete | Job 151858509926, TC-PROG-015 | High |

## Assumptions

All four drivers should use the root Jest and type versions because CI runs the root binary from each workspace.

## Risks

Local unit tests do not establish live provider availability.

## Progress

### Phase 1: Provider integration

- [x] 1.1 Resolve provider descriptors without clients — 8f93b941fe
- [x] 1.2 Align test environments and verify all four driver suites — 365fa285e2

### Phase 2: Verification

- [ ] 2.1 Check hosted integration results, independent review and human QA on the new head.
