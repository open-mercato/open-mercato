# SPEC-041m1 — Mutation Guard Registry

| Field | Value |
|-------|-------|
| **Parent** | [SPEC-041m — Mutation Lifecycle](./SPEC-041m-mutation-lifecycle.md) |
| **Status** | Draft |

## Goal

Evolve the singleton `crudMutationGuardService` DI token into a multi-guard registry with auto-discovery. Guards are for **cross-cutting policy enforcement** (locks, limits, compliance rules).

---

## Guard Contract

```typescript
// packages/shared/src/lib/crud/mutation-guard-registry.ts

interface MutationGuard {
  /** Unique guard ID (e.g., 'record_locks.lock-check', 'example.todo-limit') */
  id: string

  /** Target entity or '*' for all entities */
  targetEntity: string | '*'

  /** Which operations this guard applies to */
  operations: ('create' | 'update' | 'delete')[]

  /** Execution priority (lower = earlier). Default: 50 */
  priority?: number

  /** ACL feature gating — guard only runs if user has these features */
  features?: string[]

  /** Validate before mutation. Return ok:false to block, modifiedPayload to transform. */
  validate(input: MutationGuardInput): Promise<MutationGuardResult>

  /** Optional post-mutation callback (for cleanup, cache invalidation, etc.) */
  afterSuccess?(input: MutationGuardAfterInput): Promise<void>
}

interface MutationGuardInput {
  tenantId: string
  organizationId: string | null
  userId: string
  resourceKind: string
  resourceId: string | null          // null for create
  operation: 'create' | 'update' | 'delete'
  requestMethod: string
  requestHeaders: Headers
  mutationPayload?: Record<string, unknown> | null
}

interface MutationGuardResult {
  ok: boolean
  /** HTTP status for rejection (default: 422) */
  status?: number
  /** Error message for rejection */
  message?: string
  /** Full error body for rejection (overrides message) */
  body?: Record<string, unknown>
  /** Modified payload — merged into mutation data if ok:true */
  modifiedPayload?: Record<string, unknown>
  /** Should afterSuccess run? (default: false) */
  shouldRunAfterSuccess?: boolean
  /** Arbitrary metadata passed to afterSuccess */
  metadata?: Record<string, unknown>
}

interface MutationGuardAfterInput {
  tenantId: string
  organizationId: string | null
  userId: string
  resourceKind: string
  resourceId: string
  operation: 'create' | 'update' | 'delete'
  requestMethod: string
  requestHeaders: Headers
  metadata?: Record<string, unknown> | null
}
```

---

## Guard Runner

```typescript
/** Run all matching guards in priority order. Stops on first rejection. */
async function runMutationGuards(
  guards: MutationGuard[],
  input: MutationGuardInput,
  context: { userFeatures: string[] },
): Promise<{
  ok: boolean
  response?: Response
  modifiedPayload?: Record<string, unknown>
  afterSuccessCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }>
}> {
  const matching = guards
    .filter(g => matchesEntity(g.targetEntity, input.resourceKind))
    .filter(g => g.operations.includes(input.operation))
    .filter(g => !g.features?.length || g.features.every(f => context.userFeatures.includes(f)))
    .sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50))

  let payload = input.mutationPayload
  const afterSuccessCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []

  for (const guard of matching) {
    const result = await guard.validate({ ...input, mutationPayload: payload })
    if (!result.ok) {
      const body = result.body ?? { error: result.message ?? 'Operation blocked by guard', guardId: guard.id }
      return { ok: false, response: json(body, { status: result.status ?? 422 }), afterSuccessCallbacks: [] }
    }
    if (result.modifiedPayload) payload = { ...payload, ...result.modifiedPayload }
    if (result.shouldRunAfterSuccess && guard.afterSuccess) {
      afterSuccessCallbacks.push({ guard, metadata: result.metadata ?? null })
    }
  }

  return { ok: true, modifiedPayload: payload !== input.mutationPayload ? payload : undefined, afterSuccessCallbacks }
}
```

---

## Entity Matching

Guards use entity pattern matching:

```typescript
function matchesEntity(pattern: string, entity: string): boolean {
  if (pattern === '*') return true
  if (pattern === entity) return true
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -2)
    return entity.startsWith(prefix + '.')
  }
  return false
}
```

---

## Auto-Discovery

```typescript
// In module's data/guards.ts (new auto-discovered file)
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'

export const guards: MutationGuard[] = [...]
```

`yarn generate` discovers `data/guards.ts` and generates `guards.generated.ts`.

---

## Legacy Guard Bridge

The existing `crudMutationGuardService` DI token continues to work unchanged. The factory wraps it as a registry entry:

