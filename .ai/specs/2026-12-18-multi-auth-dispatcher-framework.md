# Typed authentication for module API routes

Issue [#1518](https://github.com/open-mercato/open-mercato/issues/1518)

## TLDR

Module API methods can declare staff, public, customer, SCIM, or custom authentication. The dispatcher verifies customer and SCIM requests through the owning modules and passes the verified identity to the handler.

## Overview

Typed authentication is opt-in for discovered module API routes. Existing staff, portal, and SCIM endpoints retain their current credential and response contracts. App-owned Next.js route handlers keep their own authentication entry points.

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

The typed modes leave the staff identity unset. Customer sessions are validated with the existing customer verifier, including tenant, organization, revocation, and token audience checks. The SSO module registers the canonical SCIM resolver through DI. The resolver owns token validation, the configured SCIM rate limiter, SSO configuration checks, and protocol responses.

After successful verification, the dispatcher runs the handler in the database execution and cache scopes of the verified customer or SCIM tenant. The handler enforces route-specific permissions and bounds its data access to the verified organization. A typed SCIM request with an unavailable verifier, malformed verifier result, or no verified tenant returns a SCIM-formatted 503 (`application/scim+json`) before handler execution. Custom handlers establish their own authenticated identity, authorization, and database and cache scopes. The dispatcher supplies no staff or alternate identity to a custom handler.

Admission hooks may reject a customer or SCIM request before authentication. Their successful responses cannot short-circuit those two modes. Custom routes may use their own admission and authentication semantics. The in-process staff AI caller rejects typed modes instead of invoking a handler without its declared dispatcher context.

## Data Models

The change adds route metadata and request context fields. No database changes are required.

## API Contracts

`RequireAuth` and `ApiMethodAuthMetadata` describe flat and per-method API metadata. Generation preserves recognized declarations and rejects invalid literals or staff-only authorization metadata on a typed route. The dispatcher applies the same checks to the effective method metadata after route overrides. Invalid effective metadata yields 503 before admission hooks or handler execution. A customer route authored in TypeScript imports customer auth, which can be a type-only import for the injected context. The generator warns when a portal route retains explicit `false`.

`yarn audit:auth-routes` reports generated route declarations, including derived routes, for the current app's enabled modules. Runtime overrides are validated at dispatch time and are outside the generator audit. Module facts retain the full declared mode and show a distinct label for each typed mode. Existing boolean values and output retain their current meaning.

| Declaration | Generated OpenAPI |
| --- | --- |
| Omitted, `true`, or `false` | Preserve existing security, response inference, credential examples, and `x-require-auth` behavior. |
| `'customer'` | Describe the customer bearer token and `customer_auth_token` cookie as alternative credentials. Infer the customer denial responses when the route has no explicit response documentation for those statuses. |
| `'scim'` | Describe a distinct SCIM bearer scheme and SCIM-formatted denial responses, with explicit method response documentation taking precedence. |
| `'custom'` | Use security schemes declared in the route's `openApi` documentation. Omit inferred credential examples and denial responses. |

Use the typed mode for generated credential examples and expose it in `x-auth-mode`. Keep the existing `x-require-auth` value for literal `true`. Public and custom documentation retains the route's explicit security declarations, including when a legacy route manages credentials in its handler.

Use the detailed customer resolver to distinguish missing or unverified identities (401) from verification outages (503). SCIM propagates the resolver's denial response, including protocol content type and rate-limit headers. A missing SCIM resolver, malformed verifier result, or invalid SCIM authentication configuration yields a SCIM-formatted 503 (`application/scim+json`). The handler receives its new field only after successful verification.

## Migration & Backward Compatibility

This change is strictly additive across all public contract surfaces (`packages/shared/src/modules/api-auth.ts`, `packages/shared/src/lib/openapi/types.ts`, OpenAPI generation, CLI route generation, and dispatcher handler context):

- Existing booleans (`requireAuth: true`, `requireAuth: false`, or omitted `requireAuth`), metadata layouts (flat and per-method), endpoint responses, and handler context (`auth`, `params`) remain supported with unchanged semantics.
- Existing portal and SCIM routes retain their current auth code and declarations; portal refresh, logout, and SCIM discovery retain their own credential contracts.
- Existing OpenAPI output for boolean or omitted `requireAuth` routes preserves `bearerAuth`, `x-require-auth`, inferred responses, and cURL examples unchanged.
- An opt-in route can adopt typed metadata (`'customer'`, `'scim'`, `'custom'`) and use the dispatcher context (`customerAuth` or `scimContext`) while keeping its route-specific authorization and organization-scoping checks.
- No existing symbols, types, routes, or CLI commands are removed or deprecated.

## Risks & Impact Review

| Risk | Severity | Mitigation |
| --- | --- | --- |
| Staff credentials satisfy an alternative identity requirement | High | Use mode-specific verifiers and pass only the verified context |
| Optional SSO registration or effective route metadata is invalid | High | Reject before calling the handler |
| A verified handler uses the wrong data scope | High | Bind database and cache execution to the verified tenant and require organization-scoped authorization in the handler |
| Admission hook or secondary dispatcher skips the declared policy | High | Restrict typed authentication short circuits to failures and block typed modes in the staff tool runner |
| Portal warnings include intentionally public or session-managed endpoints | Low | Keep warnings advisory and preserve legacy behavior |

## Resolved assumptions (autonomous defaults)

- Existing endpoint declarations stay in place to preserve per-route cookie, denial, and session behavior.
- Customer import checks apply to TypeScript sources. Compiled JavaScript may have erased context type imports.
- The auth audit covers module routes discovered by the generator. App-owned Next.js route files use their own middleware and handlers.

## Implementation Plan

1. Add the shared union and enforce it in the catch-all dispatcher and staff AI caller. Wire the optional SCIM verifier through existing SSO DI and scope verified continuations to the verified tenant.
2. Validate and report auth modes through generator discovery, module facts, and OpenAPI. Expose the CLI audit in the workspace scripts.
3. Mirror the standalone template and document the opt-in contract.
4. Exercise the catch-all handler with fixture routes for all five modes. Verify denied requests never call the handler, verified contexts stay separate, SCIM protocol responses retain their headers, and invalid effective override metadata is rejected. Verify customer and SCIM handlers execute inside their verified tenant and organization scope, and that data outside that scope stays inaccessible. Cover the typed SCIM denial when the resolver is unavailable, returns malformed output, or supplies no tenant, and the handler-owned boundary for custom routes.
5. Run the existing portal customer auth, SCIM admission, and staff authorization suites. Cover the staff AI caller and generator layouts, including derived routes in the audit. Assert typed module facts and OpenAPI security, responses, and credential examples, plus unchanged output for legacy boolean declarations. No UI flows change.

## Final Compliance Report

The design uses existing customer credentials, SSO DI and SCIM token verification, and the normal module discovery and dispatcher entry points. Existing auth methods and scopes remain available. Release requires targeted validation and the configured PR gates.

## Changelog

- 2026-12-18 — Specify typed module API authentication and route audit.
- 2026-12-18 — Define verified execution scope, effective metadata validation, and generated API documentation.
- 2026-12-23 — Include reviewed specification in implementation PR #14107 and align SCIM 503 responses with `application/scim+json`.
