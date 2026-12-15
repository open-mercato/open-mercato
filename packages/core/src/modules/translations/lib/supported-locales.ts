import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer, type RequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { getSupportedLocalesRenderContext } from '@open-mercato/shared/lib/i18n/server-render-context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'

const logger = createLogger('translations').child({ component: 'supported-locales' })

export const SUPPORTED_LOCALES_CONFIG_MODULE = 'translations'
export const SUPPORTED_LOCALES_CONFIG_NAME = 'supported_locales'

async function loadTenantLocaleSelection(tenantId: string): Promise<readonly string[] | null> {
  const container: RequestScopeContainer = getRequestScopeContainer() ?? await createRequestContainer()
  const configService = container.resolve<ModuleConfigService>('moduleConfigService')
  const configured = await configService.getValue<string[]>(
    SUPPORTED_LOCALES_CONFIG_MODULE,
    SUPPORTED_LOCALES_CONFIG_NAME,
    { defaultValue: null, scope: { tenantId } },
  )

  if (!Array.isArray(configured)) return null
  const codes = configured.filter((code): code is string => typeof code === 'string' && code.length > 0)
  return codes.length > 0 ? codes : null
}

/**
 * The locale codes the signed-in user's tenant has opted into, as managed on
 * Settings → Module Configs → Translations, or `null` when there is no tenant
 * context or the tenant has never saved a selection.
 *
 * Component reads reuse a successful lookup for the verified tenant within the
 * same React server render. A failed lookup is evicted so subsequent reads can retry.
 */
export async function resolveTenantSupportedLocales(): Promise<readonly string[] | null> {
  try {
    const renderContext = getSupportedLocalesRenderContext()
    const tenantId = renderContext
      ? await renderContext.getTenantId()
      : (await getAuthFromCookies())?.tenantId
    if (!tenantId) return null

    const load = () => loadTenantLocaleSelection(tenantId)
    return await (renderContext ? renderContext.readTenantSelection(tenantId, load) : load())
  } catch (err) {
    // Anonymous requests, a container that cannot be built yet during boot, or a
    // database that is briefly unavailable must not break locale detection —
    // the caller falls back to the full supported set.
    logger.debug('Could not resolve tenant supported locales', { err })
    return null
  }
}
