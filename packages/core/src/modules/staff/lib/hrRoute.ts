import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveWriteOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { parseSelectedOrganizationCookie } from '@open-mercato/shared/lib/scope/cookies'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

export type StaffRouteContext = { auth?: AuthContext }

const selfFeatures = [
  'staff.leave_requests.send',
  'staff.my_availability.view',
  'staff.my_availability.manage',
  'staff.my_availability.unavailability',
  'staff.my_leave_requests.view',
  'staff.my_leave_requests.send',
]

export async function resolveStaffRouteContext(
  req: Request,
  container: CommandRuntimeContext['container'],
  context: StaffRouteContext | undefined,
  kind: 'self' | 'tags' | 'decision',
) {
  const auth = context?.auth ?? await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth) throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const resolvedId = resolveWriteOrganizationIdOrDeny(scope, auth, {
    requestedOrganizationId: parseSelectedOrganizationCookie(req.headers.get('cookie')),
    translate,
  })
  const selectedOrganizationId = kind === 'decision' && scope && !scope.selectedId ? null : resolvedId
  if (kind === 'self') {
    const rbac = container.resolve<RbacService>('rbacService')
    const allowed = auth.sub && !auth.isApiKey && (await Promise.all(selfFeatures.map((feature) =>
      rbac.userHasAllFeatures(auth.sub, [feature], { tenantId: scope?.tenantId ?? auth.tenantId, organizationId: selectedOrganizationId }),
    ))).some(Boolean)
    if (!allowed) throw new CrudHttpError(403, { error: translate('staff.leaveRequests.errors.forbidden', 'Forbidden') })
  }
  const ctx: CommandRuntimeContext = {
    container,
    auth,
    organizationScope: scope,
    selectedOrganizationId,
    organizationIds: scope ? scope.filterIds : selectedOrganizationId ? [selectedOrganizationId] : null,
    request: req,
  }
  return { ctx, translate }
}
