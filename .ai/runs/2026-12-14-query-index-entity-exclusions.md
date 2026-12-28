# Query index entity exclusions

Issue #5583. Design PR #12516.

## Goal

Allow operators to exclude exact entity types from query-index projections and PostgreSQL search tokens while preserving existing defaults and scope.

## Progress

- [x] 1.1 Add the exact-match configuration policy and guard projection and token writes — 5f403e57e0
- [x] 1.2 Skip excluded entities in direct and bulk rebuilds — 5f403e57e0
- [x] 1.3 Document cleanup behavior and verify scoped projection and token removal with PostgreSQL — 5f403e57e0
