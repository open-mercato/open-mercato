# Capability: enterprise-database-usage

Allows authenticated installation superadmins to inspect installation-wide PostgreSQL storage and estimated live records across enabled modules alongside owning-module retention policy guidance.

## Requirement: Installation-wide storage and row estimates
The Enterprise module SHALL allow authorized installation operators to inspect enabled-module footprints using allocated bytes and estimated live records.

### Scenario: Change the ranking metric
- WHEN the operator switches to Estimated records with a module filter active
- THEN the treemap and table use the same filtered inventory, row weights and sort order, and the estimated label remains visible

### Scenario: Installed ownership changes
- WHEN a custom module is enabled and its migrations are applied
- THEN its managed relations become eligible for attribution without a dashboard code change, while disabled modules disappear from the attribution list

### Scenario: Tenant credentials request aggregate metrics
- WHEN a tenant admin or service credential requests the page, a refresh or an entity detail
- THEN authorization denies access before querying or reading the installation snapshot

Source: .ai/specs/enterprise/2026-11-30-enterprise-database-usage.md

## Requirement: Module-owned retention guidance
The Enterprise module SHALL expose verified rotation and expiry policy details contributed by enabled owning modules.

### Scenario: Inspect an audit or session entity
- WHEN the operator selects an entity with an available policy provider
- THEN the detail view shows its effective policy status, window and source, and offers only applicable guidance or links to existing tools

### Scenario: A policy is unavailable
- WHEN a provider is absent, disabled or fails
- THEN the UI distinguishes unsupported, disabled and temporarily unavailable and keeps the footprint view available

Source: .ai/specs/enterprise/2026-11-30-enterprise-database-usage.md
