---
pr: 12644
surface: "@open-mercato/enterprise-kms-driver-gcp apiEndpoint driver setting (STABLE §2/§3)"
classification: STABLE
waiver_by: pkarw
spec: .ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md
---

## Google Cloud KMS `apiEndpoint` allowlist hardening (2026-12-15, #12644)

STABLE `@open-mercato/enterprise-kms-driver-gcp` (`open-mercato/gcp-kms`) `apiEndpoint` setting previously accepted arbitrary hostnames and endpoints. Passing an unvalidated host to Google Cloud KMS `KeyManagementServiceClient` lets an attacker or misconfigured profile redirect authenticated ADC/workload-identity credentials and plaintext/wrapped DEK operations to an attacker-controlled server (SSRF + credential/key exfiltration).

Retaining arbitrary `apiEndpoint` values behind a deprecation bridge or opt-in toggle would keep authenticated KMS credentials and DEK material exfiltratable throughout the deprecation window; continued acceptance of arbitrary destinations is itself the vulnerability.

Only canonical Google Cloud KMS hostnames (`cloudkms.googleapis.com`, `cloudkms.mtls.googleapis.com`, `private.googleapis.com`, `restricted.googleapis.com`, `<region>-cloudkms[.mtls].googleapis.com`, `cloudkms.<region>.[mtls.]rep.googleapis.com`, `cloudkms[-<endpoint>].p.googleapis.com`, optional port `443`) are now accepted, plus loopback emulators (`localhost`, `127.0.0.1`, `[::1]`) only when `allowInsecureLocalEndpoint: true` is explicitly set. Existing installations using custom non-Google endpoints or loopback emulators without the explicit flag will fail KMS settings validation and lose access to encrypted records until migrated.

Deprecation steps 1–3 were waived by core-team member `@pkarw` in [PR #12644 sign-off comment](https://github.com/open-mercato/open-mercato/pull/12644#issuecomment-7763434417). Client and operator migration steps are documented in the [upgrade note](../unreleased/2026-12-15-gcp-kms-api-endpoint-allowlist.md) and [spec compatibility section](../../.ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md#migration--backward-compatibility).
