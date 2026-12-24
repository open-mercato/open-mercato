import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { EntityManager } from '@mikro-orm/postgresql'

const logger = createLogger('agent_orchestrator').child({ component: 'process-workflow-start' })

export type ProcessWorkflowStartFailure = {
  status: number
  body: { error: string }
}

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

/**
 * A process definition chooses the workflow every event, schedule, or manual
 * start will run. Binding one is therefore a start-authority decision: the
 * author must be allowed to start that workflow, and the workflow must exist
 * in the caller's tenant and organization.
 */
export async function authorizeProcessWorkflowStart(
  ctx: CrudCtx,
  workflowId: string,
): Promise<ProcessWorkflowStartFailure | null> {
  const userId = ctx.auth?.sub ?? null
  const tenantId = ctx.auth?.tenantId ?? null
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!userId || !tenantId || !organizationId) {
    return { status: 403, body: { error: 'Starting a process workflow requires an authenticated author.' } }
  }

  let rbacService: RbacServiceLike
  let findWorkflowDefinition: typeof import('@open-mercato/core/modules/workflows/lib/find-definition').findWorkflowDefinition
  try {
    rbacService = ctx.container.resolve('rbacService') as RbacServiceLike
    ;({ findWorkflowDefinition } = (await import(
      '@open-mercato/core/modules/workflows/lib/find-definition'
    )) as typeof import('@open-mercato/core/modules/workflows/lib/find-definition'))
  } catch (error) {
    logger.warn('workflow start authorisation unavailable; refusing the bind', {
      error: error instanceof Error ? error.message : String(error),
    })
    return {
      status: 503,
      body: { error: 'Process workflows cannot be authorised right now — the workflows module is unavailable.' },
    }
  }

  const allowed = await rbacService.userHasAllFeatures(
    userId,
    ['workflows.instances.create'],
    { tenantId, organizationId },
  )
  if (!allowed) {
    return {
      status: 403,
      body: { error: 'Binding a process workflow requires permission to start workflows.' },
    }
  }

  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const definition = await findWorkflowDefinition(em, {
    workflowId,
    tenantId,
    organizationId,
  })
  if (!definition) {
    return { status: 400, body: { error: 'The chosen workflow was not found in this organization.' } }
  }

  return null
}
