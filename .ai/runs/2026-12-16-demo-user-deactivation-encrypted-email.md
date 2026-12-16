# Demo account deactivation with encrypted email

Source advisory: GHSA-v9xh-93v6-9qxw
Source doc: .ai/specs/2026-11-06-production-bootstrap-credentials.md

## Goal

Make self-service setup deactivate seeded demo accounts when their email is stored encrypted.

## Scope

Deactivate demo accounts by their provisioned IDs in either email storage format. Keep the existing setup flags and restrict cleanup to demo identities created by the current provisioning run. Cover the lookup and setup path with defensive regression tests.

## Implementation Plan

### Phase 1: Auth fix

1.1 Resolve seeded demo users using both supported email storage formats.

1.2 Cover the lookup in unit tests and the setup path in the existing PostgreSQL integration suite.

### Phase 2: Verification

2.1 Run the configured validation gate and obtain an independent review of the final code.

## Risks

Deactivation must work with plaintext and encrypted email storage. Setup must avoid changing the credentials of accounts outside the tenant and organization being initialized, even when email addresses match. The provisioning run must preserve a real owner who uses a configured demo email. Before deploying to an affected installation, operators should review previously provisioned accounts in that installation.

## Progress

PR: #12712

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Auth fix

- [x] 1.1 Resolve seeded demo users using both supported email storage formats. — eb7f6d96097767080f10e21d271929637629107e
- [x] 1.2 Cover the lookup in unit tests and the setup path in the existing PostgreSQL integration suite. — eb7f6d96097767080f10e21d271929637629107e

### Phase 2: Verification

- [ ] 2.1 Run the configured validation gate and obtain an independent review of the final code.
