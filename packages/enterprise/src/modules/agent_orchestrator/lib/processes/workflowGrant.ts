import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ExistingWorkflowDefinitionSnapshot } from './materializeAgentWorkflow'

const logger = createLogger('agent_orchestrator').child({ component: 'process-workflow-grant' })

/**
 * Authorises the execution grant a process definition puts on its workflow.
 *
 * A process's `grantedFeatures` becomes the bound workflow's, and core mints a
 * least-privilege principal from it — so setting one is a PRIVILEGE decision, not
 * an ordinary edit. Core's own definitions API gates it twice: on
 * `workflows.definitions.grant_features`, and on the requested set being a subset
 * of the saving user's own features. Routing a grant through this module without
 * the same gates would let anyone holding `processes.manage` mint a principal
 * carrying features they do not themselves have — or swap the agent in a
 * single-agent process while retaining a grant they do not hold.
 *
 * The decision is delegated to core's `authorizeWorkflowGrantChange` /
 * `authorizeWorkflowDefinitionEdit` rather than reimplemented, so the two
 * surfaces cannot drift on what counts as a grant, what counts as an execution
 * change, how wildcards resolve, or which error body a refusal produces.
 *
 * FAIL-CLOSED on an unreachable peer or an unresolvable RBAC service: a
 * permission check that cannot run is not a passed one. The one exception is a
 * pure NO-OP grant save with no execution change — a definition re-saving the
 * grant it already has without changing what executes asks for no new privilege,
 * so it needs no gate and cannot be blocked by an absent peer.
 */
export type ProcessWorkflowGrantFailure = {
  status: number
  body: { error: string; code?: string; details?: { missingFeatures: string[] } }
}

export type ProcessWorkflowGrantScope = {
  tenantId: string
  organizationId: string
}

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
  getGrantedFeatures?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<string[]>
}

type WorkflowExecutionDefinitionLike = {
  steps: readonly { stepId: string; _editorPosition?: unknown; metadata?: unknown }[]
}

function reportGrantAuthError(error: unknown, code: string): void {
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code,
    })
  } catch {
    // Telemetry failures must never prevent a fail-closed authorization refusal.
  }
}

async function translatedError(key: string, fallback: string): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(key, fallback)
  } catch {
    return fallback
  }
}

function normalizeGrant(features: string[] | null | undefined): string[] {
  if (!Array.isArray(features)) return []
  return [...new Set(features.map((value) => value.trim()).filter(Boolean))].sort((left, right) =>
    left.localeCompare(right),
  )
}

function sameGrant(first: string[], second: string[]): boolean {
  const left = normalizeGrant(first)
  const right = normalizeGrant(second)
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function asWorkflowExecutionDefinition(value: unknown): WorkflowExecutionDefinitionLike | undefined {
  if (!value || typeof value !== 'object') return undefined
  const steps = (value as { steps?: unknown }).steps
  if (!Array.isArray(steps)) return undefined
  return value as WorkflowExecutionDefinitionLike
}

export async function authorizeProcessWorkflowGrant(
  ctx: CrudCtx,
  params: { requested: string[]; current: string[]; scope?: ProcessWorkflowGrantScope },
): Promise<ProcessWorkflowGrantFailure | null> {
  // Asking for exactly what is already granted is not a privilege change, so an
  // ordinary metadata save of a granted definition never demands the gate.
  if (sameGrant(params.requested, params.current)) return null

  const userId = ctx.auth?.sub ?? null
  const tenantId = params.scope?.tenantId ?? ctx.auth?.tenantId ?? null
  const organizationId = params.scope?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!userId || !tenantId || !organizationId) {
    return {
      status: 403,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowGrantAuthorRequired',
          'An execution grant requires an authenticated author.',
        ),
      },
    }
  }

  let rbacService: RbacServiceLike
  let authorize: typeof import('@open-mercato/core/modules/workflows/lib/definition-grant').authorizeWorkflowGrantChange
  try {
    rbacService = ctx.container.resolve('rbacService') as RbacServiceLike
    ;({ authorizeWorkflowGrantChange: authorize } = (await import(
      '@open-mercato/core/modules/workflows/lib/definition-grant'
    )) as typeof import('@open-mercato/core/modules/workflows/lib/definition-grant'))
  } catch (error) {
    logger.warn('workflow grant authorisation unavailable; refusing the grant', {
      error: error instanceof Error ? error.message : String(error),
    })
    reportGrantAuthError(error, 'agent_orchestrator.workflow_grant_auth_unavailable')
    return {
      status: 503,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowGrantAuthUnavailable',
          'Execution grants cannot be authorized right now — the workflows module is unavailable.',
        ),
      },
    }
  }

  const failure = await authorize(rbacService, {
    userId,
    scope: { tenantId, organizationId },
    requested: params.requested,
    current: params.current,
  })
  return failure ? { status: failure.status, body: failure.body } : null
}

