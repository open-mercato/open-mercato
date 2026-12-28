import { NextRequest, NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireFetchScope } from '../../lib/fetchScope'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { RateFetchingService } from '../../services/rateFetchingService'
import { CurrencyFetchConfig } from '../../data/entities'

const logger = createLogger('currencies').child({ component: 'api/fetch-rates' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['currencies.fetch.manage'] },
}

// The request contract stays permissive for a bridge release: date-only strings,
// an empty `providers` list (default-provider selection) and unknown properties
// were all accepted before the explicit-only provider was introduced. Unknown
// keys are stripped rather than rejected; a later release can tighten this.
const fetchRatesRequestSchema = z.object({
  date: z.string().trim().min(1)
    .refine((value) => Number.isFinite(new Date(value).getTime()), 'Date must be a valid date')
    .optional(),
  providers: z.array(z.string()).optional(),
})
const fetchRatesGuardedRequestSchema = fetchRatesRequestSchema.strip()

type FetchRatesRequest = z.infer<typeof fetchRatesRequestSchema>

function normalizeFetchDateSentinel(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const body = value as Record<string, unknown>
  return Object.hasOwn(body, 'date') && !body.date ? { ...body, date: undefined } : body
}

export async function POST(req: NextRequest) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { translate } = await resolveTranslations()
  const invalidRequest = () => NextResponse.json(
    { error: translate('currencies.fetch.error_invalid_request', 'Invalid fetch-rates request') },
    { status: 400 }
  )

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return invalidRequest()
  }
  const parsed = fetchRatesRequestSchema.safeParse(normalizeFetchDateSentinel(body))
  if (!parsed.success) {
    return invalidRequest()
  }

  const container = await createRequestContainer()
  try {
    const scope = await requireFetchScope(container, req, auth)
    const { tenantId, organizationId } = scope
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: scope,
      input: {
        resourceKind: 'currencies.fetch_rates',
        resourceId: null,
        operation: 'custom',
        mutationPayload: parsed.data,
      },
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    const guardedInput = guardResult.modifiedPayload
      ? fetchRatesGuardedRequestSchema.safeParse(normalizeFetchDateSentinel({ ...parsed.data, ...guardResult.modifiedPayload }))
      : { success: true as const, data: parsed.data }
    if (!guardedInput.success) {
      return invalidRequest()
    }
    const input: FetchRatesRequest = guardedInput.data
    const fetchDate = input.date ? new Date(input.date) : new Date()
    if (!Number.isFinite(fetchDate.getTime())) {
      return invalidRequest()
    }

    const em = container.resolve<EntityManager>('em')
    const fetchService = container.resolve<RateFetchingService>('rateFetchingService')

    const result = await fetchService.fetchRatesForDate(
      fetchDate,
      { tenantId, organizationId },
      {
        ...(input.providers && input.providers.length > 0 ? { providers: input.providers } : {}),
        translate,
      },
    )

    const providerSources = input.providers?.length
      ? input.providers
      : Object.keys(result.byProvider)

    const allConfigs = providerSources.length > 0 ? await findWithDecryption(em, CurrencyFetchConfig, {
      tenantId,
      organizationId,
      provider: { $in: providerSources },
    }, undefined, { tenantId, organizationId }) : []
    const configMap = new Map(allConfigs.map((c) => [c.provider, c]))

    for (const providerSource of providerSources) {
      const config = configMap.get(providerSource)

      if (config) {
        const providerData = result.byProvider[providerSource]
        const providerErrors = providerData
          ? providerData.errors ?? []
          : [translate('currencies.fetch.sync_error', 'Failed to fetch rates')]

        config.lastSyncAt = new Date()
        config.lastSyncCount = providerData?.count || 0
        if (providerErrors.length) {
          config.lastSyncStatus = 'error'
          config.lastSyncMessage = providerErrors.join('; ')
        } else if (providerData?.reason === 'deleted') {
          config.lastSyncStatus = 'partial'
          config.lastSyncMessage = translate('currencies.fetch.sync_deleted')
        } else if (providerData?.reason === 'no_pairs') {
          config.lastSyncStatus = 'partial'
          config.lastSyncMessage = translate('currencies.fetch.sync_no_pairs')
        } else {
          config.lastSyncStatus = 'success'
          config.lastSyncMessage = config.lastSyncCount
            ? translate('currencies.fetch.sync_success', undefined, { count: config.lastSyncCount })
            : translate('currencies.fetch.sync_no_rates')
        }

        em.persist(config)
      }
    }

    await em.flush()
    await guardResult.runAfterSuccess()
    return NextResponse.json(result)
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status, headers: err.headers })
    logger.error('Fetch rates request failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'currencies', code: 'currencies.fetch_rates_failed' })
    const failureMessage = translate(
      'currencies.fetch.error_fetch_rates',
      'Failed to fetch currency rates'
    )
    return NextResponse.json(
      {
        error: failureMessage,
        totalFetched: 0,
        byProvider: {},
        errors: [failureMessage],
      },
      { status: 500 }
    )
  } finally {
    await (container as unknown as { dispose?: () => Promise<void> }).dispose?.()
  }
}

const fetchRatesResponseSchema = z.object({
  totalFetched: z.number(),
  byProvider: z.record(
    z.string(),
    z.object({
      count: z.number(),
      errors: z.array(z.string()).optional(),
      reason: z.enum(['no_pairs', 'deleted']).optional(),
    })
  ),
  errors: z.array(z.string()),
})

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  summary: 'Fetch currency rates',
  description: 'Trigger on-demand fetching of currency exchange rates from configured providers.',
  methods: {
    POST: {
      operationId: 'fetchCurrencyRates',
      summary: 'Fetch currency rates',
      description: 'Fetches currency exchange rates from configured providers for a specific date.',
      requestBody: {
        schema: fetchRatesRequestSchema,
        contentType: 'application/json',
      },
      responses: [
        {
          status: 200,
          description: 'Currency rates fetched successfully',
          schema: fetchRatesResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Bad request', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 422, description: 'Blocked by a mutation guard', schema: errorSchema },
        { status: 500, description: 'Internal server error', schema: fetchRatesResponseSchema },
      ],
    },
  },
}
