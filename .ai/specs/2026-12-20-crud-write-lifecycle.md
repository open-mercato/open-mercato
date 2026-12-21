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
| ORM | POST, PUT, DELETE | Route after-hook → guard success → synchronous after-event → data-engine effects → cache invalidation → response interceptor |

A registered guard refusal ends the request before persistence. A rejecting response interceptor keeps the persisted state and the effects that preceded it. It cuts off the later stages in the table and returns its own status, body, and headers. An operation header is attached on a successful command response when the action log supplies undo metadata. Direct ORM responses carry no command operation header. Rows describe routes with the relevant extensions and audit/effect services configured.

## Implementation Plan

1. Add a request-handler fixture beside the shared factory tests. Drive POST, PUT, and DELETE through the command bus and direct ORM paths with a successful response, a guard refusal, and a response-interceptor refusal. Assert the original response seen by the interceptor, final HTTP response, persisted row, and exact ordered trace. Register the interceptor, sync subscribers, and mutation guard using the runtime registries. Verify both scoped collection and record cache invalidation while preserving unrelated entries.
2. Exercise an existing command-backed PUT entry point (`/api/customers/tags`) with its real command registered. Verify scoped mapping and the persisted result on the normal and rejection paths. Run the tests on the original factory first.
3. Extract command and ORM PUT execution into private functions inside the factory. Keep preparation, scope checks, and error translation at the route boundary. Preserve the existing persistence calls, `mapInput`, version headers, guard and subscriber payloads, response transforms, and indexer scope. Re-run the same assertions and the form-section adapter regressions.

## Compatibility and QA

HTTP schemas, event IDs, scope, command rollback, audit, and cache semantics follow the existing implementation. The fixture uses scoped synthetic records and request-local service registrations. No schema, configuration, migration, or user-facing UI change is needed. The legacy headerless route and the guarded form-section facade retain separate execution paths. Related contracts are described in [mutation guards](implemented/SPEC-041m1-mutation-guard-registry.md), [API interception](implemented/SPEC-041e-api-interceptors.md), and [form-section overrides](2026-10-22-crudform-section-overrides-framework.md).

## Compliance

The tests exercise the normal factory, DI, and extension registries. The only production edit is within the shared CRUD factory. There are no new authorization rules, data relationships, dependencies, UI surfaces, or deployment steps.

## Changelog

- 2026-12-20 — Initial spec. Independent scope review confirmed the trace fixture and PUT extraction belong in one implementation.
