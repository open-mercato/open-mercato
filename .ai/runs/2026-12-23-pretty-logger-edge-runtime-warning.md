# Execution Plan: Fix Edge Runtime warning in `transport.pretty.ts`

Engine: om-auto-create-pr (steps: 3, --loop: no)

## Goal

Eliminate the Next.js Edge Runtime static analysis warning (`process.stdout` / `process.stderr` not supported in Edge Runtime) emitted from `packages/shared/dist/lib/logger/transport.pretty.js` when Edge-compiled entrypoints (`apps/mercato/src/instrumentation.ts`, `apps/mercato/src/proxy.ts`) statically import `@open-mercato/shared/lib/logger`.

## Scope

- `packages/shared/src/lib/logger/transport.pretty.ts` — alias `process` through a local `nodeProcess` binding inside `resolveStream()` (matching `transport.server.ts` and `apps/mercato/src/instrumentation.ts`), read `nodeProcess?.stderr` / `nodeProcess?.stdout`, and bail early in `emit()` if no stream is available.
- `packages/shared/src/lib/logger/__tests__/logger.test.ts` — add unit/regression tests covering absence of direct `process.stdout`/`process.stderr` member expressions in `transport.pretty.ts` and safe no-op behavior when streams are absent.

### Non-goals

- Changing logger transport selection, formatting, redaction, or public exports in `@open-mercato/shared/lib/logger`.
- Refactoring unrelated files in `packages/shared`.

## Implementation Plan

### Phase 1: Fix pretty transport and add regression tests

- **1.1** Update `resolveStream()` and `emit()` in `packages/shared/src/lib/logger/transport.pretty.ts` to access `stdout`/`stderr` through a local `nodeProcess` reference and guard missing streams.
- **1.2** Add regression tests in `packages/shared/src/lib/logger/__tests__/logger.test.ts` verifying no direct `process.stdout`/`process.stderr` references and safe behavior when streams are unavailable.

### Phase 2: Validation

- **2.1** Rebuild `@open-mercato/shared` and run the configured validation gate.

## Risks

- A minifier or bundler could theoretically inline a trivial `const nodeProcess = process` alias; using the same guarded expression `(typeof process === 'undefined' ? undefined : process)` as `transport.server.ts` prevents constant-folding and avoids triggering Next.js Edge Runtime's static check.

## Progress
PR: #14135

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix pretty transport and add regression tests

- [x] 1.1 Update `resolveStream()` and `emit()` in `packages/shared/src/lib/logger/transport.pretty.ts` — 83d2767dc7e
- [x] 1.2 Add regression tests in `packages/shared/src/lib/logger/__tests__/logger.test.ts` — 83d2767dc7e

### Phase 2: Validation

- [x] 2.1 Rebuild packages and run validation gate — 83d2767dc7e
