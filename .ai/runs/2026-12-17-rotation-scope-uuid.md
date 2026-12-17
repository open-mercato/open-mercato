# Validate encryption rotation scope IDs

Fix #10838 by rejecting malformed tenant and organization UUIDs before creating the request container. Preserve flag aliases and UUID spellings accepted by PostgreSQL.

## Progress

### Phase 1: Scope argument validation

- [ ] 1.1 Normalize supported UUID spellings and verify scope validation through the CLI
