import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

export async function resolveAssignableStaffContext(
  request: Request,
  container: CommandRuntimeContext['container'],
  principal?: AuthContext,
) {
  const auth = principal ?? await getAuthFromRequest(request)
  if (!auth?.tenantId || !auth.sub) throw new CrudHttpError(401, { error: 'Unauthorized' })
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (scope.selectionRejected) throw new CrudHttpError(403, { error: 'Forbidden' })
  return {
    container,
    auth: { ...auth, tenantId: auth.tenantId },
    scope,
    em: container.resolve<EntityManager>('em').fork(),
  }
}
