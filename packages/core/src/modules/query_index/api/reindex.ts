import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { queryIndexTag, queryIndexErrorSchema, queryIndexOkSchema, queryIndexReindexRequestSchema } from './openapi'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { isValidEntityIdShape } from '@open-mercato/shared/lib/query/engine'
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['query_index.reindex'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({})) as any
  const entityType = String(body?.entityType || '')
  if (!entityType) return NextResponse.json({ error: 'Missing entityType' }, { status: 400 })
  if (!isValidEntityIdShape(entityType)) {
    return NextResponse.json({ error: 'Invalid entityType' }, { status: 400 })
  }
  const force = Boolean(body?.force)
  const batchSize = Number.isFinite(body?.batchSize) ? Math.max(1, Math.trunc(body.batchSize)) : undefined
  const partitionCountInput = Number(body?.partitionCount)
  const partitionCount = Number.isFinite(partitionCountInput)
    ? Math.max(1, Math.trunc(partitionCountInput))
    : 1
  const partitionIndexInput = Number(body?.partitionIndex)
  const partitionIndex = Number.isFinite(partitionIndexInput) ? Math.max(0, Math.trunc(partitionIndexInput)) : undefined
  if (partitionIndex !== undefined && partitionIndex >= partitionCount) {
    return NextResponse.json({ error: 'partitionIndex must be < partitionCount' }, { status: 400 })
  }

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
<<<<<<< HEAD
=======
  const guardUserId = typeof auth.sub === 'string' ? auth.sub : ''
  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: auth.tenantId,
      organizationId,
      userId: guardUserId,
    },
    input: {
      resourceKind: 'query_index',
      resourceId: entityType,
      operation: 'custom',
      mutationPayload: {
        entityType,
        force,
        batchSize: batchSize ?? null,
        partitionCount,
        partitionIndex: partitionIndex ?? null,
      },
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  if (guardResult.modifiedPayload) {
    const updated = queryIndexReindexRequestSchema.safeParse({
      ...guardResult.modifiedPayload,
      entityType,
      batchSize: guardResult.modifiedPayload.batchSize ?? undefined,
      partitionIndex: guardResult.modifiedPayload.partitionIndex ?? undefined,
    })
    if (!updated.success) {
      return NextResponse.json({ error: updated.error.message }, { status: 400 })
    }
    force = updated.data.force ?? false
    batchSize = updated.data.batchSize
    partitionCount = updated.data.partitionCount ?? 1
    partitionIndex = updated.data.partitionIndex
    if (partitionIndex !== undefined && partitionIndex >= partitionCount) {
      return invalidPartitionResponse()
    }
  }

>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
  const partitions = partitionIndex !== undefined
    ? [partitionIndex]
    : Array.from({ length: partitionCount }, (_, idx) => idx)
  const firstPartition = partitions[0] ?? 0

  const guardUserId = typeof auth.sub === 'string' ? auth.sub : ''
  const guardResult = await validateCrudMutationGuard(container, {
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    userId: guardUserId,
    resourceKind: 'query_index',
    resourceId: entityType,
    operation: 'custom',
    requestMethod: req.method,
    requestHeaders: req.headers,
    mutationPayload: {
      entityType,
      force,
      batchSize: batchSize ?? null,
      partitionCount,
      partitionIndex: partitionIndex ?? null,
    },
  })
  if (guardResult && !guardResult.ok) {
    return NextResponse.json(guardResult.body, { status: guardResult.status })
  }

  await recordIndexerLog(
    { em: em ?? undefined },
    {
      source: 'query_index',
      handler: 'api:query_index.reindex',
      message: `Reindex requested for ${entityType}`,
      entityType,
      tenantId: auth.tenantId ?? null,
      organizationId,
      details: {
        force,
        batchSize: batchSize ?? null,
        partitionCount,
        partitionIndex: partitionIndex ?? null,
      },
    },
  ).catch(() => undefined)
  // Queued once here rather than from a partition: the purge deletes every vector for the
  // scope, so emitting it from inside the fan-out would race the per-record vectorize jobs
  // its siblings are already queueing and drop vectors this run had just rebuilt.
  if (force && partitions.length > 1) {
    try {
      await bus.emitEvent(
        'query_index.vectorize_purge',
<<<<<<< HEAD
        { entityType, tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null },
        { persistent: true, deliverInline: false },
=======
        { entityType, tenantId: auth.tenantId ?? null, organizationId },
        {
          persistent: true,
          deliverInline: false,
          tenantId: auth.tenantId ?? null,
          organizationId,
        },
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
      )
    } catch {
      // Best effort: a failed purge leaves stale vectors, which the orphan sweep still prunes.
    }
  }

  try {
    await Promise.all(
      partitions.map((part) => {
        const payload: Record<string, unknown> = {
          entityType,
          force,
          batchSize,
          partitionCount,
          partitionIndex: part,
          resetCoverage: part === firstPartition,
        }
        if (auth.tenantId !== undefined) {
          payload.tenantId = auth.tenantId ?? null
        }
        payload.organizationId = organizationId
        if (typeof auth.sub === 'string' && auth.sub.length > 0) {
          payload.requestedByUserId = auth.sub
        }
        return bus.emitEvent(
          'query_index.reindex',
          payload,
<<<<<<< HEAD
          { persistent: true, deliverInline: false },
=======
          { persistent: true, deliverInline: false, tenantId: auth.tenantId, organizationId },
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
        )
      }),
    )
    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'query_index',
        handler: 'api:query_index.reindex',
        message: `Reindex queued for ${entityType}`,
        entityType,
        tenantId: auth.tenantId ?? null,
        organizationId,
        details: {
          force,
          batchSize: batchSize ?? null,
          partitionCount,
          partitionIndex: partitionIndex ?? null,
        },
      },
    ).catch(() => undefined)
    if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(container, {
        tenantId: auth.tenantId,
        organizationId: auth.orgId,
        userId: guardUserId,
        resourceKind: 'query_index',
        resourceId: entityType,
        operation: 'custom',
        requestMethod: req.method,
        requestHeaders: req.headers,
        metadata: guardResult.metadata ?? null,
      })
    }
  } catch (error) {
    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'query_index',
        handler: 'api:query_index.reindex',
        level: 'warn',
        message: `Failed to queue reindex for ${entityType}`,
        entityType,
        tenantId: auth.tenantId ?? null,
        organizationId,
        details: {
          error: error instanceof Error ? error.message : String(error),
        },
      },
    ).catch(() => undefined)
    throw error
  }
  return NextResponse.json({ ok: true })
}

const queryIndexReindexDoc: OpenApiMethodDoc = {
  summary: 'Trigger query index rebuild',
  description: 'Queues a reindex job for the specified entity type within the current tenant scope.',
  tags: [queryIndexTag],
  requestBody: {
    contentType: 'application/json',
    schema: queryIndexReindexRequestSchema,
    description: 'Entity identifier and optional force flag.',
  },
  responses: [
    { status: 200, description: 'Reindex job accepted.', schema: queryIndexOkSchema },
  ],
  errors: [
    { status: 400, description: 'Missing entity type', schema: queryIndexErrorSchema },
    { status: 401, description: 'Authentication required', schema: queryIndexErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: queryIndexTag,
  summary: 'Queue a query index rebuild',
  methods: {
    POST: queryIndexReindexDoc,
  },
}
