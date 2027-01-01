import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

export async function resolveAssignableStaffContext(
  request: Request,
  container: CommandRuntimeContext['container'],
  principal?: AuthContext,
  routeTranslate?: TranslateWithFallbackFn,
) {
  const auth = principal ?? await getAuthFromRequest(request)
  if (!auth?.tenantId || !auth.sub) {
    const translate = routeTranslate ?? (await resolveTranslations()).translate
    throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (scope.selectionRejected) {
    const translate = routeTranslate ?? (await resolveTranslations()).translate
    throw new CrudHttpError(403, { error: translate('staff.errors.forbidden', 'Forbidden') })
  }
  return {
    container,
    auth: { ...auth, tenantId: auth.tenantId },
    scope,
    em: container.resolve<EntityManager>('em').fork(),
  }
}
