# Demo account deactivation with encrypted email

Source advisory: GHSA-v9xh-93v6-9qxw

## Goal

Make self-service setup deactivate seeded demo accounts when their email is stored encrypted.

## Scope

Use the auth module's existing email lookup hashes while retaining plaintext compatibility. Keep the existing setup flags and restrict cleanup to demo identities created by the current provisioning run. Cover the lookup and setup path with defensive regression tests.

## Implementation Plan

### Phase 1: Auth fix

1.1 Resolve seeded demo users using both supported email storage formats.

1.2 Cover the lookup in unit tests and the setup path in the existing PostgreSQL integration suite.

### Phase 2: Verification

2.1 Run the configured validation gate and obtain an independent review of the final code.

## Risks

Deactivation must continue to work on plaintext and legacy lookup-hash rows. Setup must avoid changing the credentials of accounts outside the tenant and organization being initialized, even when email addresses match. The provisioning run must preserve a real owner who uses a configured demo email. Before deploying to an affected installation, operators should review previously provisioned accounts in that installation.

## Progress

PR: #12712

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Auth fix

- [x] 1.1 Resolve seeded demo users using both supported email storage formats. — 77b6b7257dd9b0eba6640057c7a3c4163680cfb1
- [x] 1.2 Cover the lookup in unit tests and the setup path in the existing PostgreSQL integration suite. — 77b6b7257dd9b0eba6640057c7a3c4163680cfb1

### Phase 2: Verification

- [ ] 2.1 Run the configured validation gate and obtain an independent review of the final code.
