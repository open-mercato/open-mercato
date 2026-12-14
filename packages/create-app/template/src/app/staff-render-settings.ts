import { cache } from 'react'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { resolveDateLocaleSettingsForRequest, resolveDateLocaleSettingsForScope } from '@open-mercato/shared/lib/date-locale/registry'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  bindRequestScopeContainer,
  getRequestScopeContainer,
  getRequestScopeSlot,
  runInOwnedRequestScope,
} from '@open-mercato/shared/lib/di/request-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('mercato').child({ component: 'staff-render-settings' })
const OWNED_SCOPE_CHECK = Symbol('staff-render-settings.owned-scope-check')

async function resolveSettingsInCurrentScope() {
  const auth = await getStaffAuthForServerRender().catch((err: unknown) => {
    logger.debug('No staff session available for this render', { err })
    return null
  })
  const dateLocaleSettings = await resolveDateLocaleSettingsForRequest(async () => {
    if (!auth?.tenantId) return null
    const ownedContainer = getRequestScopeContainer() as AppContainer | null
    const container = ownedContainer ?? await createRequestContainer()
    if (!ownedContainer) bindRequestScopeContainer(container)
    return resolveDateLocaleSettingsForScope(container, {
      tenantId: auth.tenantId,
      userId: !auth.isApiKey && typeof auth.sub === 'string' ? auth.sub : null,
    })
  })
  return { auth, dateLocaleSettings }
}

export const resolveStaffRenderSettings = cache(() => {
  if (getRequestScopeSlot(OWNED_SCOPE_CHECK, () => true) !== null) {
    return resolveSettingsInCurrentScope()
  }
  return runInOwnedRequestScope(resolveSettingsInCurrentScope)
})
