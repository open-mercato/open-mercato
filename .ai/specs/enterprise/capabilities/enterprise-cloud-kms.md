# Capability: enterprise-cloud-kms

Enables Open Mercato Enterprise deployments to protect tenant and system data encryption keys using AWS KMS, Google Cloud KMS, or Azure Key Vault via cloud-native workload identity, backed by a versioned PostgreSQL envelope store and verified maintenance/recovery workflows.

## Requirement: Enterprise cloud driver activation
An Enterprise deployment SHALL be able to use any of the three qualified first-party packages through the same npm driver registration.

### Scenario: First-party package activation
- WHEN an authorized Enterprise operator installs one package, supplies a valid KEK reference and enables its native workload identity
- THEN setup and normal web and worker operations can provision and read scoped DEKs without a static cloud credential

### Scenario: Missing authorization
- WHEN the Enterprise activation or KMS key permissions are missing
- THEN selected startup refuses or readiness degrades and affected work cannot commit with a substitute key

Source: .ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md

## Requirement: Durable scoped envelope
The Enterprise lifecycle SHALL use the committed envelope for the requested scope and generation.

### Scenario: Concurrent first use
- WHEN two processes attempt to create the first DEK for the same provisionable scope
- THEN their successful writes use the same committed DEK and each unrelated scope remains isolated

### Scenario: Historical key or bound context is wrong
- WHEN an envelope refers to a disabled, destroyed, unregistered or mismatched key, or its bound scope differs from the request
- THEN the operation reports failure without replacing the record or choosing a fallback

Source: .ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md

## Requirement: Verified maintenance and recovery
The Enterprise lifecycle SHALL preserve every in-scope key dependency during offline provider migration, rotation and isolated recovery.

### Scenario: Rewrap before activation
- WHEN the operator rewraps an existing deployment under a new KEK or provider and verifies complete scope coverage
- THEN the active binding switches once and existing application ciphertext remains readable without rewriting the data

### Scenario: Recover from an encrypted snapshot
- WHEN recovery imports a snapshot protected by a retained source KEK
- THEN the operator can prove recovery with the original envelope context or rewrap under an authorized destination profile before releasing quarantine

### Scenario: Verify a distinct target with a warmed source in the same process
- WHEN ordinary serving has cached the source DEK or has a source lookup in flight for a logical scope that rotation verifies against a distinct target generation
- THEN verification reads the target DEK through its pinned profile and generation without reading, joining or populating ordinary primary or alternate-key caches or their in-flight maps
- AND the target must authenticate target ciphertext before activation, even if the source key is still available

Source: .ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md
