import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslationsRouteContext, resolveTranslationsActorId } from '@open-mercato/core/modules/translations/api/context'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildCrudErrorResponse } from '../../lib/authorizedOrgScope'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { isValidIso639 } from '@open-mercato/shared/lib/i18n/iso639'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryResolve } from '../../lib/tryResolve'

const logger = createLogger('translations').child({ component: 'locales' })

const bodySchema = z.object({
  locales: z.array(
    z.string().min(2).max(10).refine(isValidIso639, { message: 'Invalid ISO 639-1 language code' }),
  ).min(1).max(50),
})

export const metadata = {
  path: '/translations/locales',
  PUT: { requireAuth: true, requireFeatures: ['translations.manage_locales'] },
}

async function PUT(req: Request) {
  try {
    const context = await resolveTranslationsRouteContext(req, { allowAllOrganizations: true })
    const body = bodySchema.parse(await req.json())
    const normalizeLocales = (locales: string[]) => [...new Set(locales.map((locale) => locale.toLowerCase().trim()))]
    let uniqueLocales = normalizeLocales(body.locales)

    const configService = tryResolve<ModuleConfigService>(context.container, 'moduleConfigService')
    if (!configService) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { error: translate('translations.locales.errors.storageUnavailable', 'Settings storage unavailable') },
        { status: 503 },
      )
    }

    await requireTenantWideWriteAccess({
      container: context.container,
      userId: context.auth.sub,
      tenantId: context.tenantId,
      features: ['translations.manage_locales'],
    })

    const guardUserId = resolveTranslationsActorId(context.auth)
    const guardResult = await runRouteMutationGuards({
      container: context.container,
      req,
      auth: {
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        userId: guardUserId,
      },
      input: {
        resourceKind: 'translations.locales',
        resourceId: 'supported_locales',
        operation: 'custom',
        mutationPayload: { locales: uniqueLocales },
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }

    if (guardResult.modifiedPayload) {
      uniqueLocales = normalizeLocales(bodySchema.parse(guardResult.modifiedPayload).locales)
    }

    await configService.setValue('translations', 'supported_locales', uniqueLocales, { tenantId: context.tenantId })

    await guardResult.runAfterSuccess()

    return NextResponse.json({ locales: uniqueLocales })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid request', details: err.issues }, { status: 400 })
    }
    logger.error('Failed to update locales', { err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const responseSchema = z.object({
  locales: z.array(z.string()),
})

const putDoc: OpenApiMethodDoc = {
  summary: 'Update supported translation locales',
  tags: ['Translations'],
  requestBody: {
    schema: bodySchema,
  },
  responses: [
    { status: 200, description: 'Updated locales list', schema: responseSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid request body' },
    { status: 401, description: 'Authentication required' },
    { status: 403, description: 'Forbidden' },
    { status: 422, description: 'Selected organization is no longer available' },
    { status: 503, description: 'Settings storage unavailable (configs module disabled)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Translations',
  summary: 'Update supported translation locales',
  methods: {
    PUT: putDoc,
  },
}

export default PUT
