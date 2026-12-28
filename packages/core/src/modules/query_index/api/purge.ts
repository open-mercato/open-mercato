import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { queryIndexTag, queryIndexErrorSchema, queryIndexOkSchema, queryIndexPurgeRequestSchema } from './openapi'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['query_index.purge'] },
}

async function missingEntityTypeError() {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('query_index.errors.missingEntityType', 'Missing entityType') }, { status: 400 })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({})) as any
  let entityType = String(body?.entityType || '')
  if (!entityType) return missingEntityTypeError()

  const container = await createRequestContainer()
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(
        error.body,
        { status: error.status, ...(error.headers ? { headers: error.headers } : {}) },
      )
    }
    throw error
  }
  if (!organizationId) return organizationScopeRequiredResponse()

  let em: any | null = null
  try {
    em = container.resolve('em')
  } catch {}
  const bus = container.resolve('eventBus') as any

  const guardUserId = typeof auth.sub === 'string' ? auth.sub : ''
  const guardAuth = {
    tenantId: auth.tenantId,
    organizationId,
    userId: guardUserId,
  }
  const runGuards = (target: string) => runRouteMutationGuards({
    container,
    req,
    auth: guardAuth,
    input: {
      resourceKind: 'query_index',
      resourceId: target,
      operation: 'custom',
      mutationPayload: { entityType: target },
    },
    legacyOperation: 'custom',
  })
  let guardResult = await runGuards(entityType)
  if (!guardResult.ok) {
    return guardResult.response
  }

  let reauthorized = false
  while (guardResult.modifiedPayload) {
    const guarded = queryIndexPurgeRequestSchema.safeParse(guardResult.modifiedPayload)
    if (!guarded.success) {
      const guardedEntityType = guardResult.modifiedPayload.entityType
      if (guardedEntityType === undefined || guardedEntityType === null || guardedEntityType === '') {
        return missingEntityTypeError()
      }
      const { translate } = await resolveTranslations()
      return NextResponse.json({ error: translate('query_index.errors.invalidEntityType', 'Invalid entityType') }, { status: 400 })
    }
    if (guarded.data.entityType === entityType) break
    if (reauthorized) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        error: translate('query_index.errors.guardTargetChanged', 'A mutation guard cannot change the purge target.'),
      }, { status: 400 })
    }
    entityType = guarded.data.entityType
    guardResult = await runGuards(entityType)
    if (!guardResult.ok) return guardResult.response
    reauthorized = true
  }

  await recordIndexerLog(
    { em: em ?? undefined },
    {
      source: 'query_index',
      handler: 'api:query_index.purge',
      message: `Purge requested for ${entityType}`,
      entityType,
      tenantId: auth.tenantId ?? null,
      organizationId,
    },
  ).catch(() => undefined)
  try {
    await bus.emitEvent(
      'query_index.purge',
      { entityType, organizationId, tenantId: auth.tenantId },
      { persistent: true, deliverInline: false, tenantId: auth.tenantId, organizationId },
    )
    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'query_index',
        handler: 'api:query_index.purge',
        message: `Purge queued for ${entityType}`,
        entityType,
        tenantId: auth.tenantId ?? null,
        organizationId,
      },
    ).catch(() => undefined)
    await guardResult.runAfterSuccess()
  } catch (error) {
    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'query_index',
        handler: 'api:query_index.purge',
        level: 'warn',
        message: `Failed to queue purge for ${entityType}`,
        entityType,
        tenantId: auth.tenantId ?? null,
        organizationId,
        details: { error: error instanceof Error ? error.message : String(error) },
      },
    ).catch(() => undefined)
    throw error
  }
  return NextResponse.json({ ok: true })
}

const queryIndexPurgeDoc: OpenApiMethodDoc = {
  summary: 'Purge query index records',
  description: 'Queues a purge job to remove indexed records for an entity type within the active scope.',
  tags: [queryIndexTag],
  requestBody: {
    contentType: 'application/json',
    schema: queryIndexPurgeRequestSchema,
    description: 'Entity identifier whose index entries should be removed.',
  },
  responses: [
    { status: 200, description: 'Purge job accepted.', schema: queryIndexOkSchema },
  ],
  errors: [
    { status: 400, description: 'Missing entity type', schema: queryIndexErrorSchema },
    { status: 401, description: 'Authentication required', schema: queryIndexErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: queryIndexTag,
  summary: 'Queue a query index purge',
  methods: {
    POST: queryIndexPurgeDoc,
  },
}
