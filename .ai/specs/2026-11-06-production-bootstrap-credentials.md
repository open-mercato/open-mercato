# Production bootstrap credentials (#7809)

## TLDR
Production `mercato init` requires an explicit, non-placeholder superadmin password that satisfies the configured shared password policy. Non-production initialization keeps its existing defaults.

## Overview and Problem Statement
The CLI defaults to `secret`; starter and generated-app full-app Compose flows default to `password`. Init bypasses password policy by default, allowing production bootstrap with a predictable privileged credential. The user explicitly limited enforcement to production and authorized takeover of #7809 on 2026-11-06.

## Proposed Solution and Architecture
Resolve credentials in the CLI's existing init-secrets helper. Normalize `NODE_ENV` with trimming and lowercase, consistent with derived-account secrets. Only `production` enables enforcement. Reject missing, blank, and known built-in placeholder passwords and apply `getPasswordPolicy` / `validatePassword`. Production never forwards either password-policy bypass alias; non-production retains existing defaults and explicit flags.

`--reinstall` validates credentials before any database work, because it drops every table. Ordinary init (with or without `--skip-if-initialized`) first runs read-only probes: whether the target database exists (`pg_database`, without creating it), and, when it does, whether a `users` table exists and how many rows it holds. A database with existing users returns before credential validation — successfully under `--skip-if-initialized`, otherwise with the recoverable "existing user(s)" abort, or with the incomplete-first-run refusal when an interrupted initialization is recorded (#11150) — so a preserved production database without its init marker can be recovered without bootstrap credentials (#8932). When the database is absent, credentials are validated before `CREATE DATABASE`; when it exists but has no users, they are validated before generators, migrations, seeding, or account creation. A rejected fresh init therefore never creates a database or writes data. Operator diagnostics use locale dictionaries selected by LC_ALL, LC_MESSAGES, or LANG, with English fallback; the CLI build ships those dictionaries. Both full-app Compose distributions retain their development fallback, which the production guard rejects. The root compatibility duplicate stays aligned.

The production account summary replaces the superadmin password with a translated “as provided” marker (#10217). Actual setup receives the original credential. Non-production summary display and generated demo-account passwords remain unchanged. The report’s production-only variant avoids placing the operator’s privileged credential in release-container logs without changing initialization or configuration.

## Managed test runtimes (#10913)

Managed `test:integration` and `test:ephemeral` runtimes generate a cryptographically random 72-byte per-process fallback superadmin credential when no production-valid override is supplied, validated against the effective password policy (supporting minimum lengths up to the 72-byte bcrypt limit). Initialization and test commands share it. The existing local runtime state retains the initialized credential for reuse by another process; state replacement is atomic with owner-only permissions, and warnings never include the value. Init summaries redact account passwords when `OM_INTEGRATION_TEST` is enabled, including verbose managed runs; normal operator summaries retain their existing behavior. Production bootstrap validation remains unchanged.

The local runtime state adds an optional `superadminPassword` field. Readers accept older state, but the managed runner starts a fresh environment when that credential is absent rather than attempting superadmin login with an unrelated generated password. Explicit valid operator credentials remain supported.

## Data Models and API Contracts
No schema, API, ACL, event, or direct `mercato auth setup` contract changes. Existing accounts are not modified. No new dependencies or provider configuration.

## Migration & Backward Compatibility
This intentionally narrows production CLI bootstrap behavior. Operators must set a unique `OM_INIT_SUPERADMIN_PASSWORD` or `--password` satisfying `OM_PASSWORD_*`; bypass flags no longer permit unsafe production initialization. Client scripts should handle a nonzero init result and provide credentials securely. Already-initialized skip checks remain unchanged. Non-production callers keep their defaults.

The emergency security exception in BACKWARD_COMPATIBILITY.md is requested for the production acceptance of built-in privileged credentials and policy bypass: bridging that production behavior would preserve the vulnerability. Maintainer @pkarw (Piotr Karwatka) explicitly approved waiving deprecation-protocol steps 1–3 on 2026-11-06: “Waiver: Approve exception.” The [approval record](https://github.com/open-mercato/open-mercato/pull/8896#issuecomment-6682542960) documents the production-only scope; it does not approve QA, waive validation, or authorize merging. UPGRADE_NOTES.md documents migration and rotation of existing predictable credentials. No automatic rotation or database migration is performed.

For #10217, clients and operators must retain the superadmin credential they supply; production stdout is no longer a password retrieval mechanism. Existing logs may already contain that password: rotate exposed credentials and restrict or expire retained copies according to the deployment’s log-retention policy. This display-only change removes no CLI command, flag, or return field and needs no database migration.

## Risks & Impact Review
- High: deployments relying on built-in production credentials stop at initialization. Mitigation: actionable error and migration guidance; supply credentials before boot.
- High: databases initialized previously may retain exposed credentials. Mitigation: require operators to rotate them; this patch cannot infer prior exposure.
- Medium: treating production like development would bypass enforcement. Mitigation: both full-app distributions default NODE_ENV to production; production detection and non-production behavior have explicit tests.
- Low: repeated setup might unnecessarily require credentials. Mitigation: initialized-database skip returns before credential enforcement.

## Implementation and Validation Plan
- [x] Inspect current CLI and Compose paths and prior closed PR #8175.
- [x] Add production-only credential resolution and preserve non-production defaults.
- [x] Add unit and real CLI-path regression coverage for missing/placeholders, policy customization, argument precedence, bypass aliases, valid production bootstrap, reinstall safety, existing-database skip, and both Compose defaults.
- [ ] Complete available validation and PR review; record limitations in the PR.

No API or UI path changes; integration coverage exercises `run()` with isolated mocked database/module dependencies. No live migrations are applied.

## Final Compliance Report
Uses shared password-policy helpers, modifies no tenant data access, adds no dependencies, and preserves development behavior. The human maintainer security exception is approved; validation and QA remain merge gates.

## Changelog
- 2026-12-16: Randomize managed test-runner bootstrap credentials (72-byte policy-validated fallback + cross-process attach/login coverage) and preserve private cross-process runtime reuse (#10913).
- 2026-12-16: Redact the production superadmin password from the init summary (#10217), with helper and mocked CLI-path regression coverage for environment/argument credentials, normalized production, localized markers, and preserved generated demo passwords.
- 2026-11-06: Production-only fix and regression tests prepared for #7809.
- 2026-11-24: Ordering amended for #8932 / #8974 — ordinary init runs read-only database-existence and existing-users probes before credential validation, and validates before `CREATE DATABASE` or any write; `--reinstall` still validates before any database work.
- 2026-12-01: Reconciled with the incomplete-first-run guard (#11150 / #11179) — that refusal also precedes credential validation for an existing-users database.

### Production example portal accounts

Production example seeding leaves the portal sample users absent unless the operator supplies `OM_INIT_PORTAL_DEMO_PASSWORD` with a unique strong secret. The development path retains its sample data. Existing production accounts using public sample credentials need a password reset or deactivation, and operators should revoke their outstanding portal sessions. The public sample credentials cannot open a new password-authenticated session after the upgrade. The production admin demo-account endpoint keeps its response shape and returns an empty list.

### Demo staff accounts and self-service setup

The initializer identifies its fallback owner whenever the superadmin password comes from a development fallback rather than explicit operator input (`--password` / `OM_INIT_SUPERADMIN_PASSWORD`). The Compose files and starter pass development fallbacks separately from operator credentials, including when a regular Compose stack uses its development override; Compose passes only `OM_INIT_DEV_FALLBACK_EMAIL` (never the password) to the MCP service so MCP key provisioning resolves the same development owner. Production ignores those fallbacks everywhere (credential resolution, init-flow exemption, and MCP owner lookup) and still requires an explicit, policy-compliant password. The dev warmup uses the same development fallback, and the starter retains its demo accounts in demo mode. Explicitly supplied credentials remain operator-owned even when a value matches a fallback. When self-service onboarding is enabled and demo retention is off, auth setup writes demo staff accounts in their disabled state (`passwordHash: null`, `isConfirmed: false`) inside the provisioning transaction and restricts any follow-up cleanup to the provisioned IDs in the setup tenant and organization. The same behavior holds for encrypted and plaintext email storage. Earlier installations need separate remediation for previously seeded demo accounts.
