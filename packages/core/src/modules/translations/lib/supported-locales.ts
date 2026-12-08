import { cache } from 'react'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'

const logger = createLogger('translations').child({ component: 'supported-locales' })

export const SUPPORTED_LOCALES_CONFIG_MODULE = 'translations'
export const SUPPORTED_LOCALES_CONFIG_NAME = 'supported_locales'

type TenantLocaleReads = Map<string, Promise<readonly string[] | null>>
const renderLocaleReads = cache((): TenantLocaleReads => new Map())

async function loadTenantLocaleSelection(tenantId: string): Promise<readonly string[] | null> {
  const container = await createRequestContainer()
  const configService = container.resolve('moduleConfigService') as ModuleConfigService
  const configured = await configService.getValue<string[]>(
    SUPPORTED_LOCALES_CONFIG_MODULE,
    SUPPORTED_LOCALES_CONFIG_NAME,
    { defaultValue: null, scope: { tenantId } },
  )

  if (!Array.isArray(configured)) return null
  const codes = configured.filter((code): code is string => typeof code === 'string' && code.length > 0)
  return codes.length > 0 ? codes : null
}

function readTenantLocaleSelection(reads: TenantLocaleReads, tenantId: string): Promise<readonly string[] | null> {
  const existing = reads.get(tenantId)
  if (existing) return existing

  const pending = loadTenantLocaleSelection(tenantId).catch((error: unknown) => {
    reads.delete(tenantId)
    throw error
  })
  reads.set(tenantId, pending)
  return pending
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
    const auth = await getStaffAuthForServerRender()
    if (!auth?.tenantId) return null

    const tenantId = auth.tenantId
    const reads = renderLocaleReads()
    const existing = reads.get(tenantId)
    if (existing) return await existing.catch(() => readTenantLocaleSelection(reads, tenantId))
    return await readTenantLocaleSelection(reads, tenantId)
  } catch (err) {
    // Anonymous requests, a container that cannot be built yet during boot, or a
    // database that is briefly unavailable must not break locale detection —
    // the caller falls back to the full supported set.
    logger.debug('Could not resolve tenant supported locales', { err })
    return null
  }
}
