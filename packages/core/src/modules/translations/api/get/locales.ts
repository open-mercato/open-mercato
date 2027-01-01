import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslationsRouteContext } from '@open-mercato/core/modules/translations/api/context'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildCrudErrorResponse } from '../../lib/authorizedOrgScope'
import { locales as shippedLocales } from '@open-mercato/shared/lib/i18n/config'
import { getSupportedLocales } from '@open-mercato/shared/lib/i18n/locale-set'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { tryResolve } from '../../lib/tryResolve'

const logger = createLogger('translations').child({ component: 'locales' })

export const metadata = {
  path: '/translations/locales',
  GET: { requireAuth: true, requireFeatures: ['translations.view'] },
}

async function GET(req: Request) {
  try {
    const context = await resolveTranslationsRouteContext(req, { allowAllOrganizations: true })

    const configService = tryResolve<ModuleConfigService>(context.container, 'moduleConfigService')
    const servable = [...getSupportedLocales()]
    const defaultSelection = servable.filter((locale) => shippedLocales.includes(locale))
    const locales = configService
      ? await configService.getValue<string[]>('translations', 'supported_locales', {
          defaultValue: defaultSelection,
          scope: { tenantId: context.tenantId },
        })
      : defaultSelection

    // `servable` is what the application can actually render its own UI in
    // (platform baseline plus app-registered locales). The stored selection also
    // drives the content-translation editor, which accepts any ISO 639-1 code, so
    // the two sets differ and the settings screen has to be able to tell them
    // apart before it claims a locale was added to the UI language set.
    return NextResponse.json({
      locales: Array.isArray(locales) ? locales : defaultSelection,
      servable,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    logger.error('Failed to load locales', { err })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const responseSchema = z.object({
  locales: z.array(z.string()),
  servable: z.array(z.string()),
})

const getDoc: OpenApiMethodDoc = {
  summary: 'List supported translation locales',
  tags: ['Translations'],
  responses: [
    { status: 200, description: 'Supported locales list', schema: responseSchema },
  ],
  errors: [
    { status: 401, description: 'Authentication required' },
    { status: 403, description: 'Forbidden' },
    { status: 422, description: 'Selected organization is no longer available' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Translations',
  summary: 'List supported translation locales',
  methods: {
    GET: getDoc,
  },
}

export default GET
