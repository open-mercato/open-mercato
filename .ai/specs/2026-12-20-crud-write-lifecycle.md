# Characterize the CRUD write lifecycle

## TLDR

Record the existing write lifecycle of `makeCrudRoute` and use those traces to prove a private extraction of its command-backed and ORM-backed PUT handlers preserves behavior. [Issue #11090](https://github.com/open-mercato/open-mercato/issues/11090).

## Problem

Extension authors can see an HTTP rejection before a write or after it commits. The effects completed at that point depend on the verb and persistence strategy, and no existing test compares all six paths.

## Scope

Cover POST, PUT, and DELETE in each strategy. Change only the internal PUT orchestration in the factory. Public options, extension ordering, response contracts, and the form-section adapter keep their current behavior.

## Observed order

| Strategy | Verb | Work after persistence, in order |
| --- | --- | --- |
| Command | POST | Audit log → cache invalidation → command effects → synchronous after-event → response interceptor → operation header → guard success |
| Command | PUT | Audit log → cache invalidation → command effects → response interceptor → operation and version headers → guard success → synchronous after-event |
| Command | DELETE | Audit log → cache invalidation → command effects → response interceptor → operation header → guard success → synchronous after-event |
| ORM | POST, DELETE | Route after-hook → guard success → synchronous after-event → data-engine effects → cache invalidation → response interceptor |
| ORM | PUT | Route after-hook → guard success → synchronous after-event → data-engine effects → cache invalidation → response interceptor → conditional optimistic-lock version header |

A registered guard refusal ends the request before persistence. When a route-scoped `after` hook throws or times out, the runner returns `500` or `504`, respectively. The factory uses the runner's error body and accumulated headers and skips the later stages in the table. The persisted state and completed effects remain in place. Custom `statusCode` values (200–599) apply only to request-scoped `after` hooks, where a non-2xx status ends that interceptor chain.

Operation headers are exclusive to successful command responses with undo metadata in the action log. The factory adds `x-om-optimistic-lock-updated-at` to a successful ORM PUT after response interception when the request supplied an expected version, the tenant and record ID are present, and the factory can resolve the updated timestamp. Rows describe routes with the relevant extensions and audit/effect services configured.

## Implementation Plan

1. Add a request-handler fixture beside the shared factory tests. Drive POST, PUT, and DELETE through the command bus and direct ORM paths with a successful response, a guard refusal, and a route-scoped `after` hook failure. Assert the original response seen by the interceptor, final HTTP response, persisted row, and exact ordered trace. Register the interceptor, sync subscribers, and mutation guard using the runtime registries. Verify both scoped collection and record cache invalidation while preserving unrelated entries.
2. Exercise an existing command-backed PUT entry point (`/api/customers/tags`) with its real command registered. Verify scoped mapping and the persisted result on the normal and rejection paths. Run the tests on the original factory first.
3. Extract command and ORM PUT execution into private functions inside the factory. Keep preparation, scope checks, and error translation at the route boundary. Preserve the existing persistence calls, `mapInput`, version headers, guard and subscriber payloads, response transforms, and indexer scope. Re-run the same assertions and the form-section adapter regressions.

## Compatibility and QA

HTTP schemas, event IDs, scope, command rollback, audit, and cache semantics follow the existing implementation. The fixture uses scoped synthetic records and request-local service registrations. No schema, configuration, migration, or user-facing UI change is needed. The legacy headerless route and the guarded form-section facade retain separate execution paths. Related contracts are described in [mutation guards](implemented/SPEC-041m1-mutation-guard-registry.md), [API interception](implemented/SPEC-041e-api-interceptors.md), and [form-section overrides](2026-10-22-crudform-section-overrides-framework.md).

## Compliance

The tests exercise the normal factory, DI, and extension registries. The only production edit is within the shared CRUD factory. There are no new authorization rules, data relationships, dependencies, UI surfaces, or deployment steps.

## Changelog

- 2026-12-20 — Initial spec. Independent scope review confirmed the trace fixture and PUT extraction belong in one implementation.
