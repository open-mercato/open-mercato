import type { AwilixContainer } from 'awilix'
import type { OrganizationScope } from '../auth/principal-service'
import { createLogger } from '../logger'
import { resolveCrudMutationGuardService } from './mutation-guard-service'
import { recordCrudConflict, resolveGuardConflictKind } from './conflict-metrics'

const logger = createLogger('shared').child({ component: 'crud' })

export type CrudMutationGuardValidationSuccess = {
  ok: true
  shouldRunAfterSuccess: boolean
  metadata?: Record<string, unknown> | null
}

export type CrudMutationGuardValidationFailure = {
  ok: false
  status: number
  body: Record<string, unknown>
}

export type CrudMutationGuardValidationResult =
  | CrudMutationGuardValidationSuccess
  | CrudMutationGuardValidationFailure

export type CrudMutationGuardValidateInput = {
  tenantId: string
  organizationId?: string | null
  organizationScope?: OrganizationScope | null
  userId: string
  resourceKind: string
  resourceId: string
  operation: 'create' | 'update' | 'delete' | 'custom'
  requestMethod: string
  requestHeaders: Headers
  mutationPayload?: Record<string, unknown> | null
}

export type CrudMutationGuardAfterSuccessInput = {
  tenantId: string
  organizationId?: string | null
  organizationScope?: OrganizationScope | null
  userId: string
  resourceKind: string
  resourceId: string
  operation: 'create' | 'update' | 'delete' | 'custom'
  requestMethod: string
  requestHeaders: Headers
  metadata?: Record<string, unknown> | null
}

/**
 * @deprecated Resolves ONLY the single DI-registered `crudMutationGuardService`,
 * so it silently bypasses every guard in the global mutation-guard store
 * (`getAllMutationGuardInstances()`). Use the full registry instead:
 * `runRouteMutationGuards()` from `@open-mercato/shared/lib/crud/route-mutation-guard`
 * for custom write routes, or `runMutationGuards()` from
 * `@open-mercato/shared/lib/crud/mutation-guard-registry` directly. The legacy
 * service is still honored on the modern path via `bridgeLegacyGuard()`. This
 * function will be removed in a future release.
 */
export async function validateCrudMutationGuard(
  container: AwilixContainer,
  input: CrudMutationGuardValidateInput,
): Promise<CrudMutationGuardValidationResult | null> {
  const service = resolveCrudMutationGuardService(container)
  if (!service) return null
  const result = await service.validateMutation(input)
  if (result && !result.ok) {
    const conflictKind = resolveGuardConflictKind(result.status, result.body)
    if (conflictKind) {
      recordCrudConflict(conflictKind, input.resourceKind, 'crud')
    }
  }
  return result
}

/**
 * @deprecated Runs ONLY the single DI-registered `crudMutationGuardService`'s
 * after-success hook, skipping the registry guards' `afterSuccess` callbacks.
 * Use the `runAfterSuccess()` returned by `runRouteMutationGuards()` from
 * `@open-mercato/shared/lib/crud/route-mutation-guard`, or the
 * `afterSuccessCallbacks` returned by `runMutationGuards()` from
 * `@open-mercato/shared/lib/crud/mutation-guard-registry`. This function will be
 * removed in a future release.
 */
export async function runCrudMutationGuardAfterSuccess(
  container: AwilixContainer,
  input: CrudMutationGuardAfterSuccessInput,
): Promise<void> {
  const service = resolveCrudMutationGuardService(container)
  if (!service) return
  try {
    await service.afterMutationSuccess(input)
  } catch (error) {
    logger.error('Mutation guard after-success hook failed', {
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      operation: input.operation,
      requestMethod: input.requestMethod,
      err: error,
    })
  }
}