```typescript
function bridgeLegacyGuard(container: AwilixContainer): MutationGuard | null {
  const legacyService = resolveCrudMutationGuardService(container)
  if (!legacyService) return null

  return {
    id: '_legacy.crud-mutation-guard-service',
    targetEntity: '*',
    operations: ['update', 'delete'],  // Legacy only covered PUT/DELETE
    priority: 0,                        // Runs first (lowest priority number)

    async validate(input) {
      const result = await legacyService.validateMutation({
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: input.userId,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId ?? '',
        operation: input.operation,
        requestMethod: input.requestMethod,
        requestHeaders: input.requestHeaders,
        mutationPayload: input.mutationPayload,
      })
      if (!result) return { ok: true }
      if (!result.ok) return { ok: false, status: result.status, body: result.body }
      return { ok: true, shouldRunAfterSuccess: result.shouldRunAfterSuccess, metadata: result.metadata ?? null }
    },

    async afterSuccess(input) {
      await legacyService.afterMutationSuccess({
        tenantId: input.tenantId, organizationId: input.organizationId,
        userId: input.userId, resourceKind: input.resourceKind, resourceId: input.resourceId,
        operation: input.operation, requestMethod: input.requestMethod, requestHeaders: input.requestHeaders,
        metadata: input.metadata,
      })
    },
  }
}
```

---

## Example: `example/data/guards.ts`

```typescript
// packages/core/src/modules/example/data/guards.ts
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'

export const guards: MutationGuard[] = [
  {
    id: 'example.todo-limit',
    targetEntity: 'example.todo',
    operations: ['create'],
    features: ['example.view'],
    priority: 50,

    async validate(input) {
      // Guards don't receive em directly — use DI container if needed
      if (input.operation !== 'create') return { ok: true }
      // Policy check: max 100 todos
      return { ok: true }  // Simplified — full implementation uses container
    },
  },
]
```

---

## Integration Tests

### Custom dictionary and bulk deal writes (#11491)

The customer dictionary entry upsert selects `create` or `update` after looking up the entry in the command's write scope. The dictionaries update and delete routes and both bulk deal enqueue routes run registered guards through the shared wrapper, including the legacy bridge. Guard rejection stops the write or enqueue. Rewritten values pass the existing input validators before use.

The route and command suites exercise guard selection on upsert, registry rejection before enqueue, transformed values and the legacy lifecycle. The established dictionary and bulk deal integration scenarios continue to cover the normal API workflows.

TC-CRM-GUARD-11491 verifies that denied dictionary creates, upserts, updates and deletes leave records unchanged. Denied bulk updates preserve deal owners and stages and create no progress jobs.

### TC-UMES-ML01: Guard registry blocks create when todo limit reached

**Type**: API (Playwright)

**Steps**:
1. Create 100 todos via API
2. Attempt to create todo #101
3. Assert 422 with limit message

### TC-UMES-ML05: Legacy `crudMutationGuardService` bridge still works

**Type**: API (Playwright) — backward compat validation

### TC-UMES-ML06: Guard runs on POST (create) — previously skipped

**Type**: API (Playwright)

### TC-UMES-ML08: Multiple guards run in priority order, first rejection wins

**Type**: API (Playwright)

### TC-UMES-ML09: Guard `modifiedPayload` transforms mutation data

**Type**: API (Playwright)

---

### Custom route rewrite boundaries (#11490, #12884)

Custom writes revalidate the merged guard payload before persistence. A purge's
`entityType` is also its guard resource identity. A validated rewrite to another
entity type runs the complete guard pipeline again with that target and the same
authenticated scope. Only callbacks and metadata from the final validation pass
run after the purge is queued. A denied target is never queued; an invalid rewrite
or a second target change returns HTTP 400 without logging or callbacks. This
bounds reauthorization to one extra pass and rejects cycles. Unchanged payloads
keep the existing single validation pass. Shared guard signatures are unchanged.

`custom-route-guard-payloads.test.ts` exercises registered guards through the real
route wrapper, including purge event/callback identity and invalid rewrites.
`entities/__integration__/TC-API-ENT-11490-registered-guard-boundaries.spec.ts`
bootstraps the app runtime and registers guards without replacing persistence or
scope services. It checks rewritten reply parents against another Person's real
email anchor, committed custom-entity restrictions, and denial of a rewritten
purge target plus a successful reauthorized-target control. Fixtures are scoped and cleaned up. Live execution
requires the approved integration environment; unit passes do not establish it.

## Files Touched

| Action | File |
|--------|------|
| **NEW** | `packages/shared/src/lib/crud/mutation-guard-registry.ts` |
| **NEW** | `packages/core/src/modules/example/data/guards.ts` |
| **MODIFY** | `packages/shared/src/lib/crud/factory.ts` (add guard calls to POST, normalize DELETE) |
| **MODIFY** | `packages/shared/src/lib/crud/mutation-guard.ts` (add @deprecated) |
| **MODIFY** | Generator scripts (discover `data/guards.ts`) |
| **MODIFY** | Bootstrap registration (register guards) |

### Workflow code overrides (2026-12-16, #11491)

`PUT /api/workflows/definitions/code:<workflowId>` uses the registry-aware route
wrapper with the logical `update` operation, including when it creates the first
persisted override. Guard transformations are revalidated before writing, and
post-success callbacks receive the persisted override ID after commit. Legacy DI
guards remain bridged. Main already implements this policy; the release-line
inline override path receives the same behavior without the unrelated command
refactoring. Registry veto, invalid transformation, and create/update persistence
regressions cover the release fix. No public contract or schema change.
