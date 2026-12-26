# Tenant queue encryption

Source doc: .ai/specs/enterprise/2026-12-26-tenant-scoped-queue-payload-encryption.md

Goal: protect persisted jobs before transport and require proof of empty queues before rotation.
Scope: host, commercial implementation, maintenance, integration evidence and guides. No deployments, live data or raw broker clients.
Risks: stale readers, retained replay, uncertain ownership and incomplete maintenance coverage. Fail closed.

## Implementation Plan

Implement in the phase order below, validating each boundary with disposable fixtures.

## Progress

### Phase 1: Host
- [ ] 1.1 Inventory routes and define additive contract
- [ ] 1.2 Integrate producer and consumer paths

### Phase 2: Enterprise
- [ ] 2.1 Seal and authenticate scoped payloads
- [ ] 2.2 Register default policy and package
- [ ] 2.3 Qualify transports and legacy behavior

### Phase 3: Operations
- [ ] 3.1 Gate rotation and verify scope isolation
- [ ] 3.2 Document operation and evidence
- [ ] 3.3 Complete validation and review
