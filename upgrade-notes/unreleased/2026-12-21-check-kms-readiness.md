---
spec: .ai/specs/2026-12-05-check-kms-readiness-command.md
---

## Pre-switch KMS readiness check (`entities check-kms-readiness`) (#11658)

Before setting `OM_KMS_DRIVER=open-mercato/vault` on a deployment that previously ran with
`VAULT_ADDR` and `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, run the new read-only diagnostic command:

```bash
yarn mercato entities check-kms-readiness
```

- It exits `0` (`READY`) only when every discovered base table across non-system schemas is owned
  by a loaded module, has a single-column primary key, and every sealed value opens with a Vault
  key accepted by the driver.
- It exits non-zero (`NOT READY`, `INCOMPLETE`, or `PARTIAL` when `--tenant <uuid>` is passed)
  whenever any value opens only with the fallback-derived key (`fallback_only`), opens with
  neither key (`neither`), needs reindexing (`reindex_needed`), or could not be inspected.
- In Phase 1, if `agent_orchestrator` is enabled and any off-database agent artifact reference
  exists, a fail-closed stub reports `INCOMPLETE` until Phase 2 inspects object storage directly.
- **Additive DI contract:** `kmsReadinessSource:<moduleId>` (`@open-mercato/shared/lib/encryption/kmsReadiness`) is a STABLE, additive DI key for modules storing tenant-sealed values outside the primary database to register a read-only `KmsReadinessSource`.
- Recommended operator sequence: upgrade to a release with KMS Phase 3 and #11662 (#11818), run
  `yarn mercato entities rotate-encryption-key` with `TENANT_DATA_ENCRYPTION_OLD_KEY` injected via
  your secret manager (dry-run first), rebuild indexes, drain pending background queue jobs, run
  `yarn mercato entities check-kms-readiness` until `READY` (exit `0`), then set `OM_KMS_DRIVER`.
