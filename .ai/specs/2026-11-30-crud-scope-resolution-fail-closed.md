# CRUD request scope resolution fails closed (#9220)

Status: implementation in progress; named compatibility acceptance and protected personal QA pending.

## Problem and scope

`makeCrudRoute` previously caught a rejected `resolveOrganizationScopeForRequest` call and continued with the authenticated session's tenant/home organization. A selected or narrowed organization could not be verified, yet the handler could read or mutate the fallback organization. Propagating scope resolution failures stops context construction before hooks, interceptors, data access and mutations.

The directory resolver keeps its fallback for unregistered optional dependencies. Errors from registered entity manager or RBAC service initialization propagate to the request error handler. Successfully resolved request-bound feature scopes and valid tenant-only routes continue to use the resolver's tenant and organization restrictions. No schema, role grant, public signature or route changes are required.

## Responses and recovery

| Condition | Behavior |
| --- | --- |
| Authenticated request; scope resolution rejects | Existing CRUD error handler maps the exception. An unexpected error returns 500/`INTERNAL_ERROR`; the controlled missing-directory-table regression returns 500/`DATABASE_ERROR`; recognized transient database failures retain their existing mapping. No fallback CRUD read/write occurs. |
| Resolved organization scope is explicitly empty; organization-scoped write | 403, `organization_scope_empty`, translated common forbidden message. |
| ORM write requires a concrete organization but none is selected | 400, `organization_scope_required`, translated `api.errors.organizationRequired`, preserving the English fallback. |
| Valid resolved organization or tenant-only scope | Existing successful behavior and tenant isolation remain. |

Clients must preserve the failed operation, recover the organization selection or directory/RBAC dependency, and retry against a newly resolved scope. They must not reinterpret a scope-resolution failure as authorization to retry against the user's home organization. Operators investigate the underlying error, restore directory/RBAC availability and verify a valid scoped read and write before reopening traffic.

## Migration & Backward Compatibility

The STABLE API contract changes failure behavior for authenticated callers whose directory/RBAC lookup throws. Previously these requests could succeed against the session fallback; they now fail through the existing CRUD error handler, including tenant-only routes when their scope resolver rejects. The two refusal codes are additive and the 400 message keeps its English fallback while becoming translatable.

Retaining the swallowed-error branch through a bridge, flag or opt-in would preserve the unverified fallback read/write. The Emergency Security Exception in `BACKWARD_COMPATIBILITY.md` is therefore requested for deprecation steps 1–3 only. A named human maintainer must acknowledge this argument and the client/operator migration before merge; this document and an automated review do not grant that acceptance. Personal protected QA is also required on the full final SHA. There are no persisted-data conversions or newly invalid credentials.

Rollout requires current-head source, QA and CI evidence and named exception acceptance. Restore dependencies or correct the actor's selection for recovery. Reinstating the swallowed-error branch would restore the security defect and is not a safe operational rollback. The same source catch exists on `release/v0.10.x`; the PR requests the normal release backport after approval and merge, without changing a release branch directly.

## Verification

- Shared factory regression suite exercises GET/POST/PUT/DELETE refusal on resolver rejection; empty and missing scopes; the resolver-owned optional-dependency fallback; request-bound scopes; valid tenant-only behavior; translated 400 bodies.
- `directory/utils/__tests__/crudScopeResolution.integration.test.ts` runs the real factory, JWT/session authentication, Awilix container, directory resolver, RBAC service, PostgreSQL and ORM data engine. A test-owned directory-table outage and a registered RBAC service that throws during initialization each verify refusal on all four HTTP methods, no fallback data access and unchanged records. A successful scoped read excludes the other organization's fixture and a successful create is assigned only to the resolved tenant/organization.
- Core PostgreSQL test discovery includes this directory regression. Each run owns its disposable database and container.
- The production scope-failure change remains separate from the existing hook-order and stale-selection follow-ups in #9220. Those are not silently changed by this repair.

## Changelog

- 2026-11-30: Documented scope-failure behavior, requested compatibility exception, migration, release routing and authenticated PostgreSQL coverage.
- 2026-12-01: Preserved optional service absence and made registered directory dependency initialization failures fail closed. Added authenticated boundary coverage for all four methods.
