# Workflow CALL_API mocks and record/replay

## TLDR

Add an opt-in, request-local seam for deterministic CALL_API testing. Existing live execution and unmocked dry-run refusal remain unchanged.

## Overview

This extends CALL_API and the test-step behavior in [the workflow redesign](2026-07-26-workflows-ux-redesign.md). The implementation is confined to the OSS workflows module.

## Problem Statement

CALL_API normally requires live internal HTTP execution and a one-time credential. Tests and evaluation callers need deterministic responses without those effects, plus an explicit way to record and replay guarded live calls.

## Proposed Solution

Expose `withWorkflowApiMockContext` and reusable mock sessions backed by AsyncLocalStorage. Mock mode matches HTTP method, URL and optional step/activity identifiers. Record mode preserves live guards and captures fixtures with sensitive headers and query parameters redacted. Replay mode consumes those fixtures without issuing credentials or making requests. Misses fail by default; dry runs never fall through to live execution.

## Architecture

`lib/api-mock-context.ts` owns server-only context and fixture handling. `lib/api-mock-schemas.ts` contains browser-safe input schemas. The executor checks the active context before credential issuance. DI exposes `workflowApiMockContext`; package subpaths expose the server context and pure schemas separately. No new module or production dependency is required.

## Data Models

Rules, usage counters and fixtures are in-memory session values. No entity, table, retained personal data or migration is introduced. Record-mode response bodies remain caller-controlled fixture data and require the caller's normal data handling policy.

## API Contracts

`POST /api/workflows/definitions/[id]/test-step` accepts optional `apiMocks` and `activityId`. The existing test-run permission and definition scope checks apply. Nonempty mocks may return the existing simulated envelope with `mocked: true`, or a new `mockFailed` envelope with a stable error code. Invalid rules return 400. Omitted or empty mocks preserve the existing CALL_API refusal response.

## Migration & Backward Compatibility

The API inputs, response branch, DI registration and package exports are additive. Existing definitions, live CALL_API output, activity IDs, refusal branches, SSRF checks, principal checks and tenant checks retain their behavior. Existing callers need no migration. Browser-reachable module metadata exports only pure schemas and erased context types.

## Integration Coverage

`TC-WF-14895-call-api-mocks.spec.ts` creates and removes its own definition and exercises the live test-step route: interpolated scoped mock success, activity mismatch, invalid rules and unchanged omitted/empty mock refusal. Existing `TC-WF-13908-call-api-endpoint-traversal.spec.ts` covers live endpoint guards. Unit and route suites cover concurrent context isolation, record/replay, redaction, cancellation, HTTP failures and dry-run refusal. There is no changed UI path; the existing definitions editor remains the closest observable UI surface.

## Risks & Impact Review

| Failure scenario | Severity | Mitigation and residual risk |
| --- | --- | --- |
| A dry run executes a live request on a mock miss. | High | Force miss refusal for dry runs; cover with executor tests and the live test-step case. |
| Concurrent requests consume each other's mocks. | High | AsyncLocalStorage isolates contexts; unit tests overlap sessions. |
| Recorded fixture headers or URLs retain credentials. | High | Redact sensitive names and embedded URL credentials; test round trips. Response bodies intentionally remain fixture content. |
| Caller-controlled URLs and glob rules block the event loop. | Medium | Cap resolved URL length before matching (`4096` chars), use literal/single-wildcard/`**`-only fast paths with early impossibility exits, and enforce an aggregate matching-work budget (`65,536` ops) failing closed with `workflow_api_mock_error`. |
| Server-only async hooks enter a client bundle. | Medium | Keep pure schemas separate and verify value imports in unit tests. |

## Final Compliance Report

No database, UI, monetary value, ACL feature or event contract is added. Existing runtime guards are preserved. Hosted CI validates the final revision; adding coverage does not change application behavior.

## Changelog

- 2026-12-30 — Documented the shipped additive seam and its committed API integration coverage during PR #14895 review.
- 2026-12-30 — Added resolved URL length cap, glob matcher fast paths / early exits, and aggregate matching-work budget across inline mock rules.
