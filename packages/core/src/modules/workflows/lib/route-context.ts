import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveWriteOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

export type WorkflowRouteAuth = {
  auth?: Awaited<ReturnType<typeof getAuthFromRequest>>
}

export function workflowRouteAuth(request: Request, context?: WorkflowRouteAuth) {
  return context && 'auth' in context ? context.auth ?? null : getAuthFromRequest(request)
}

export async function resolveWorkflowOrganizationId(
  scope: Parameters<typeof resolveWriteOrganizationIdOrDeny>[0] & { tenantId?: string | null },
  auth: NonNullable<WorkflowRouteAuth['auth']>,
) {
  if (scope?.tenantId && scope.tenantId !== auth.tenantId) throw forbidden()
  const translate = scope?.selectionRejected
    ? (await resolveTranslations()).translate
    : (key: string, fallback?: string) => fallback ?? key
  return resolveWriteOrganizationIdOrDeny(scope, auth, { translate })
}

/** Refuses a command whose target an interceptor changed after the route checked it. */
export function bindDefinitionTarget(id: string): NonNullable<CommandRuntimeContext['beforeTransactionalWrite']> {
  return async (_em, input) => {
    if (input && typeof input === 'object' && 'id' in input && input.id === id) return
    throw new CrudHttpError(409, { error: 'Validation failed', code: 'workflow_definition_target_mismatch' })
  }
}

export function isWorkflowUuid(id: string): boolean {
  return /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)
}
