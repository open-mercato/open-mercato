import { NextResponse } from 'next/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxEmail } from '../../data/entities'
import { emailListQuerySchema } from '../../data/validators'
import { resolveRequestContext, UnauthorizedError } from '../routeHelpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { canViewEmailContent, EMAIL_LOG_FIELDS, serializeInboxEmail } from './response'

const logger = createLogger('inbox_ops').child({ component: 'emails' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['inbox_ops.log.view'] },
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    const parsed = emailListQuerySchema.safeParse({
      status: url.searchParams.get('status') || undefined,
      page: url.searchParams.get('page') || undefined,
      pageSize: url.searchParams.get('pageSize') || undefined,
    })

    if (!parsed.success) {
      const translate = await resolveErrorTranslate()
      return NextResponse.json({ error: translate('inbox_ops.errors.invalidQuery', 'Invalid query') }, { status: 400 })
    }
    const query = parsed.data
    const ctx = await resolveRequestContext(req)

    const where: Record<string, unknown> = {
      organizationId: ctx.organizationId,
      tenantId: ctx.tenantId,
      deletedAt: null,
    }

    if (query.status) {
      where.status = query.status
    }

    const offset = (query.page - 1) * query.pageSize
    const includeContent = await canViewEmailContent(ctx)

    const [items, total] = await findAndCountWithDecryption(
      ctx.em,
      InboxEmail,
      where,
      {
        limit: query.pageSize,
        offset,
        orderBy: { receivedAt: 'DESC' },
        ...(includeContent ? {} : { fields: EMAIL_LOG_FIELDS }),
      },
      ctx.scope,
    )

    return NextResponse.json({
      items: items.map((email) => serializeInboxEmail(email, includeContent)),
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.ceil(total / query.pageSize),
    })
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status, headers: err.headers })
    }
    logger.error('Failed to list emails', { err })
    return NextResponse.json({ error: 'Failed to list emails' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Emails',
  methods: {
    GET: {
      summary: 'List received emails',
      description: 'Processing log of all received emails',
      responses: [
        { status: 200, description: 'Paginated list of emails' },
      ],
    },
  },
}
