# Typed authentication for module API routes

Issue [#1518](https://github.com/open-mercato/open-mercato/issues/1518)

## TLDR

Module API methods can declare staff, public, customer, SCIM, or custom authentication. The dispatcher verifies customer and SCIM requests through the owning modules and passes the verified identity to the handler.

## Problem Statement

Public endpoints and endpoints that authenticate customer or SCIM credentials both declare `requireAuth: false`. Route metadata cannot express which verifier the dispatcher should apply. The linked April spec is missing from main. The existing portal identity and SSO directory sync specs continue to describe their respective authentication and authorization contracts.

## Proposed Solution

Add an opt-in union for API authentication. Preserve legacy boolean metadata and the staff default. Add generation diagnostics and an audit of discovered module routes.

## Architecture

| Declaration | Dispatcher policy |
| --- | --- |
| Omitted or `true` | Existing staff auth, features, and tenant selection |
| `false` | Existing public and handler-managed authentication behavior |
| `'customer'` | Verify through customer accounts and pass `customerAuth` |
| `'scim'` | Verify through the optional SSO-owned verifier and pass `scimContext` |
| `'custom'` | Route-owned authentication with no injected platform identity |

The typed modes leave the staff identity unset. Customer sessions are validated with the existing customer verifier, including tenant, organization, revocation, and token audience checks. The SSO module registers the canonical SCIM resolver through DI. The resolver owns token validation, the configured SCIM rate limiter, SSO configuration checks, and protocol responses. The handler retains route-specific authorization.

The existing admission hooks may reject a typed authenticated request. Successful responses cannot short-circuit authentication in these modes. Custom routes may use their own admission and authentication semantics. The in-process staff AI caller rejects typed modes instead of invoking a handler without its declared dispatcher context.

## Data Models

The change adds route metadata and request context fields. No database changes are required.

## API Contracts

`RequireAuth` and `ApiMethodAuthMetadata` describe flat and per-method API metadata. Generation preserves recognized declarations and rejects invalid literals or staff-only authorization metadata on a typed route. A customer route authored in TypeScript imports customer auth, including a type-only import for the injected context. The generator warns when a portal route retains explicit `false`. `yarn audit:auth-routes` reports the methods and modes of module routes enabled in the current app configuration.

Customer denials return 401 for a missing or unverified identity and 503 when verification is unavailable. SCIM propagates the resolver's denial response, including protocol content type and rate-limit headers. A missing SCIM resolver or invalid authentication configuration yields 503. The handler receives its new field only after successful verification.

## Migration & Backward Compatibility

Existing booleans, metadata layouts, endpoint responses, and handler context remain supported. Existing portal and SCIM routes retain their current auth code and declarations. Portal refresh, logout, and SCIM discovery retain their own credential contracts. An opt-in route can adopt typed metadata and use the dispatcher context while keeping its authorization and scoping checks.

## Risks & Impact Review

| Risk | Severity | Mitigation |
| --- | --- | --- |
| Staff credentials satisfy an alternative identity requirement | High | Use mode-specific verifiers and pass only the verified context |
| Optional SSO registration or route metadata is invalid | High | Reject before calling the handler |
| Admission hook or secondary dispatcher skips the declared policy | High | Restrict typed authentication short circuits to failures and block typed modes in the staff tool runner |
| Portal warnings include intentionally public or session-managed endpoints | Low | Keep warnings advisory and preserve legacy behavior |

## Resolved assumptions (autonomous defaults)

- Existing endpoint declarations stay in place to preserve per-route cookie, denial, and session behavior.
- Customer import checks apply to TypeScript sources. Compiled JavaScript may have erased context type imports.
- The auth audit covers module routes discovered by the generator. App-owned Next.js route files use their own middleware and handlers.

## Implementation Plan

1. Add the shared union and enforce it in the catch-all dispatcher and staff AI caller. Wire the optional SCIM verifier through existing SSO DI.
2. Validate and report auth modes through generator discovery and expose the CLI audit in the workspace scripts.
3. Mirror the standalone template and document the opt-in contract.
4. Exercise the catch-all handler using fixture module routes for staff, public, custom, customer, and SCIM. Verify denied requests never call the handler, verified contexts stay separate, and SCIM response headers survive. Run existing portal customer auth, SCIM admission, and staff authorization suites. Cover the generator's route layouts and the AI caller. No UI flows change.

## Final Compliance Report

The design uses existing customer credentials, SSO DI and SCIM token verification, and the normal module discovery and dispatcher entry points. Existing auth methods and scopes remain available. Release requires targeted validation and the configured PR gates.

## Changelog

- 2026-12-18 — Specify typed module API authentication and route audit.
