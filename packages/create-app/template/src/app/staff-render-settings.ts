import { cache } from 'react'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { resolveDateLocaleSettingsForRequest, resolveDateLocaleSettingsForScope } from '@open-mercato/shared/lib/date-locale/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('mercato').child({ component: 'staff-render-settings' })

export const resolveStaffRenderSettings = cache(() => runInOwnedRequestScope(async () => {
  const auth = await getStaffAuthForServerRender().catch((err: unknown) => {
    logger.debug('No staff session available for this render', { err })
    return null
  })
  const dateLocaleSettings = await resolveDateLocaleSettingsForRequest(async () => {
    if (!auth?.tenantId) return null
    const container = await createRequestContainer()
    return resolveDateLocaleSettingsForScope(container, {
      tenantId: auth.tenantId,
      userId: !auth.isApiKey && typeof auth.sub === 'string' ? auth.sub : null,
    })
  })
  return { auth, dateLocaleSettings }
}))
