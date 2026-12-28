---
pr: 12644
spec: .ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md
---

## Google Cloud KMS driver: `apiEndpoint` restricted to canonical Google KMS endpoints (#12644)

No database migration.

- **Breaking change (Emergency Security Exception — steps 1–3 waived with [core-team sign-off](https://github.com/open-mercato/open-mercato/pull/12644#issuecomment-7763434417)).** `@open-mercato/enterprise-kms-driver-gcp` (`open-mercato/gcp-kms`) now validates `apiEndpoint` against canonical Google Cloud KMS hosts (`cloudkms.googleapis.com`, `cloudkms.mtls.googleapis.com`, `private.googleapis.com`, `restricted.googleapis.com`, `<region>-cloudkms[.mtls].googleapis.com`, `cloudkms.<region>.[mtls.]rep.googleapis.com`, and Private Service Connect `cloudkms[-<endpoint>].p.googleapis.com`, optional port `443` only). Arbitrary custom hostnames, URL schemes, userinfo, paths, and non-443 ports are rejected with `invalid_api_endpoint`.
- **Loopback emulator opt-in.** Localhost/loopback endpoints (`localhost`, `127.0.0.1`, `[::1]` with optional port) are rejected unless `allowInsecureLocalEndpoint: true` is explicitly configured in the driver settings.
- **Who is affected and impact.** Existing deployments with persisted or configured `open-mercato/gcp-kms` driver profiles using a custom proxy/relay `apiEndpoint` — or a local KMS emulator without `allowInsecureLocalEndpoint: true` — will fail driver settings validation during startup or key operations and cannot wrap or unwrap DEKs (blocking access to encrypted tenant/system records) until their configuration is migrated.
- **Operator migration.**
  1. Before upgrading, audit all persisted `open-mercato/gcp-kms` provider profiles and deployment configuration for `apiEndpoint`.
  2. Production deployments using Google Cloud KMS through a custom hostname or proxy must omit `apiEndpoint` (use the SDK default `cloudkms.googleapis.com`) or configure one of the allowed canonical Google / mTLS / Private Service Connect / Private Google Access hostnames (`cloudkms.mtls.googleapis.com`, `private.googleapis.com`, `restricted.googleapis.com`, `<region>-cloudkms[.mtls].googleapis.com`, `cloudkms.<region>.[mtls.]rep.googleapis.com`, `cloudkms[-<endpoint>].p.googleapis.com`).
  3. Non-production or CI environments targeting a loopback KMS emulator (`localhost`, `127.0.0.1`, `[::1]`) must add `allowInsecureLocalEndpoint: true` alongside `apiEndpoint`.
  4. Verify readiness via the Enterprise KMS readiness check before opening traffic so existing wrapped DEKs unwrap cleanly.
- **Client / integrator migration.** Callers constructing `open-mercato/gcp-kms` settings programmatically or via configuration payloads must supply only canonical Google KMS hostnames (or set `allowInsecureLocalEndpoint: true` for explicit loopback emulators) and handle `invalid_api_endpoint` validation errors.
- See the [dated Emergency Security Exception record](../security-exceptions/2026-12-15-gcp-kms-api-endpoint-allowlist.md) and [spec compatibility section](../../.ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md#migration--backward-compatibility).
