import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isWorkflowExecutorAvailable } from './workflowsAvailability'

const logger = createLogger('agent_orchestrator').child({ component: 'process-workflow-start' })

export type ProcessWorkflowStartFailure = {
  status: number
  body: { error: string }
}

export type ProcessWorkflowStartScope = {
  tenantId: string
  organizationId: string
}

export type ProcessWorkflowStartOptions = {
  scope?: ProcessWorkflowStartScope
  /**
   * When `false`, checks `workflows.instances.create` in `scope` without
   * requiring the bound workflow definition to be active/published (used when
   * editing triggers, `inputDefaults`, or `inputSchema` on an already-bound process).
   * Defaults to `true`.
   */
  verifyDefinition?: boolean
}

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

function reportStartAuthError(error: unknown): void {
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.workflow_start_auth_unavailable',
    })
  } catch {
    // Telemetry failures must never prevent a fail-closed authorization refusal.
  }
}

async function translatedError(key: string, fallback: string): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(key, fallback)
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.workflow_start_translation_failed',
      })
    } catch {
      // Telemetry failures must never prevent a fail-closed authorization refusal.
    }
    return fallback
  }
}

/**
 * A process definition chooses the workflow every event, schedule, or manual
 * start will run. Binding, re-enabling, or changing execution triggers, defaults,
 * or input schema on one is therefore a start-authority decision: the author must
 * be allowed to start that workflow in the target scope, and (unless
 * `verifyDefinition` is `false`) the workflow must exist in that tenant and
 * organization and not be a reusable component.
 */
export async function authorizeProcessWorkflowStart(
  ctx: CrudCtx,
  workflowId: string,
  options?: ProcessWorkflowStartOptions,
): Promise<ProcessWorkflowStartFailure | null> {
  const userId = ctx.auth?.sub ?? null
  const tenantId = options?.scope?.tenantId ?? ctx.auth?.tenantId ?? null
  const organizationId =
    options?.scope?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!userId || !tenantId || !organizationId) {
    return {
      status: 403,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowStartAuthorRequired',
          'Starting a process workflow requires an authenticated author.',
        ),
      },
    }
  }

  let rbacService: RbacServiceLike
  try {
    rbacService = ctx.container.resolve('rbacService') as RbacServiceLike
  } catch (error) {
    logger.warn('workflow start authorisation unavailable; refusing the bind', {
      error: error instanceof Error ? error.message : String(error),
    })
    reportStartAuthError(error)
    return {
      status: 503,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowStartAuthUnavailable',
          'Process workflows cannot be authorized right now — the workflows module is unavailable.',
        ),
      },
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
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowStartPermissionRequired',
          'Binding a process workflow requires permission to start workflows.',
        ),
      },
    }
  }

  if (options?.verifyDefinition === false) {
    return null
  }

  if (!isWorkflowExecutorAvailable(ctx.container)) {
    logger.warn('workflows module unavailable; refusing process workflow bind')
    return {
      status: 503,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowStartAuthUnavailable',
          'Process workflows cannot be authorized right now — the workflows module is unavailable.',
        ),
      },
    }
  }

  let findWorkflowDefinition: typeof import('@open-mercato/core/modules/workflows/lib/find-definition').findWorkflowDefinition
  let isComponentKind: typeof import('@open-mercato/core/modules/workflows/lib/component-guard').isComponentKind
  try {
    ;[{ findWorkflowDefinition }, { isComponentKind }] = await Promise.all([
      import('@open-mercato/core/modules/workflows/lib/find-definition') as Promise<
        typeof import('@open-mercato/core/modules/workflows/lib/find-definition')
      >,
      import('@open-mercato/core/modules/workflows/lib/component-guard') as Promise<
        typeof import('@open-mercato/core/modules/workflows/lib/component-guard')
      >,
    ])
  } catch (error) {
    logger.warn('workflow start authorisation unavailable; refusing the bind', {
      error: error instanceof Error ? error.message : String(error),
    })
    reportStartAuthError(error)
    return {
      status: 503,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowStartAuthUnavailable',
          'Process workflows cannot be authorized right now — the workflows module is unavailable.',
        ),
      },
    }
  }

  const em = ctx.container.resolve('em') as EntityManager
  const definition = await findWorkflowDefinition(em, {
    workflowId,
    tenantId,
    organizationId,
  })
  if (!definition) {
    return {
      status: 400,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowStartNotFound',
          'The chosen workflow was not found in this organization.',
        ),
      },
    }
  }

  if (isComponentKind(definition.kind)) {
    return {
      status: 400,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowStartComponentNotAllowed',
          'Reusable component workflows cannot be bound to a process; invoke them from a SUB_WORKFLOW step.',
        ),
      },
    }
  }

  return null
}
