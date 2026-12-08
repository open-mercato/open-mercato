import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { checkRateLimit, getClientIp, RATE_LIMIT_FALLBACK_KEY, rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { validateSameOriginMutationRequest } from './originGuard'
import { hashAuthToken } from '../../../../auth/lib/tokenHash'
import { quoteAcceptSchema } from '../../../data/validators'
import { resolveEffectiveTenantId } from '../../../lib/publicQuoteTenantScope'
import { acceptSentQuote, finishQuoteAcceptance } from '../../../lib/quoteAcceptance'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

const logger = createLogger('sales')

export const metadata = {
  POST: { requireAuth: false },
}

const quoteAcceptRateLimitConfig = readEndpointRateLimitConfig('SALES_QUOTES_ACCEPT', {
  points: 10,
  duration: 60,
  blockDuration: 300,
  keyPrefix: 'sales_quote_accept',
})

export async function POST(req: Request) {
  try {
    const { translate } = await resolveTranslations()
    const sameOriginViolation = validateSameOriginMutationRequest(req)
    if (sameOriginViolation) {
      return NextResponse.json(
        { error: translate('sales.quotes.accept.forbidden', 'Cross-site quote acceptance is not allowed.') },
        { status: 403 },
      )
    }

    const rateLimiterService = getCachedRateLimiterService()
    const clientIp = rateLimiterService ? getClientIp(req, rateLimiterService.trustProxyDepth) : null
    if (rateLimiterService) {
      const rateLimitResponse = await checkRateLimit(
        rateLimiterService,
        quoteAcceptRateLimitConfig,
        clientIp ?? RATE_LIMIT_FALLBACK_KEY,
        translate('api.errors.rateLimit', 'Too many requests. Please try again later.'),
      )
      if (rateLimitResponse) return rateLimitResponse
    }

    const { token } = quoteAcceptSchema.parse(await req.json().catch(() => ({})))
    const auth = await getAuthFromRequest(req)
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager).fork()

    const hashedToken = hashAuthToken(token)
    const effectiveTenantId = resolveEffectiveTenantId(auth)
    // A session whose tenant cannot be resolved must not fall through to an unscoped lookup.
    // Anonymous callers (no auth) and tenant-less API keys stay unscoped by design.
    if (auth && effectiveTenantId === null && auth.isApiKey !== true) {
      throw new CrudHttpError(404, { error: translate('sales.quotes.accept.notFound', 'Quote not found.') })
    }

    const commandBus = container.resolve('commandBus') as CommandBus
    const accepted = await em.transactional((trx) =>
      acceptSentQuote(
        trx,
        { kind: 'token', tokenHash: hashedToken },
        { tenantId: effectiveTenantId },
        { commandBus, container, request: req },
      ),
    )
    const { orderId, orderNumber } = await finishQuoteAcceptance(container, accepted)

    return NextResponse.json({ orderId, orderNumber })
  } catch (err) {
    if (isEncryptionUnavailableError(err)) {
      getTelemetryRuntime()?.reportError(err, { module: 'sales', code: 'sales.quotes_accept_encryption_unavailable' })
    }
    if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    const { translate } = await resolveTranslations()
    logger.error('sales.quotes.accept failed', { err })
    return NextResponse.json({ error: translate('sales.quotes.accept.failed', 'Failed to accept quote.') }, { status: 400 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Accept a quote (public)',
  methods: {
    POST: {
      summary: 'Accept quote and convert to order',
      requestBody: {
        contentType: 'application/json',
        schema: quoteAcceptSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Quote accepted and order created',
          schema: z.object({ orderId: z.string().uuid(), orderNumber: z.string() }),
        },
        { status: 400, description: 'Invalid or expired quote', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Cross-site request rejected', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Quote not found', schema: z.object({ error: z.string() }) },
        { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
      ],
    },
  },
}