/**
 * Authorises editing a single-agent process's materialized workflow definition.
 *
 * Compares the persisted workflow definition against the incoming materialized
 * definition via core's `changesWorkflowExecution` / `changesWorkflowExecutionMetadata`
 * and delegates to `authorizeWorkflowDefinitionEdit` (matching
 * `packages/core/src/modules/workflows/commands/definitions.ts`), so:
 *  - swapping the agent or changing execution while retaining an existing grant
 *    re-authorises that grant against the editor's features (`WORKFLOW_GRANT_FEATURE_REQUIRED`
 *    or `WORKFLOW_GRANT_EXCEEDS_GRANTOR_FEATURES`),
 *  - non-authors cannot change execution or clear a grant without an authorised
 *    grant (`WORKFLOW_EXECUTION_AUTHOR_REQUIRED`), and
 *  - pure metadata edits (e.g. renaming the process) remain allowed.
 *
 * When `scope` is provided (the target entity's tenant/organization), RBAC is
 * evaluated in that target scope rather than the caller's selected/home org.
 */
export async function authorizeProcessWorkflowEdit(
  ctx: CrudCtx,
  params: {
    requested: string[]
    existingWorkflow: ExistingWorkflowDefinitionSnapshot | null
    nextWorkflow: {
      definition: Record<string, unknown>
      metadata?: Record<string, unknown> | null
      enabled: boolean
    }
    /** Process-level execution changes (workflowMode switch, triggers, inputDefaults, inputSchema, ProcessDefinition re-enable). */
    additionalExecutionChanged?: boolean
    scope?: ProcessWorkflowGrantScope
  },
): Promise<ProcessWorkflowGrantFailure | null> {
  if (!params.existingWorkflow) {
    return authorizeProcessWorkflowGrant(ctx, {
      requested: params.requested,
      current: [],
      scope: params.scope,
    })
  }

  const userId = ctx.auth?.sub ?? null
  const tenantId = params.scope?.tenantId ?? ctx.auth?.tenantId ?? null
  const organizationId = params.scope?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!userId || !tenantId || !organizationId) {
    return {
      status: 403,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowGrantAuthorRequired',
          'An execution grant requires an authenticated author.',
        ),
      },
    }
  }

  let authorizeEdit: typeof import('@open-mercato/core/modules/workflows/lib/definition-grant').authorizeWorkflowDefinitionEdit
  let changesExecution: typeof import('@open-mercato/core/modules/workflows/lib/definition-edit-safety').changesWorkflowExecution
  let changesExecutionMetadata: typeof import('@open-mercato/core/modules/workflows/lib/definition-edit-safety').changesWorkflowExecutionMetadata
  try {
    ;[
      { authorizeWorkflowDefinitionEdit: authorizeEdit },
      {
        changesWorkflowExecution: changesExecution,
        changesWorkflowExecutionMetadata: changesExecutionMetadata,
      },
    ] = await Promise.all([
      import('@open-mercato/core/modules/workflows/lib/definition-grant') as Promise<
        typeof import('@open-mercato/core/modules/workflows/lib/definition-grant')
      >,
      import('@open-mercato/core/modules/workflows/lib/definition-edit-safety') as Promise<
        typeof import('@open-mercato/core/modules/workflows/lib/definition-edit-safety')
      >,
    ])
  } catch (error) {
    logger.warn('workflow edit authorisation unavailable; refusing the edit', {
      error: error instanceof Error ? error.message : String(error),
    })
    reportGrantAuthError(error, 'agent_orchestrator.workflow_edit_auth_unavailable')
    return {
      status: 503,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowGrantAuthUnavailable',
          'Execution grants cannot be authorized right now — the workflows module is unavailable.',
        ),
      },
    }
  }

  const nextExecutionDef = asWorkflowExecutionDefinition(params.nextWorkflow.definition)
  const executionChanged =
    Boolean(params.additionalExecutionChanged)
    || !nextExecutionDef
    || changesExecution(
      asWorkflowExecutionDefinition(params.existingWorkflow.definition),
      nextExecutionDef,
    )
    || changesExecutionMetadata(
      params.existingWorkflow.metadata,
      params.nextWorkflow.metadata,
    )
    || (params.existingWorkflow.enabled === false && params.nextWorkflow.enabled === true)
    || Boolean(params.existingWorkflow.deletedAt)

  const previousGrant = normalizeGrant(params.existingWorkflow.grantedFeatures)
  const requestedGrant = normalizeGrant(params.requested)
  // Pure metadata edit with unchanged grant — no execution change and no
  // privilege change, so no RBAC lookup is needed.
  if (!executionChanged && sameGrant(requestedGrant, previousGrant)) {
    return null
  }

  let rbacService: RbacServiceLike
  try {
    rbacService = ctx.container.resolve('rbacService') as RbacServiceLike
  } catch (error) {
    logger.warn('rbacService unavailable; refusing workflow edit authorisation', {
      error: error instanceof Error ? error.message : String(error),
    })
    reportGrantAuthError(error, 'agent_orchestrator.workflow_edit_rbac_unavailable')
    return {
      status: 503,
      body: {
        error: await translatedError(
          'agent_orchestrator.errors.workflowGrantAuthUnavailable',
          'Execution grants cannot be authorized right now — the workflows module is unavailable.',
        ),
      },
    }
  }

  const failure = await authorizeEdit(rbacService, {
    userId,
    scope: { tenantId, organizationId },
    current: {
      createdBy: params.existingWorkflow.createdBy ?? null,
      grantedFeatures: previousGrant.length ? previousGrant : null,
    },
    requested: requestedGrant,
    executionChanged,
  })
  return failure ? { status: failure.status, body: failure.body } : null
}
