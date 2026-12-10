# Execution Plan: CommandBus Span and Duration Histogram Telemetry

Source doc: .ai/specs/2026-12-10-command-bus-telemetry.md
Spec PR: #12181
Issue: #12175

## Goal

Instrument `CommandBus.execute()` and `CommandBus.undo()` in `@open-mercato/shared` with an internal telemetry span (`command <commandId>`) and a second-scaled duration histogram (`om.command.duration`) using the existing shared telemetry runtime bridge, with cardinality protection after handler resolution, fault isolation, comprehensive unit tests, documentation updates, and Delta capability archival.

## Scope

- `packages/shared/src/lib/commands/command-bus.ts` — post-resolution span & histogram instrumentation, deferred post-commit annotation, span-only `error.type`, and fault-isolated throttled metric warning.
- `packages/shared/src/lib/commands/__tests__/command-bus.test.ts` — unit tests covering all spec scenarios (and verifying all existing `commands/__tests__` suites pass unchanged).
- `.ai/specs/2026-04-29-telemetry-and-otel.md`, `packages/telemetry/README.md`, `apps/docs/docs/framework/runtime/telemetry.mdx`, `packages/shared/AGENTS.md` — metric table, runtime docs, and module guidance.
- `.ai/specs/capabilities/command-bus-telemetry.md` — Delta capability archive.

### Non-goals

- No tenant, organization, user, or record IDs in metric labels.
- No per-interceptor or per-phase sub-spans.
- No changes to command behavior, error propagation, return shapes, transaction boundaries, or deferred post-commit execution.
- No UI or HTTP API changes.

## Risks

- `CommandBus` sits on every domain write path: wrap strictly after `resolveHandler`, isolate telemetry failures in `try/catch`, and rethrow command errors unchanged.
- Metric cardinality: never emit telemetry with an unresolved/arbitrary `commandId`.

## Progress

PR: #12182

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Instrument CommandBus execute, redo, and undo

- [x] 1.1 Add telemetry helpers (throttled metric failure logger, error classifier, safe span attribute setter, observed-command wrapper) — 9a27e59c74
- [x] 1.2 Wrap CommandBus.execute() and CommandBus.undo() after resolveHandler with deferred post-commit annotation — 9a27e59c74

### Phase 2: Unit tests

- [x] 2.1 Add CommandBus telemetry unit tests covering execute, redo, undo, errors, unknown IDs, nesting, deferred post-commit, and fault isolation — 3d01385620
- [x] 2.2 Verify all existing commands test suites pass unchanged — 3d01385620

### Phase 3: Documentation and Delta archive

- [x] 3.1 Update telemetry metric tables, runtime docs, and shared AGENTS.md — d9cbbd4fbf
- [x] 3.2 Archive the Delta capability spec at .ai/specs/capabilities/command-bus-telemetry.md — d8e1ed2a1a
- [x] 3.3 Run full validation gate and review loop — 32f8e7beaa
