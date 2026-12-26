import type { CrudFormSectionCapabilityProviderFact } from '../../modules/form-section-facts'
import type { AwilixContainer } from 'awilix'
import type { OrganizationScope } from '../auth/principal-service'
import { resolveTranslations } from '../i18n/server'
import { authorizeFeatures } from '../../security/featurePolicy'
import { resolveCrudMutationGuardService } from './mutation-guard-service'
import type { CrudMutationGuardValidateInput } from './mutation-guard'
import { recordCrudConflict, resolveGuardConflictKind } from './conflict-metrics'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MutationGuard {
  /** Unique guard ID (e.g., 'record_locks.lock-check', 'example.todo-limit') */
  id: string

  crudFormSectionCapabilities?: readonly CrudFormSectionCapabilityProviderFact[]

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

export interface MutationGuardInput {
  tenantId: string
  organizationId: string | null
  userId: string
  resourceKind: string
  resourceId: string | null
  operation: 'create' | 'update' | 'delete'
  requestMethod: string
  requestHeaders: Headers
  mutationPayload?: Record<string, unknown> | null
}

export interface MutationGuardResult {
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

export interface MutationGuardAfterInput {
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

// ---------------------------------------------------------------------------
// Entity matching
// ---------------------------------------------------------------------------

export function matchesEntity(pattern: string, entity: string): boolean {
  if (pattern === '*') return true
  if (pattern === entity) return true
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -2)
    return entity.startsWith(prefix + '.')
  }
  return false
}

// ---------------------------------------------------------------------------
// Guard runner
// ---------------------------------------------------------------------------

async function resolveBlockedMessage(message: string | undefined): Promise<string> {
  if (message !== undefined) return message
  const { translate } = await resolveTranslations()
  return translate('api.errors.operationBlocked', 'Operation blocked by guard')
}

export async function runMutationGuards(
  guards: MutationGuard[],
  input: MutationGuardInput,
  context: { userFeatures: string[] },
): Promise<{
  ok: boolean
  errorBody?: Record<string, unknown>
  errorStatus?: number
  modifiedPayload?: Record<string, unknown>
  afterSuccessCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }>
}> {
  const matching = guards
    .filter((g) => matchesEntity(g.targetEntity, input.resourceKind))
    .filter((g) => g.operations.includes(input.operation))
    .filter((g) => authorizeFeatures(g.features ?? [], { grantedFeatures: context.userFeatures }))
    .sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50))

  let payload = input.mutationPayload
  const afterSuccessCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []

  for (const guard of matching) {
    const result = await guard.validate({ ...input, mutationPayload: payload })
    if (!result.ok) {
      const body = result.body ?? { error: await resolveBlockedMessage(result.message), guardId: guard.id }
      const errorStatus = result.status ?? 422
      const conflictKind = resolveGuardConflictKind(errorStatus, body)
      if (conflictKind) {
        recordCrudConflict(conflictKind, input.resourceKind, 'crud')
      }
      return { ok: false, errorBody: body, errorStatus, afterSuccessCallbacks: [] }
    }
    if (result.modifiedPayload) payload = { ...payload, ...result.modifiedPayload }
    if (result.shouldRunAfterSuccess && guard.afterSuccess) {
      afterSuccessCallbacks.push({ guard, metadata: result.metadata ?? null })
    }
  }

  return { ok: true, modifiedPayload: payload !== input.mutationPayload ? (payload ?? undefined) : undefined, afterSuccessCallbacks }
}

// ---------------------------------------------------------------------------
// Legacy guard bridge
// ---------------------------------------------------------------------------

export function bridgeLegacyGuard(
  container: AwilixContainer,
  organizationScope?: OrganizationScope | null,
  legacyOperation?: CrudMutationGuardValidateInput['operation'],
  legacyValidationResourceId?: string,
): MutationGuard | null {
  const legacyService = resolveCrudMutationGuardService(container)
  if (!legacyService) return null

  return {
    id: '_legacy.crud-mutation-guard-service',
    targetEntity: '*',
    operations: legacyOperation ? ['create', 'update', 'delete'] : ['update', 'delete'],
    priority: 0,

    async validate(input) {
      const result = await legacyService.validateMutation({
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        ...(organizationScope !== undefined ? { organizationScope } : {}),
        userId: input.userId,
        resourceKind: input.resourceKind,
        resourceId: legacyValidationResourceId ?? input.resourceId ?? '',
        operation: legacyOperation ?? input.operation,
        requestMethod: input.requestMethod,
        requestHeaders: input.requestHeaders,
        mutationPayload: input.mutationPayload,
      })
      if (!result) return { ok: true }
      if (!result.ok) return { ok: false, status: result.status, body: result.body }
      return { ok: true, shouldRunAfterSuccess: result.shouldRunAfterSuccess, metadata: result.metadata ?? undefined }
    },

    async afterSuccess(input) {
      await legacyService.afterMutationSuccess({
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        ...(organizationScope !== undefined ? { organizationScope } : {}),
        userId: input.userId,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        operation: legacyOperation ?? input.operation,
        requestMethod: input.requestMethod,
        requestHeaders: input.requestHeaders,
        metadata: input.metadata,
      })
    },
  }
}
