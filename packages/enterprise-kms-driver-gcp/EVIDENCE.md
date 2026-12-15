# Qualification evidence — @open-mercato/enterprise-kms-driver-gcp

## Hosted GCP run 2026-12-09

Package `0.11.0` · unmodified commit `cd638dcb` on `main` (includes [#11937](https://github.com/open-mercato/open-mercato/pull/11937) and [#12035](https://github.com/open-mercato/open-mercato/pull/12035), zero source edits) · Google Cloud KMS (`europe-west3`) · runner: GCP VPC Compute Engine VM (`Node v24.24.0`), ADC via attached least-privilege service account and GCE metadata-server impersonation (`om-qa-kms-readonly` decrypter-only SA and `om-qa-denied` zero-role SA; zero static SA keys). Generic identifiers only; no project IDs, project numbers, resource paths with project numbers, emails, private IPs, or credentials are recorded.

### Driver, CRC32C, IAM & key rotation (`gcp-kms-live.mjs`)

| Check | Result |
|---|---|
| Base conformance (`gcp-kms-live.mjs --phase base`, `20/20` checks) | **passed**: `probe()`, 32-byte DEK `wrap()` → `gcp-kms-v1` / `unwrap()` byte-exact round-trip, bidirectional RFC 3720 Castagnoli CRC32C checks, corrupt ciphertext rejection (`unwrap_failed`), canonical AAD tamper rejection (`unwrap_failed`), fresh ADC credential refresh + round-trip, zero secret/resource/project leaks. |
| Least-privilege IAM & denied-identity drills (GCE metadata impersonation) | **passed**: `om-qa-kms-readonly` (`roles/cloudkms.cryptoKeyDecrypter` only on target `CryptoKey`) succeeded on `unwrap()` and failed closed (`PERMISSION_DENIED`) on `wrap()`; `om-qa-denied` (zero roles) failed closed (`PERMISSION_DENIED`) on both `wrap()` and `unwrap()` with zero secret or project leaks. |
| Key rotation (`gcp-kms-live.mjs --phase rotate-verify`, `7/7` checks, primary version `1` → `2`) | **passed**: rotated primary `CryptoKeyVersion` to `2`; historical `v1` wrapped DEK unwrapped cleanly via parent `CryptoKey`; new `wrap()` used rotated primary version `2`; `explicitKeyVersion` pinning verified for both `v1` and `v2`. |

### Real PostgreSQL 17.12 & host custody integration (`OM_KMS_TEST_DATABASE_URL`)

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/enterprise-kms-driver-gcp test` (against real PostgreSQL 17.12) | **passed** (`4/4` tests). |
| `yarn workspace @open-mercato/enterprise test src/modules/encryption_keys/__tests__/` (`package-isolation`, `envelope-runtime`, `rewrap-and-custody`) | **passed** (`16/16` tests). |
| PostgreSQL 17.12 host lifecycle (`gcp-kms-postgres-live.mjs`, `25/25` checks) | **passed**: `Migration20261208100000_encryption_keys`, concurrent 2-process CAS DEK provisioning, tenant/system scope isolation, process/pool restart read-back, `kmsDriver.create()` host entrypoint, `derived` → `open-mercato/gcp-kms` dry-run & adoption, envelope-to-envelope profile rewrap with legacy ciphertext read-back, `mercato encryption_keys status --json`, backup custody inventory (no plaintext DEKs), `verifyRestoredKmsCustody` release + tamper/missing-adapter quarantine (`custody_unverified`), and denied-identity refusal for restore custody verification and cold unwrap. |

### Cleanup

- Infrastructure torn down immediately after testing (`terraform destroy`); key versions `1` and `2` scheduled for destruction (`DESTROY_SCHEDULED`); CLI verified `0` remaining Compute/VPC/IAM resources.
