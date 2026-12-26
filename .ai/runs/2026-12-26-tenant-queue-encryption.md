# Tenant queue encryption

Source doc: .ai/specs/enterprise/2026-12-26-tenant-scoped-queue-payload-encryption.md

Goal: protect persisted jobs before transport and require proof of empty queues before rotation.
Scope: host, commercial implementation, maintenance, integration evidence and guides. No deployments, live data or raw broker clients.
Risks: stale readers, retained replay, uncertain ownership and incomplete maintenance coverage. Fail closed.

## Implementation Plan

Implement in the phase order below, validating each boundary with disposable fixtures.

## Progress

### Phase 1: Host
- [x] 1.1 Inventory routes and define additive contract — 6cbb5bad70
- [x] 1.2 Integrate producer and consumer paths — 6cbb5bad70

### Phase 2: Enterprise
- [x] 2.1 Seal and authenticate scoped payloads — 4a389dd7e7
- [x] 2.2 Register default policy and package — 4a389dd7e7
- [ ] 2.3 Qualify transports and legacy behavior

### Phase 3: Operations
- [x] 3.1 Gate rotation and verify scope isolation — 3cf0203c58
- [x] 3.2 Document operation and evidence — 5c46aaccfe
- [ ] 3.3 Complete validation and review

## Follow-up verification

614cfcb6c1 adds native PostgreSQL and Vault evidence, broker tests, packed process migration, cancellation and persistent cache conformance. See the [QA report](../qa/2026-12-26-tenant-queue-encryption/README.md). Steps 2.3 and 3.3 remain open for the documented release gates.
