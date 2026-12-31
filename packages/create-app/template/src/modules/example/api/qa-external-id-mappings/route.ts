import { z } from 'zod'
import type { EntityClass } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { ApiRouteBeforeAuth } from '@open-mercato/shared/modules/registry'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { exampleTag } from '../openapi'

const RESOURCE_KIND = 'integrations.sync_external_id_mapping'
const syncStatusSchema = z.enum(['synced', 'pending', 'error', 'not_synced'])

const createSchema = z
  .object({
    integrationId: z.string().trim().min(1).max(120),
    entityType: z.string().trim().min(1).max(120),
    entityId: z.string().uuid(),
    externalId: z.string().trim().min(1).max(500),
    syncStatus: syncStatusSchema.optional(),
  })
  .strict()

const updateSchema = z
  .object({
    id: z.string().uuid(),
    externalId: z.string().trim().min(1).max(500),
    syncStatus: syncStatusSchema.optional(),
  })
  .strict()

const deleteSchema = z
  .object({
    id: z.string().uuid(),
  })
  .strict()

type SyncExternalIdMappingEntity = {
  id: string
  integrationId: string
  internalEntityType: string
  internalEntityId: string
  externalId: string
  syncStatus: 'synced' | 'pending' | 'error' | 'not_synced'
  lastSyncedAt?: Date | null
  organizationId: string
  tenantId: string
  deletedAt?: Date | null
}

type RouteHandlerContext = {
  params?: Record<string, string | string[]>
  auth?: AuthContext
}

function isQaFixtureEnabled(): boolean {
  return parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false) === true
}

function notFoundResponse(): Response {
  return Response.json({ error: 'Not found' }, { status: 404 })
}

export const beforeAuth: ApiRouteBeforeAuth = () => {
  if (!isQaFixtureEnabled()) {
    return notFoundResponse()
  }
  return null
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['integrations.manage'] },
  PATCH: { requireAuth: true, requireFeatures: ['integrations.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['integrations.manage'] },
}

async function withScopedFixture<T extends Response>(
  req: Request,
  ctx: RouteHandlerContext | undefined,
  run: (deps: {
    auth: NonNullable<AuthContext> & { sub: string; tenantId: string }
    container: Awaited<ReturnType<typeof createRequestContainer>>
    em: EntityManager
    MappingEntity: EntityClass<SyncExternalIdMappingEntity>
    organizationId: string
    scope: NonNullable<Awaited<ReturnType<typeof resolveOrganizationScopeForRequest>>>
  }) => Promise<T>,
): Promise<Response> {
  if (!isQaFixtureEnabled()) return notFoundResponse()

  const auth = ctx?.auth
  if (!auth?.sub || !auth.tenantId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  try {
    const MappingEntity = tryResolve<EntityClass<SyncExternalIdMappingEntity>>(
      container,
      'SyncExternalIdMapping',
    )
    if (!MappingEntity) {
      return Response.json({ error: 'Integrations module unavailable' }, { status: 503 })
    }

    const scope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request: req,
    })
    if (!scope || scope.selectionRejected || scope.tenantId !== auth.tenantId || !scope.selectedId) {
      return Response.json(
        { error: 'Organization scope required' },
        { status: scope?.selectionRejected ? 403 : 400 },
      )
    }

    const em = container.resolve<EntityManager>('em')
    return await run({
      auth: auth as NonNullable<AuthContext> & { sub: string; tenantId: string },
      container,
      em,
      MappingEntity,
      organizationId: scope.selectedId,
      scope,
    })
  } catch (error) {
    if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
    return toRouteErrorResponse(error, {
      request: req,
      module: 'example',
      code: 'example.qa_external_id_mappings_failed',
    })
  } finally {
    if (typeof container.dispose === 'function') {
      await container.dispose()
    }
  }
}

export async function POST(req: Request, ctx?: RouteHandlerContext): Promise<Response> {
  if (!isQaFixtureEnabled()) return notFoundResponse()
  const rawBody = await readJsonSafe(req, null)
  const parsed = createSchema.safeParse(rawBody)
  if (!parsed.success) {
    return Response.json(
      { error: 'Invalid request payload', details: parsed.error.flatten() },
      { status: 400 },
    )
  }

  return withScopedFixture(req, ctx, async ({ auth, container, em, MappingEntity, organizationId, scope }) => {
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: auth.tenantId,
        organizationId,
        organizationScope: scope,
      },
      input: {
        resourceKind: RESOURCE_KIND,
        operation: 'create',
        mutationPayload: parsed.data,
      },
    })
    if (!guardResult.ok) return guardResult.response

    const record = em.create(MappingEntity, {
      integrationId: parsed.data.integrationId,
      internalEntityType: parsed.data.entityType,
      internalEntityId: parsed.data.entityId,
      externalId: parsed.data.externalId,
      syncStatus: parsed.data.syncStatus ?? 'synced',
      lastSyncedAt: new Date(),
      organizationId,
      tenantId: auth.tenantId,
    })
    await em.persist(record).flush()
    await guardResult.runAfterSuccess(record.id)

    return Response.json({ id: record.id }, { status: 201 })
  })
}

