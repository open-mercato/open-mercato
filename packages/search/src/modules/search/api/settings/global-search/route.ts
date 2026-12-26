import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
<<<<<<< HEAD
=======
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
>>>>>>> 6129772e7a (fix(auth): require all-organization access for tenant-wide settings writes (#13902) (#14303))
import {
  resolveGlobalSearchStrategiesResult,
  saveGlobalSearchStrategies,
  DEFAULT_GLOBAL_SEARCH_STRATEGIES,
} from '../../../lib/global-search-config'
import type { GlobalSearchSource } from '../../../lib/global-search-config'
import type { SearchStrategyId } from '@open-mercato/shared/modules/search'
import { searchError } from '../../../../../lib/debug'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { globalSearchSettingsOpenApi } from '../../openapi'

const updateSchema = z.object({
  enabledStrategies: z.array(z.enum(['fulltext', 'vector', 'tokens'])).min(1),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['search.view'] },
  POST: { requireAuth: true, requireFeatures: ['search.manage'] },
}

type SettingsResponse = {
  enabledStrategies: SearchStrategyId[]
  source?: GlobalSearchSource
}

const toJson = (payload: SettingsResponse, init?: ResponseInit) => NextResponse.json(payload, init)

const unauthorized = async () => {
  const { t } = await resolveTranslations()
  return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) return await unauthorized()

  const container = await createRequestContainer()
  try {
    const { strategies: enabledStrategies, source } = await resolveGlobalSearchStrategiesResult(container, {
      defaultValue: DEFAULT_GLOBAL_SEARCH_STRATEGIES,
      scope: { tenantId: auth.tenantId },
    })

    return toJson({ enabledStrategies, source })
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export async function POST(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) return await unauthorized()

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json(
      { error: t('api.errors.invalidPayload', 'Invalid request body') },
      { status: 400 }
    )
  }

  const parsed = updateSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: t('search.api.errors.invalidStrategies', 'Invalid strategies configuration') },
      { status: 400 }
    )
  }

  const container = await createRequestContainer()
  try {
<<<<<<< HEAD
    await saveGlobalSearchStrategies(container, parsed.data.enabledStrategies, {
      scope: { tenantId: auth.tenantId },
=======
    await requireTenantWideWriteAccess({
      container,
      userId: auth.sub,
      tenantId: auth.tenantId,
      features: ['search.manage'],
    })
    const scope = { tenantId: auth.tenantId }
    const current = await resolveGlobalSearchStrategiesResult(container, {
      defaultValue: DEFAULT_GLOBAL_SEARCH_STRATEGIES,
      scope,
    })
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: 'search.global_search_settings',
      resourceId: `${auth.tenantId ?? 'instance'}:${GLOBAL_SEARCH_STRATEGIES_KEY}`,
      current: current.updatedAt,
      request: req,
>>>>>>> 6129772e7a (fix(auth): require all-organization access for tenant-wide settings writes (#13902) (#14303))
    })

    return NextResponse.json({ ok: true, enabledStrategies: parsed.data.enabledStrategies })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    searchError('search.global_search_settings.update', 'Failed to save global search settings')
    return await toRouteErrorResponse(error, {
      request: req,
      module: 'search',
      code: 'search.global_search_settings_save_failed',
      translate: t,
    })
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export const openApi = globalSearchSettingsOpenApi
