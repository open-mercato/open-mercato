# Enterprise Specifications

This directory contains specifications for Open Mercato Enterprise Edition features.

These features are commercial and are not released under the open source license used by the main Open Mercato repository.

For licensing, permissions, and partnership details, see [`packages/enterprise/README.md`](../../../packages/enterprise/README.md).

## Naming

New enterprise specifications use `{YYYY-MM-DD}-{slug}.md`. The `enterprise/` directory defines the scope, so filename prefixes such as `SPEC-ENT-*` are no longer used for new files. Legacy numbered filenames may remain until they are intentionally normalized.

## Pending Specifications

Specs awaiting implementation or in design phase.

| SPEC | Date | Title | Description |
| --- | --- | --- | --- |
| [Enterprise Full-Text Search Providers](2026-12-09-enterprise-fulltext-search-providers.md) | 2026-12-09 | Enterprise Full-Text Search Provider Packages | Commercial `enterprise-search-*` packages for Algolia Search, Amazon OpenSearch Service (Managed & Serverless), Azure AI Search, and Google Cloud Vertex AI Search on top of the OSS app-owned full-text provider contract |
| [SSO Authority Ceiling](2026-11-15-sso-authority-ceiling.md) | 2026-11-15 | SSO Authority Ceiling | Records config and SCIM token authors and checks live grant authority during linking, provisioning, role synchronization, and final session issuance. Fixes #9014; rollout and human QA pending |
| [Record Locks — Unified Coverage](2026-06-09-record-locks-unified-coverage.md) | 2026-06-09 | Record Locks Unified Coverage (CRM v2 + all OSS lock sites) | Extend enterprise `record_locks` (presence, pessimistic/optimistic, merge dialog) to every place the OSS `updated_at` guard is wired — Phase 1 CRM v2 (deal/company/person), Phases 2–7 every module with editable entities; single-guard via DI seam. Tracks #2187 |
| [Customer Portal MFA](2026-11-13-customer-portal-mfa.md) | 2026-11-13 | Customer Portal Multi-Factor Authentication | Portal (`customer_accounts`) MFA on the security module's provider registry — TOTP, passkeys, recovery codes; portal enforcement audience, enrolment + challenge pages, admin reset; OSS pre-session DI gate inert without enterprise. Tracks #7345 |
| [Sign-in Activity](2026-11-13-sign-in-activity.md) | 2026-11-13 | Sign-in Activity | Additive `ip`/`userAgent` on `auth.login.*` events (OSS seam) + enterprise persistence of sign-in attempts, admin Sign-in activity list, profile Recent sign-ins and in-app new-device notification. Tracks #8106. [Implementation PR #10541](https://github.com/open-mercato/open-mercato/pull/10541) |
| [Per-Tenant Branding](2026-11-13-per-tenant-branding.md) | 2026-11-13 | Per-Tenant Branding | Enterprise `branding_profiles` module: tenant product name, light/dark logos, primary/accent colours with WCAG validation and live preview; SSR first-paint branding on login, backend and portal via an OSS no-op `tenantBrandingProvider` DI seam; fully offline. Tracks #7317 |
| [Health Endpoints](SPEC-ENT-002-2026-02-17-mercato-health-endpoints.md) | 2026-02-17 | Enterprise Health Endpoints | Liveness (`/api/health/live`) and readiness (`/api/health/ready`) endpoints for deployment orchestration |
| [Usage Telemetry / Phone Home](2026-06-04-usage-telemetry-phone-home.md) | 2026-06-04 | Usage Telemetry & "Phone Home" Verification | OSS telemetry client + separate-repo central admin module reporting aggregate usage counts for transparent billing verification; fail-safe 100 ms beacon, daily worker, dual OSS/enterprise modes |
| [Sandboxes](Sandboxes.md) | — | Sandboxes | One-click cloud dev/build environments with Open Mercato and coding agents preinstalled |
| [Password Change](CONSIDERATION-password-change-integration-2026-03-05.md) | 2026-03-05 | Password Change Integration (Consideration) | Design decision for enterprise password change flow without modifying core |

## Implemented Specifications

Fully implemented and deployed. Canonical files live in [`implemented/`](implemented/).

| SPEC | Date | Title | Description |
| --- | --- | --- | --- |
| [SPEC-ENT-001](implemented/SPEC-ENT-001-2026-02-17-security-module-enterprise-mfa.md) | 2026-02-17 | Security Module (Enterprise MFA) | Pluggable MFA providers (TOTP, WebAuthn, OTP email), enforcement policies, and sudo challenge flows |
| [SPEC-ENT-002](implemented/SPEC-ENT-002-2026-02-19-sso-directory-sync.md) | 2026-02-19 | SSO & Directory Sync | OIDC/SAML 2.0 federated authentication with SCIM directory synchronization |
| [SPEC-ENT-003](implemented/SPEC-ENT-003-2026-01-23-record-locking-module.md) | 2026-01-23 | Enterprise Record Locking Module | Optimistic/pessimistic mutation protection with participant presence and conflict resolution |
| [SPEC-ENT-004](implemented/SPEC-ENT-004-2026-02-19-sso-directory-sync.md) | 2026-02-19 | SSO & Directory Sync (Alt) | Alternative SSO/SCIM architecture specification |
| [SPEC-ENT-005](implemented/SPEC-ENT-005-2026-02-20-enterprise-record-lock-extensibility.md) | 2026-02-20 | Enterprise Record Lock Extensibility (Moved) | Historical pointer; canonical mutation guard spec moved to OSS: [`SPEC-035`](../implemented/SPEC-035-2026-02-22-mutation-guard-mechanism.md) |
| [SPEC-ENT-006](implemented/SPEC-ENT-006-2026-03-01-qa-preview-deployment-dokploy.md) | 2026-03-01 | QA Preview Deployment (Dokploy), removed 2026-12-29 | GitHub Actions workflows for QA slot lifecycle with Docker preview images and Dokploy API |
| [SPEC-ENT-007](implemented/SPEC-ENT-007-2026-03-06-auth-login-interceptors-extension.md) | 2026-03-06 | Auth Login Interceptors Extension | MFA login gating via UMES/API extension points with zero core modifications |
| [SPEC-ENT-008](implemented/SPEC-ENT-008-2026-03-08-mfa-challenge-ui-component-registry.md) | 2026-03-08 | MFA Challenge UI Component Registry | Provider-specific MFA challenge UI with registry-based component resolution |
| [SPEC-ENT-009](implemented/SPEC-ENT-009-2026-03-08-mfa-enrollment-redirect-popup.md) | 2026-03-08 | MFA Enrollment Redirect Notice | Non-blocking notice bar for MFA enrollment redirect on profile security page |
