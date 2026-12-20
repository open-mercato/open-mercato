# Server-first initial data for backend pages

Status: Proposed · 2026-12-20 · Refs #2983

## TLDR

Deliver the first authorized Companies result with the backend page. An eligible hard load should show the same rows as the first browser GET, with zero browser GETs for that result during hydration. Keep the existing browser path whenever the server cannot prove equivalence before it reads.

## Overview

The [June roadmap](2026-06-03-enterprise-performance-stability-hardening.md) records the audit finding. [First-load sidebar design](implemented/2026-04-03-backend-first-load-client-first-sidebar.md) keeps navigation off the critical path. #11931 reuses staff auth and locale resolution. Neither supplies customer rows. This proposal covers backend page data only. Persistent backend chrome and portal navigation caches need separate identity, revocation and storage analysis.

## Problem Statement

At fc34c9bef5 both backend catch-alls pass only route params. Companies and People start their reads in effects after hydration. The initial data in DataTable belongs to saved perspectives. Seeding it with company rows would corrupt that query and leave the page effect intact.

## Proposed Solution

Make a server page wrapper the opt-in. The route manifest already loads the default export. Keep the client component behind the wrapper, preserving the original page metadata and handle. Only Companies opts in initially. Measure People as the unchanged control. No filename convention, CLI discovery change or new public route field is necessary for this pilot. A generator for additional pages comes after the pilot proves parity.

## Architecture

1. Preserve auth, MFA, feature checks, organization adjustment, middleware redirect and component resolution in both catch-alls. Recognize an opted-in server wrapper by registration against its exact component identity. Store only static read descriptors. A missing registration, replacement, wrapper or props transform uses the unchanged render path. Never inspect arbitrary client reference properties. Verify identity across generated shards and packaged builds.
2. Run the read within the owned request lifetime. Use a fixed GET descriptor for the Companies collection. Derive the organization from the same authorized effective scope published by PageAccessProvider. Never accept a URL, identity, header map or organization from page query parameters. Skip prefetch requests, ambiguous scopes, unknown providers and any filters, perspective or time zone state unavailable on the server. An extension that can affect the request must have a server-visible parity declaration before activation. A browser check after transmission is too late.
3. Reuse the canonical dispatcher with its route manifest and actual API authorization, request interceptors, database scope, CRUD filters, transforms, enrichment, response interceptors and audit behavior. Preserve the same request services and disposal ownership. Do not query QueryEngine directly or invoke a route handler alone. Do not synthesize a trusted auth result. The current dispatcher creates its own container. Establish a supported request-bound dispatch path and test disposal before enabling the pilot.
4. Share one query serializer and one response decoder. Initially allow only the default page 1, size 20, default sort and no search or filters. Preserve totals, capped totals, page correction, custom fields, mappings and cache status. Serialize only the authorized JSON payload and minimum matching metadata. Never expose cookies, credentials, the container or unfiltered records.
5. Seed the page's TanStack query inside an isolated per-render client. Never populate the module-level QueryProvider client during SSR. Match resource, normalized query, tenant, principal, effective organization, locale, extension scope and a request generation. Use a single hydration handoff. A new generation cannot inherit an old result. A mismatch falls back to apiCall. An older response cannot overwrite a newer mutation. Preserve invalidation on mutation, refresh, scope switch, logout and remount. Do not persist rows.
6. Only a complete successful JSON response qualifies. Preserve redirects and denials. Missing auth, denied access and middleware redirects must never serialize data. Handle response cookie changes and other browser-dependent side effects via the existing browser path. Bound read time and payload size, cancel on disconnect and avoid duplicate retries after dispatch. Verify that failed reads do not double-charge rate limits or duplicate audit records.

## Data Models

Transient per-request seed only. No database changes, migrations, new retention or cross-request cache. Use the existing Companies response schema. No changes to money, relationships, encryption or optimistic locking.

## API Contracts

GET /api/customers/companies retains customers.companies.view and all existing query and response semantics. The unchanged control is GET /api/customers/people. Keep the browser apiCall implementation for later reads. The pilot requires no new endpoint. The dispatcher currently exposes GET with request and route params only. Any additive request context adapter must remain server-only and separate from user-controlled request fields.

