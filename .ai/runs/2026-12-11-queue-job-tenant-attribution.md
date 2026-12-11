# Execution plan — queue job tenant attribution

Engine: om-auto-create-pr (steps: 7, --loop: no)

## Goal

Every queued job carries an observability-only record of the tenant it was enqueued for, under a new reserved metadata key `metadata._tenant`, so later consumers (the planned Enterprise APM "Tenant Health" view, worker diagnostics) can aggregate queue work per tenant without parsing producer-specific payload shapes.

## Context and decisions (from research, 2026-12-11)

- `metadata.tenantId` is a security contract: `resolveDeclaredDatabaseJobContext` (`packages/shared/src/lib/db/declarations.ts`) prefers it over the payload tenant to bind the worker's RLS tenant, and 10+ module job providers throw on a mismatch. Attribution therefore MUST use a separate key and MUST NOT be read by any job provider.
- `currentDatabaseExecutionContext()` is always `undefined` in OSS (only Enterprise RLS registers an adapter). Workers, subscribers, the scheduler and the CLI have no ambient tenant in OSS. The payload is the primary source: ~85% of queues already carry a tenant at top level, `scope.tenantId`, or `options.tenantId` (the `events` queue).
- Resolution order at enqueue (first match wins):
  1. Payload: `tenantId`, `scope.tenantId`, `options.tenantId`. Present values must agree; disagreement, an explicit `null`, or a non-UUID value means "no attribution" with no ambient fallback (an explicit `null` marks a global/system job).
  2. Ambient `currentDatabaseExecutionContext()` when `kind === 'tenant'` (RLS installs).
  3. Ambient tenant of the job currently being dispatched (propagated through an AsyncLocalStorage that the strategies enter around the handler, like `runJobInTrace`), so chained jobs inherit it.
  4. Otherwise the key is omitted (APM maps this to `__system__`).
- The value is a lowercase UUID string. It is forgeable and plaintext (like `_trace`); it is never used for authorization.
- Out of scope (Non-goals): tenant as a metric label (never), tenant as a span attribute or `reportError` attribute or log field (deferred owner decision; the stored key keeps this additive), `organizationId`, a public `EnqueueOptions.metadata`, changes to `metadata.tenantId` semantics, Queue Status UI changes.

## Scope

- `packages/queue-provider-kit/src/attribution.ts` (new, exported as `./attribution`).
- Enqueue + dispatch in `packages/queue-provider-local/src/strategy.ts`, `packages/queue-provider-bullmq/src/strategy.ts` (both the `bullmq-otel` and own-carrier branches), `packages/queue/src/driver-runtime.ts`.
- `packages/queue/src/attribution.ts` re-export (mirrors `tracing.ts`).
- Tests in `packages/queue/src/__tests__/`.
- Docs: `apps/docs/docs/framework/runtime/telemetry.mdx`, `packages/queue/AGENTS.md` rule.

## Implementation Plan

### Phase 1: Attribution helper

1.1 Add `attribution.ts` to `queue-provider-kit`: `resolvePayloadTenant`, `attachTenantMetadata`, `runWithJobTenant`, `readJobTenant`, globalThis-keyed ALS, never throws; export path `./attribution`; re-export from `@open-mercato/queue`.
1.2 Unit tests for resolution order, conflicts, null/invalid values, ALS propagation, no-throw behavior, and that `resolveDeclaredDatabaseJobContext` ignores `_tenant`.

### Phase 2: Wire into the three dispatch paths

2.1 Local strategy: attach at enqueue (incl. coalesced follow-ups), enter the job tenant around the handler.
2.2 BullMQ strategy: attach at enqueue regardless of `bullmq-otel`, enter the job tenant in both dispatch branches.
2.3 External driver runtime: attach at enqueue, enter the job tenant around the handler.
2.4 Tests: end-to-end through the local strategy and the external driver runtime (envelope carries `_tenant`; chained enqueue inside a handler inherits it).

### Phase 3: Docs

3.1 Document `_tenant` next to `_trace` in the telemetry docs and add the observability-only rule to `packages/queue/AGENTS.md`.

## Review follow-up

Independent review (approve, minors/nits only) fixed in 9738d5fde3: event envelopes fall back to the event `payload.tenantId`; a non-tenant database context means no attribution; `resolvePayloadTenant` made private; tests for coalesced follow-ups, sealed payloads and combined BullMQ metadata; doc wording.

## Risks

- The full gate's `yarn test` needs `LANG=en_US.UTF-8` on a Polish-locale machine (`backups/engine-progress.test.ts` renders translated labels) — unrelated environment issue.
- A throwing resolver would break enqueue: the helper swallows every error and returns the metadata unchanged.
- A future contributor could treat `_tenant` as trusted: guarded by docs, the AGENTS.md rule and a test that job context resolution ignores it.
- ~50 extra bytes per external envelope count toward `maxPayloadBytes` (smallest limit 48 KB) — negligible.
- Coalesced jobs keep the first or last enqueuer's metadata; coalesce keys are tenant-scoped in practice.

## Progress

PR: #12314

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Attribution helper

- [x] 1.1 Add the attribution helper to queue-provider-kit — 93cc83393b
- [x] 1.2 Unit tests for the attribution helper — 699d7a4b89

### Phase 2: Wire into the three dispatch paths

- [x] 2.1 Local strategy enqueue and dispatch — 50542b860f
- [x] 2.2 BullMQ strategy enqueue and dispatch — 6c3ec0a67f
- [x] 2.3 External driver runtime enqueue and dispatch — 3f01341a8b
- [x] 2.4 End-to-end propagation tests — 6e40535e02

### Phase 3: Docs

- [x] 3.1 Document `_tenant` and the observability-only rule — fff3396fdb
