import { NextRequest, NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { requireFetchScope, resolveFetchScope } from '../../lib/fetchScope'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { CurrencyFetchConfig } from '../../data/entities'
import {
  createFetchConfig,
  updateFetchConfig,
  deleteFetchConfig,
} from '../../commands/fetch-configs'
import { currencyFetchConfigCreateSchema, currencyFetchConfigUpdateSchema } from '../../data/validators'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['currencies.fetch.view'] },
  POST: { requireAuth: true, requireFeatures: ['currencies.fetch.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['currencies.fetch.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['currencies.fetch.manage'] },
}

function fetchConfigError(error: unknown) {
  if (isCrudHttpError(error)) {
    return NextResponse.json(error.body, { status: error.status, headers: error.headers })
  }
  if (!(error instanceof Error)) throw error
  return NextResponse.json({ error: error.message }, { status: 400 })
}

export async function GET(req: NextRequest) {
  const container = await createRequestContainer()
  try {
    const { tenantId, organizationId, organizationScope } = await resolveFetchScope(container, req, await getAuthFromRequest(req))
    const em = container.resolve<EntityManager>('em')
    const visibleIds = organizationScope.filterIds ?? organizationScope.allowedIds
    const configs = await findWithDecryption(em, CurrencyFetchConfig, {
      tenantId,
      ...(organizationId ? { organizationId } : visibleIds ? { organizationId: { $in: visibleIds } } : {}),
    }, { orderBy: { provider: 'ASC' } }, { tenantId, organizationId })
    return NextResponse.json(organizationId ? { configs } : { configs, requiresOrganization: true })
  } catch (error) {
    if (!isCrudHttpError(error)) throw error
    return fetchConfigError(error)
  } finally {
    await container.dispose()
  }
}

export async function POST(req: NextRequest) {
  const container = await createRequestContainer()
  try {
    const scope = await requireFetchScope(container, req, await getAuthFromRequest(req))
    const em = container.resolve<EntityManager>('em')
    let body
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }
    const input = currencyFetchConfigCreateSchema.parse(body)
    const guard = await runRouteMutationGuards({
      container, req, auth: scope,
      input: { resourceKind: 'currencies.fetch_config', operation: 'create', mutationPayload: input },
    })
    if (!guard.ok) return guard.response
    const config = await createFetchConfig(em, { ...input, ...guard.modifiedPayload }, scope)
    await guard.runAfterSuccess(config.id)
    return NextResponse.json({ config }, { status: 201 })
  } catch (error) {
    return fetchConfigError(error)
  } finally {
    await container.dispose()
  }
}

async function checkConfigVersion(em: EntityManager, req: NextRequest, id: string, scope: { tenantId: string; organizationId: string }) {
  const { tenantId, organizationId } = scope
  const existing = await findOneWithDecryption(em, CurrencyFetchConfig, { id, tenantId, organizationId }, undefined, scope)
  if (existing) {
    enforceCommandOptimisticLock({
      resourceKind: 'currencies.currency_fetch_config',
      resourceId: existing.id,
      current: existing.updatedAt ?? null,
      request: req,
    })
  }
}

export async function PUT(req: NextRequest) {
  const container = await createRequestContainer()
  try {
    const scope = await requireFetchScope(container, req, await getAuthFromRequest(req))
    const em = container.resolve<EntityManager>('em')
    let body
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }
    const { id, ...data } = body
    if (!id) {
      return NextResponse.json({ error: 'ID required' }, { status: 400 })
    }
    await checkConfigVersion(em, req, id, scope)
    const input = currencyFetchConfigUpdateSchema.parse(data)
    const guard = await runRouteMutationGuards({
      container, req, auth: scope,
      input: { resourceKind: 'currencies.fetch_config', resourceId: id, operation: 'update', mutationPayload: input },
    })
    if (!guard.ok) return guard.response
    const config = await updateFetchConfig(em, id, { ...input, ...guard.modifiedPayload }, scope)
    await guard.runAfterSuccess(id)
    return NextResponse.json({ config })
  } catch (error) {
    return fetchConfigError(error)
  } finally {
    await container.dispose()
  }
}

export async function DELETE(req: NextRequest) {
  const container = await createRequestContainer()
  try {
    const scope = await requireFetchScope(container, req, await getAuthFromRequest(req))
    const em = container.resolve<EntityManager>('em')
    const id = new URL(req.url).searchParams.get('id')
    if (!id) {
      return NextResponse.json({ error: 'ID required' }, { status: 400 })
    }
    await checkConfigVersion(em, req, id, scope)
    const guard = await runRouteMutationGuards({
      container, req, auth: scope,
      input: { resourceKind: 'currencies.fetch_config', resourceId: id, operation: 'delete', mutationPayload: { id } },
    })
    if (!guard.ok) return guard.response
    await deleteFetchConfig(em, id, scope)
    await guard.runAfterSuccess(id)
    return NextResponse.json({ success: true })
  } catch (error) {
    return fetchConfigError(error)
  } finally {
    await container.dispose()
  }
}

const fetchConfigItemSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  provider: z.string(),
  isEnabled: z.boolean(),
  syncTime: z.string().nullable(),
  lastSyncAt: z.string().nullable().optional(),
  lastSyncStatus: z.string().nullable().optional(),
  lastSyncMessage: z.string().nullable().optional(),
  lastSyncCount: z.number().nullable().optional(),
  config: z.record(z.string(), z.unknown()).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  summary: 'Manage currency fetch configurations',
  description: 'Endpoints for managing currency rate fetch configurations from external providers.',
  methods: {
    GET: {
      operationId: 'listCurrencyFetchConfigs',
      summary: 'List currency fetch configurations',
      description: 'Returns configurations for the selected organization. All organizations is read-only.',
      responses: [
        {
          status: 200,
          description: 'A list of currency fetch configurations',
          schema: z.object({
            configs: z.array(fetchConfigItemSchema),
            requiresOrganization: z.boolean().optional(),
          }),
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
    POST: {
      operationId: 'createCurrencyFetchConfig',
      summary: 'Create currency fetch configuration',
      description: 'Creates a new currency fetch configuration.',
      requestBody: {
        schema: currencyFetchConfigCreateSchema,
        contentType: 'application/json',
      },
      responses: [
        {
          status: 201,
          description: 'Currency fetch configuration created successfully',
          schema: z.object({
            config: fetchConfigItemSchema,
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Bad request', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
    PUT: {
      operationId: 'updateCurrencyFetchConfig',
      summary: 'Update currency fetch configuration',
      description: 'Updates an existing currency fetch configuration by id.',
      requestBody: {
        schema: currencyFetchConfigUpdateSchema.extend({
          id: z.string().uuid(),
        }),
        contentType: 'application/json',
      },
      responses: [
        {
          status: 200,
          description: 'Currency fetch configuration updated successfully',
          schema: z.object({
            config: fetchConfigItemSchema,
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Bad request', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
    DELETE: {
      operationId: 'deleteCurrencyFetchConfig',
      summary: 'Delete currency fetch configuration',
      description: 'Deletes a currency fetch configuration by id.',
      query: z.object({
        id: z.string().uuid().describe('Currency fetch configuration identifier to delete'),
      }),
      responses: [
        {
          status: 200,
          description: 'Currency fetch configuration deleted successfully',
          schema: z.object({ success: z.literal(true) }),
        },
      ],
      errors: [
        { status: 400, description: 'Bad request', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
  },
}