## UI/UX

No changes to layout, copy or keyboard behavior. On an eligible load, render rows or the existing empty state immediately. Preserve loading, error, retry, pagination, sorting, filters, saved views and row actions on fallback. A table or form still receives its normal mapped values. A future detail pilot must preserve updatedAt and unsaved edits before adopting this approach.

## Edge Cases and Integration Coverage

Use self-contained API fixtures and clean up in finally. Use synthetic data for screenshots. Test production builds in the app and scaffold.

| Scenario | Required evidence |
| --- | --- |
| Authorized default Companies and empty tenant | Compare rendered IDs, custom fields, totals and order with a separately captured canonical GET. One server read and zero duplicate browser collection GETs through hydration. |
| Anonymous, expired, revoked, MFA, missing feature, middleware redirect | Preserve redirect or denial. No protected read after a failed page guard. Inspect HTML and RSC responses for absence of fixture markers. |
| Two principals, tenants and organizations, adjusted organization, switch in flight | Concurrent renders never share rows. Effective organization header matches the browser path. Old responses cannot repopulate the new view. |
| Interceptor narrows IDs, enrichers redact fields, route override, header provider, page replacement | Compare final payload and hook order with the canonical request. Unsupported combinations perform no server read. |
| Search, sort, pages, date filter, persisted perspective, locale change, history navigation | Observe the correct query and no flash of default or stale rows. Exercise capped results and invalid page correction. |
| Timeout, malformed response, 403, 429, 500, disconnect | No seed on failure. Preserve error and session behavior. Count audit events, rate limit charges and request disposal. |
| Edit, delete, manual refresh and logout | Revalidate through existing guarded flows. No stale replay or scope bleed. |
| People, non-adopting forms and scaffold | Original client reads and extension props remain unchanged. Verify generated app parity. |

Measure cold TTFB, time to first correct row, transferred bytes and browser collection requests over repeated fresh contexts against the same production fixture. Record medians and tail latency. Reject rollout if earlier rows come at the cost of a new blocking waterfall or a security regression.

## Risks & Impact Review

| Severity and area | Failure | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Critical, isolation | A browser-only header narrows results after HTML already contains broader data | Require server-visible proof before reading and test negative payloads | Unclassified extensions must stay client-only |
| High, runtime | Nested dispatch creates a second request scope or drops response side effects | Prove dispatcher ownership, audit counts and cleanup | Some routes will remain ineligible |
| High, cache | A late response survives an organization switch | Isolated clients, generation checks and invalidation tests | Browser history must be tested separately |
| Medium, latency | Server work delays first paint | Bound work, compare production traces and disable the opt-in on regression | Slow deployments may see no benefit |

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| First adopter | Companies only, with People as control | Both have measurable effect-based reads |
| How to preserve extension scope | Disable server reads unless the dispatcher and all request header providers can prove equivalent scope before serialization. ⚠ NEEDS HUMAN CONFIRMATION | The current client provider registry is dynamic. Confirm the shared server-side contract before activation. |

## Implementation Plan

1. Characterize baseline requests and page guards in integration tests. Freeze API response parity and extension behavior.
2. Establish the request-bound dispatch and provider contract with isolation, error and cleanup tests. Block activation until the scope proof is available.
3. Add the wrapper and mirrored catch-all handoff, isolated seed consumer and Companies adoption. Verify non-adopters and template sync.
4. Run the matrix above, attach sanitized evidence and compare performance. Expand only after review.

## Migration & Backward Compatibility

Keep existing modules working without opt-in. No auth code change, public prop removal, new mandatory metadata, migration or release-line backport. Roll back by removing the Companies opt-in. Existing clients continue using the same API.

## Final Compliance Report

Design only. The dispatcher and extension contract needs review. All runtime, browser, isolation and performance acceptance criteria remain unverified.

## Changelog

- 2026-12-20 — Proposed the Companies pilot and defined parity and rollback criteria.
