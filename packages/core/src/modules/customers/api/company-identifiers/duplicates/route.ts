import { IsolationLevel } from '@mikro-orm/core'
import { isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { z } from 'zod'
import { companyIdentifierPreviewSchema } from '../../../data/validators'
import { previewCompanyIdentifierDuplicates } from '../../../lib/companyIdentifierDuplicates'
import { resolveCustomersRequestContext } from '../../../lib/interactionRequestContext'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customers.companies.view', 'customers.companies.manage'] },
}

function privateResponse(body: unknown, status: number, headers?: HeadersInit) {
  const responseHeaders = new Headers(headers)
  responseHeaders.set('Cache-Control', 'private, no-store')
  return Response.json(body, { status, headers: responseHeaders })
}

export async function POST(request: Request) {
  const { translate } = await resolveTranslations()
  try {
    const { em, commandContext, scope } = await resolveCustomersRequestContext(request)
    const input = companyIdentifierPreviewSchema.safeParse(await readJsonSafe(request, null))
    if (!input.success) return privateResponse({ error: translate('customers.errors.validationFailed') }, 400)
    const preview = await em.transactional(
      (tx) => previewCompanyIdentifierDuplicates(tx, { ...commandContext, organizationIds: scope.filterIds }, input.data),
      { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true },
    )
    return privateResponse(preview, 200)
  } catch (error) {
    if (!isCrudHttpError(error)) throw error
    const body = error.status === 401
      ? { error: translate('customers.errors.unauthorized') }
      : translateCrudErrorBody(error.body, translate)
    return privateResponse(body, error.status, error.headers)
  }
}

const errorSchema = z.object({ error: z.string() })
export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  methods: {
    POST: {
      summary: 'Preview duplicate company identifiers',
      description: 'Read-only, private preview within the supplied company’s organization. Omit companyEntityId before creating a company in a selected organization.',
      requestBody: { schema: companyIdentifierPreviewSchema },
      responses: [{
        status: 200,
        description: 'Up to 20 readable companies. A truncated preview may omit further matches.',
        schema: z.object({
          matches: z.array(z.object({ companyEntityId: z.string().uuid(), displayName: z.string() })).max(20),
          truncated: z.boolean(),
        }),
      }],
      errors: [
        { status: 400, description: 'Invalid input or no selected organization.', schema: errorSchema },
        { status: 401, description: 'Authentication required.', schema: errorSchema },
        { status: 403, description: 'Company view and manage permissions required.', schema: errorSchema },
        { status: 404, description: 'Company unavailable in scope.', schema: errorSchema },
        { status: 422, description: 'Identifier type, country or value rejected.', schema: errorSchema },
      ],
    },
  },
}
