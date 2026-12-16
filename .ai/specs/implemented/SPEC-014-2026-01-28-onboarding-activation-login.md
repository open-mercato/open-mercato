# Onboarding Activation Login

## Overview
This specification defines the onboarding activation flow updates that prevent duplicate tenant provisioning, propagate tenant context into login, and support tenant-scoped authentication for multi-tenant email addresses.

## Problem Statement
Safari prefetch requests can trigger onboarding activation twice, resulting in duplicate tenant creation. Additionally, users need a deterministic tenant context when signing in because the same email can exist across multiple tenants, and onboarding activation should guide users to the correct tenant login.

## Proposed Solution
- Introduce a processing lock on onboarding requests that blocks duplicate provisioning for 15 minutes.
- Persist tenant context from activation and surface it on the login screen.
- Require tenant-scoped login when multiple users share the same email.
- Provide a public tenant lookup endpoint for login UI display.
- Redirect verified users to a preparation screen while deferred demo seeding finishes, then email a tenant-scoped login link when the workspace is ready.

## Architecture
- Onboarding verification transitions a request to `processing` with a timestamp.
- Subsequent activation hits within the lock window redirect to login with the resolved tenant id (when available).
- Activation completion redirects to `/login?tenant=<tenantId>` and sets a tenant cookie.
- When deferred demo preparation is still running, activation redirects to `/onboarding/preparing?tenant=<tenantId>`.
- After deferred preparation succeeds, onboarding sends a ready email that links directly to `/login?tenant=<tenantId>`.
- Login UI stores tenant id in local storage/cookie and fetches tenant metadata for display.
- Login API accepts optional tenant id; if missing and multiple users match, return a tenant-required error.

## Data Models
- `onboarding_requests`
  - `status`: add `processing`
  - `processing_started_at`: timestamp used to gate duplicate runs
  - `preparation_completed_at`: timestamp used to indicate deferred demo preparation has finished and login can be opened safely
  - `ready_email_sent_at`: timestamp used to avoid duplicate ready notifications

## API Contracts
- `GET /api/onboarding/onboarding/verify?token=...`
  - Redirects to `/login?tenant=<tenantId>` on completion or when already processed.
  - Uses a 15-minute processing lock to prevent duplicate provisioning.
  - A verified redirect to the preparation page with a known workspace issues a one-hour, HTTP-only status cookie bound to the tenant and onboarding request.
- `GET /api/onboarding/onboarding/status?tenantId=<uuid>`
  - Requires the status cookie from the verify redirect and looks up the signed request within the existing tenant and organization checks. Missing, invalid, expired or cross-tenant credentials return 403 before any request lookup or retry.
- `GET /api/directory/tenants/lookup?tenantId=<uuid>`
  - Public endpoint returning `{ id, name }` for login display.
- `POST /api/auth/login`
  - Accepts `tenantId` as optional form field; scopes user lookup when provided.
  - Returns a tenant-required error when multiple users share the same email and no tenant is supplied.

## UI/UX
- Login page:
  - If tenant id is present, show a banner: "You're logging in to <tenant> tenant."
  - Provide a "Clear" action that removes the tenant context and reloads the login screen.
  - Use existing auth error styling for tenant-related errors.
- Preparing page:
  - Show an animated loading state while the workspace is being prepared.
  - Tell the user that an email with the tenant-specific login link will be sent when the workspace is ready.

## Configuration
- No new environment variables.
- Processing lock window: 15 minutes (configurable in code).

## Alternatives Considered
- Ignoring prefetch requests based on request headers.
- Auto-login after activation (kept for future consideration, but replaced here with login redirect to enforce tenant context).

## Implementation Approach
1. Add processing lock fields to onboarding request entity.
2. Update onboarding verification to guard duplicate runs and redirect to login with tenant context.
3. Add public tenant lookup endpoint.
4. Update login UI to persist tenant context and display tenant banner.
5. Update login API to support tenant-scoped lookup and tenant-required error.

## Migration Path
- Generate a module migration after adding `processing_started_at` and `processing` status to onboarding requests.
- No data backfill required.

## Migration & Backward Compatibility

The status endpoint returns 403 when a client supplies only the tenant routing cookie. Custom clients must follow the verification redirect and retain the HTTP-only status cookie in the same browser or cookie-aware client before polling. Users with an open preparation page from before the upgrade can reopen their verification link or use their workspace-ready email. Operators should deploy the verify and status handlers together across all replicas. No configuration or data migration is needed. A transition period accepting the routing cookie alone would preserve the authorization gap.

Regression coverage checks denial before lookup or side effects with synthetic fixtures, the verify-to-status cookie handoff, and ready-email retries.

## Success Metrics
- No duplicate tenant creation from repeated activation link hits.
- Login flow consistently identifies tenant context when provided.

## Open Questions
- Should the processing lock duration be configurable via environment variable?
- Should activation always redirect to login or be configurable per environment?

## Changelog

### 2026-01-28
- Align onboarding provisioning with CLI example/data seeding (catalog, sales, staff, resources, workflows, planner, dashboards).
- Added onboarding activation processing lock and tenant-aware login flow.
- Surface verification email delivery failures and allow immediate retry when email sending fails.

### 2026-04-01
- Redirect activation to a preparation screen until deferred demo seeding completes.
- Send a tenant-scoped ready email after deferred onboarding preparation succeeds.

### 2026-12-14 — pending signup credential preservation on v0.10
- Serialize create/reminder writes with the existing transaction and pessimistic row lock. An active pending request keeps its original password, name, organization, consent and locale; only its reminder token/expiry/email time rotates after cooldown. Processing requests are not reset during provisioning.
- Verification claims require the token and expiry still read by that request. Email failure reset uses a token-bound native update through the service because the transactional entity belongs to a fork. Keep the existing release password hasher and termsAccepted schema; do not import main-only terms-version storage or provisioning heartbeat architecture.
- Regression coverage: service pending/expired/cooldown/processing/concurrent-insert and token claims; actual signup privacy/reminder/email-failure route and verification retry tests; self-contained TC-ONB-003 live credential ownership integration. Live QA remains required for this adapted release head.

### 2026-12-09
- Require signed, request-bound authorization for preparation status polling after verification.
