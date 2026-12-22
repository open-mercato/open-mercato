import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  bridgeLegacyGuard,
  runMutationGuards,
  type MutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { getAllMutationGuardInstances } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ReportsAccess } from './access'

const logger = createLogger('reports').child({ component: 'mutation' })

/**
 * Run a reports command from a custom action route through the mutation
 * guard contract (guards before, `afterSuccess` callbacks after) and map
 * `CrudHttpError` to its HTTP response.
 */
export async function runGuardedReportsCommand<TInput extends Record<string, unknown>, TResult>(input: {
  req: Request
  auth: AuthContext
  access: ReportsAccess
  container: AwilixContainer
  commandId: string
  resourceKind: string
  resourceId: string
  operation: 'create' | 'update' | 'delete'
  payload: TInput
}): Promise<{ ok: true; result: TResult } | { ok: false; response: Response }> {
  const legacy = bridgeLegacyGuard(input.container)
  const guards: MutationGuard[] = [...getAllMutationGuardInstances()]
  if (legacy) guards.push(legacy)
  const guardInput = {
    tenantId: input.access.tenantId,
    organizationId: input.access.organizationId,
    userId: input.access.userId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    operation: input.operation,
    requestMethod: input.req.method,
    requestHeaders: input.req.headers,
  }
  const guardResult = await runMutationGuards(
    guards,
    { ...guardInput, mutationPayload: { ...input.payload } },
    { userFeatures: [...input.access.userFeatures] },
  )
  if (!guardResult.ok) {
    return {
      ok: false,
      response: NextResponse.json(guardResult.errorBody ?? { error: 'Operation blocked' }, { status: guardResult.errorStatus ?? 422 }),
    }
  }
  const payload = guardResult.modifiedPayload ? { ...input.payload, ...guardResult.modifiedPayload } : input.payload
  const commandBus = input.container.resolve('commandBus') as CommandBus
  try {
    const { result } = await commandBus.execute<TInput, TResult>(input.commandId, {
      input: payload as TInput,
      ctx: {
        container: input.container,
        auth: input.auth,
        organizationScope: null,
        selectedOrganizationId: input.access.organizationId,
        organizationIds: [input.access.organizationId],
        request: input.req,
      },
    })
    for (const callback of guardResult.afterSuccessCallbacks) {
      if (!callback.guard.afterSuccess) continue
      try {
        await callback.guard.afterSuccess({ ...guardInput, metadata: callback.metadata ?? null })
      } catch (err) {
        logger.error('Mutation guard afterSuccess callback failed', { guardId: callback.guard.id, err })
      }
    }
    return { ok: true, result }
  } catch (err) {
    if (err instanceof CrudHttpError) {
      return { ok: false, response: NextResponse.json(err.body, { status: err.status }) }
    }
    throw err
  }
}
