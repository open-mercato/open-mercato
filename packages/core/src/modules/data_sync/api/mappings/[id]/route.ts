import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SyncMapping } from '@open-mercato/core/modules/data_sync/data/entities'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'

const idParamsSchema = z.object({ id: z.string().uuid() })

const updateMappingSchema = z.object({
  mapping: z.record(z.string(), z.unknown()),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
  PUT: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
  DELETE: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
}

export const openApi = {
  tags: ['DataSync'],
  summary: 'Get, update, or delete a field mapping',
}

async function resolveParams(ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const rawParams = (ctx.params && typeof (ctx.params as Promise<unknown>).then === 'function')
    ? await (ctx.params as Promise<{ id?: string }>)
    : (ctx.params as { id?: string } | undefined)
  return idParamsSchema.safeParse(rawParams)
}

export async function GET(req: Request, ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const parsedParams = await resolveParams(ctx)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid mapping id' }, { status: 400 })
  }

  const em = container.resolve('em') as EntityManager
  const scope = { organizationId, tenantId: auth.tenantId }

  const mapping = await findOneWithDecryption(
    em,
    SyncMapping,
    {
      id: parsedParams.data.id,
      organizationId,
      tenantId: auth.tenantId,
    },
    undefined,
    scope,
  )

  if (!mapping) {
    return NextResponse.json({ error: 'Mapping not found' }, { status: 404 })
  }

  return NextResponse.json({
    id: mapping.id,
    integrationId: mapping.integrationId,
    entityType: mapping.entityType,
    mapping: mapping.mapping,
    createdAt: mapping.createdAt.toISOString(),
    updatedAt: mapping.updatedAt.toISOString(),
  })
}

function invalidPayloadResponse(error: z.ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 422 })
}

export async function PUT(req: Request, ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const parsedParams = await resolveParams(ctx)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid mapping id' }, { status: 400 })
  }

  const payload = await req.json().catch(() => null)
  const parsedBody = updateMappingSchema.safeParse(payload)
  if (!parsedBody.success) return invalidPayloadResponse(parsedBody.error)

  const em = container.resolve('em') as EntityManager
  const scope = { organizationId, tenantId: auth.tenantId }

  const mapping = await findOneWithDecryption(
    em,
    SyncMapping,
    {
      id: parsedParams.data.id,
      organizationId,
      tenantId: auth.tenantId,
    },
    undefined,
    scope,
  )

  if (!mapping) {
    return NextResponse.json({ error: 'Mapping not found' }, { status: 404 })
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: auth.sub,
    },
    input: {
      resourceKind: 'data_sync.mapping',
      resourceId: mapping.id,
      operation: 'update',
      mutationPayload: parsedBody.data,
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = updateMappingSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsedBody.data = updated.data
  }

  mapping.mapping = parsedBody.data.mapping
  await em.flush()

  await guardResult.runAfterSuccess()

  return NextResponse.json({
    id: mapping.id,
    integrationId: mapping.integrationId,
    entityType: mapping.entityType,
    mapping: mapping.mapping,
    updatedAt: mapping.updatedAt.toISOString(),
  })
}

export async function DELETE(req: Request, ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const parsedParams = await resolveParams(ctx)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid mapping id' }, { status: 400 })
  }

  const em = container.resolve('em') as EntityManager
  const scope = { organizationId, tenantId: auth.tenantId }

  const mapping = await findOneWithDecryption(
    em,
    SyncMapping,
    {
      id: parsedParams.data.id,
      organizationId,
      tenantId: auth.tenantId,
    },
    undefined,
    scope,
  )

  if (!mapping) {
    return NextResponse.json({ error: 'Mapping not found' }, { status: 404 })
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: auth.sub,
    },
    input: {
      resourceKind: 'data_sync.mapping',
      resourceId: mapping.id,
      operation: 'delete',
      mutationPayload: null,
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const mappingId = mapping.id
  em.remove(mapping)
  await em.flush()

  await guardResult.runAfterSuccess(mappingId)

  return NextResponse.json({ deleted: true })
}
