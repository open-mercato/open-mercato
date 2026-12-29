import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveWriteOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'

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

export function isWorkflowUuid(id: string): boolean {
  return /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)
}