export async function PATCH(req: Request, ctx?: RouteHandlerContext): Promise<Response> {
  if (!isQaFixtureEnabled()) return notFoundResponse()
  const rawBody = await readJsonSafe(req, null)
  const parsed = updateSchema.safeParse(rawBody)
  if (!parsed.success) {
    return Response.json(
      { error: 'Invalid request payload', details: parsed.error.flatten() },
      { status: 400 },
    )
  }

  return withScopedFixture(req, ctx, async ({ auth, container, em, MappingEntity, organizationId, scope }) => {
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: auth.tenantId,
        organizationId,
        organizationScope: scope,
      },
      input: {
        resourceKind: RESOURCE_KIND,
        resourceId: parsed.data.id,
        operation: 'update',
        mutationPayload: parsed.data,
      },
    })
    if (!guardResult.ok) return guardResult.response

    const record = await findOneWithDecryption(
      em,
      MappingEntity,
      {
        id: parsed.data.id,
        tenantId: auth.tenantId,
        organizationId,
        deletedAt: null,
      },
      undefined,
      { tenantId: auth.tenantId, organizationId },
    )
    if (!record) return notFoundResponse()

    record.externalId = parsed.data.externalId
    if (parsed.data.syncStatus !== undefined) {
      record.syncStatus = parsed.data.syncStatus
    }
    record.lastSyncedAt = new Date()
    await em.flush()
    await guardResult.runAfterSuccess(record.id)

    return Response.json({ ok: true }, { status: 200 })
  })
}

export async function DELETE(req: Request, ctx?: RouteHandlerContext): Promise<Response> {
  if (!isQaFixtureEnabled()) return notFoundResponse()
  const rawBody = await readJsonSafe(req, null)
  const parsed = deleteSchema.safeParse(rawBody)
  if (!parsed.success) {
    return Response.json(
      { error: 'Invalid request payload', details: parsed.error.flatten() },
      { status: 400 },
    )
  }

  return withScopedFixture(req, ctx, async ({ auth, container, em, MappingEntity, organizationId, scope }) => {
    const guardResult = await runRouteMutationGuards({
      container,
      req,
      auth: {
        userId: auth.sub,
        tenantId: auth.tenantId,
        organizationId,
        organizationScope: scope,
      },
      input: {
        resourceKind: RESOURCE_KIND,
        resourceId: parsed.data.id,
        operation: 'delete',
        mutationPayload: parsed.data,
      },
    })
    if (!guardResult.ok) return guardResult.response

    const record = await findOneWithDecryption(
      em,
      MappingEntity,
      {
        id: parsed.data.id,
        tenantId: auth.tenantId,
        organizationId,
      },
      undefined,
      { tenantId: auth.tenantId, organizationId },
    )
    if (!record) return notFoundResponse()

    await em.remove(record).flush()
    await guardResult.runAfterSuccess(parsed.data.id)

    return Response.json({ ok: true }, { status: 200 })
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: exampleTag,
  methods: {
    POST: {
      summary: 'Create a scoped SyncExternalIdMapping QA fixture row',
      description: 'Integration-test only (gated by OM_INTEGRATION_TEST=true). Creates a SyncExternalIdMapping through the app EntityManager.',
      tags: [exampleTag],
      requestBody: { schema: createSchema },
      responses: [
        { status: 201, description: 'Created mapping id', schema: z.object({ id: z.string().uuid() }) },
      ],
      errors: [
        { status: 400, description: 'Validation error or missing organization scope' },
        { status: 401, description: 'Unauthenticated' },
        { status: 403, description: 'Missing integrations.manage feature' },
        { status: 404, description: 'OM_INTEGRATION_TEST is not enabled' },
      ],
    },
    PATCH: {
      summary: 'Update a scoped SyncExternalIdMapping QA fixture row',
      description: 'Integration-test only (gated by OM_INTEGRATION_TEST=true). Updates externalId/syncStatus in the authenticated organization scope.',
      tags: [exampleTag],
      requestBody: { schema: updateSchema },
      responses: [
        { status: 200, description: 'Updated', schema: z.object({ ok: z.literal(true) }) },
      ],
      errors: [
        { status: 400, description: 'Validation error or missing organization scope' },
        { status: 404, description: 'Fixture disabled or record not found in scope' },
      ],
    },
    DELETE: {
      summary: 'Delete a scoped SyncExternalIdMapping QA fixture row',
      description: 'Integration-test only (gated by OM_INTEGRATION_TEST=true). Removes a mapping in the authenticated organization scope.',
      tags: [exampleTag],
      requestBody: { schema: deleteSchema },
      responses: [
        { status: 200, description: 'Deleted', schema: z.object({ ok: z.literal(true) }) },
      ],
      errors: [
        { status: 400, description: 'Validation error or missing organization scope' },
        { status: 404, description: 'Fixture disabled or record not found in scope' },
      ],
    },
  },
}
