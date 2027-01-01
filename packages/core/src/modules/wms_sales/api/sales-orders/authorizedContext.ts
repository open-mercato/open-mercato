import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  normalizeScopeId,
  resolveAuthorizedWmsSalesScope,
  type WmsSalesAuthorizedContext,
} from '../../lib/authorizedOrgScope'

export async function resolveAuthorizedWmsSalesContext(options: {
  request: Request
  requestedOrganizationId?: string | null
}): Promise<WmsSalesAuthorizedContext> {
  const { request, requestedOrganizationId } = options
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  if (!auth || !normalizeScopeId(auth.sub) || !normalizeScopeId(auth.tenantId)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
  }
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
  })
  return resolveAuthorizedWmsSalesScope({
    container,
    auth,
    organizationScope,
    request,
    requestedOrganizationId,
  })
}
