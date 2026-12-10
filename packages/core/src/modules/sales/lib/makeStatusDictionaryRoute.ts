import { z } from 'zod'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { statusDictionaryCreateSchema, statusDictionaryUpdateSchema } from '../data/validators'
import { getSalesDictionaryDefinition, ensureSalesDictionary, type SalesDictionaryKind } from './dictionaries'
import { buildFieldSearchFilter, parseScopedCommandInput, resolveCrudRecordId } from '../api/utils'
import {
  createPagedListResponseSchema,
  createSalesCrudOpenApi,
  defaultDeleteRequestSchema,
} from '../api/openapi'

type ResolveDictionaryContextInput = {
  em: EntityManager
  tenantId: string
  kind: SalesDictionaryKind
  dictionaryKey: string
  candidateOrgIds: string[]
}

export type ResolvedDictionaryContext = {
  dictionaryId: string
  organizationId: string | null
}

/**
 * Resolve the dictionary that governs a sales status request.
 *
 * Prefetches all candidate dictionaries in a single query so per-request
 * latency scales with the slowest DB roundtrip rather than the number of
 * candidate organizations. Creation is deferred to the first candidate org
 * only when no candidate already owns the dictionary, matching the read-only
 * bias of the API (seeding happens in setup/seed paths).
 */
export async function resolveSalesDictionaryForCandidates(
  input: ResolveDictionaryContextInput,
): Promise<ResolvedDictionaryContext | null> {
  const { em, tenantId, kind, dictionaryKey, candidateOrgIds } = input
  if (candidateOrgIds.length === 0) return null

  const matches = await em.find(Dictionary, {
    tenantId,
    key: dictionaryKey,
    organizationId: { $in: candidateOrgIds },
    deletedAt: null,
  })
  if (matches.length > 0) {
    const byOrg = new Map<string, Dictionary>()
    for (const dict of matches) {
      if (dict.organizationId && !byOrg.has(dict.organizationId)) {
        byOrg.set(dict.organizationId, dict)
      }
    }
    for (const orgId of candidateOrgIds) {
      const dictionary = byOrg.get(orgId)
      if (dictionary) {
        return { dictionaryId: dictionary.id, organizationId: orgId }
      }
    }
  }

  const firstOrgId = candidateOrgIds[0]
  const dictionary = await ensureSalesDictionary({
    em,
    tenantId,
    organizationId: firstOrgId,
    kind,
  })
  if (dictionary) {
    return { dictionaryId: dictionary.id, organizationId: firstOrgId }
  }
  return null
}

interface StatusDictionaryRouteConfig {
  kind: SalesDictionaryKind
  entityId: string
  fieldConstants: Record<string, string>
  openApi: {
    resourceName: string
    pluralName: string
    description: string
  }
}

export function makeStatusDictionaryRoute(config: StatusDictionaryRouteConfig) {
  const { kind, entityId, fieldConstants: F } = config
  const definition = getSalesDictionaryDefinition(kind)

  const rawBodySchema = z.object({}).passthrough()

  const listSchema = z
    .object({
      page: z.coerce.number().min(1).default(1),
      pageSize: z.coerce.number().min(1).max(100).default(50),
      id: z.string().uuid().optional(),
      search: z.string().optional(),
      sortField: z.string().optional(),
      sortDir: z.enum(['asc', 'desc']).optional(),
    })
    .passthrough()

  const metadata = {
    GET: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
    POST: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
    PUT: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
    DELETE: { requireAuth: true, requireFeatures: ['sales.settings.manage'] },
  }

  const dictionaryItemSchema = z.object({
    id: z.string().uuid(),
    value: z.string(),
    label: z.string().nullable(),
    color: z.string().nullable(),
    icon: z.string().nullable(),
    organizationId: z.string().uuid().nullable(),
    tenantId: z.string().uuid().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })

  const dictionaryListResponseSchema = createPagedListResponseSchema(dictionaryItemSchema)

  const normalizeId = (value: unknown): string | null => {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }

  async function resolveDictionaryContext(ctx: CrudCtx): Promise<{ dictionaryId: string; organizationId: string | null }> {
    if (!ctx.auth || !ctx.auth.tenantId) {
      throw new CrudHttpError(401, { error: 'Tenant context is required.' })
    }
    const em = ctx.container.resolve('em') as EntityManager
    const tenantId: string = ctx.auth.tenantId
    const candidateOrgIds = new Set<string>()
    const pushCandidate = (value: unknown) => {
      const normalized = normalizeId(value)
      if (normalized) candidateOrgIds.add(normalized)
    }
    pushCandidate(ctx.selectedOrganizationId)
    pushCandidate(ctx.auth.orgId ?? null)
    const scope = ctx.organizationScope
    if (scope) {
      if (Array.isArray(scope.filterIds)) {
        for (const id of scope.filterIds) pushCandidate(id)
      }
      if (Array.isArray(scope.allowedIds)) {
        for (const id of scope.allowedIds) pushCandidate(id)
      }
    }

    const orderedOrgIds = Array.from(candidateOrgIds)
    const resolved = await resolveSalesDictionaryForCandidates({
      em,
      tenantId,
      kind,
      dictionaryKey: definition.key,
      candidateOrgIds: orderedOrgIds,
    })
    if (resolved) return resolved

    const fallback = await em.findOne(
      Dictionary,
      {
        tenantId,
        key: definition.key,
        deletedAt: null,
      },
      { orderBy: { createdAt: 'asc' } },
    )
    if (fallback) {
      return { dictionaryId: fallback.id, organizationId: fallback.organizationId }
    }
    throw new CrudHttpError(400, { error: 'Organization context is required.' })
  }

  const crud = makeCrudRoute({
    metadata,
    orm: {
      entity: DictionaryEntry,
      idField: 'id',
      orgField: 'organizationId',
      tenantField: 'tenantId',
      softDeleteField: null,
    },
    list: {
      schema: listSchema,
      entityId,
      fields: [
        F.id,
        F.value,
        F.label,
        F.color,
        F.icon,
        F.organization_id,
        F.tenant_id,
        F.created_at,
        F.updated_at,
      ],
      sortFieldMap: {
        id: F.id,
        value: F.value,
        label: F.label,
        createdAt: F.created_at,
        updatedAt: F.updated_at,
      },
      buildFilters: async (query, ctx) => {
        const { dictionaryId } = await resolveDictionaryContext(ctx)
        const filters: Record<string, unknown> = {
          dictionary_id: dictionaryId,
        }
        if (query.id) filters.id = { $eq: query.id }
        const searchFilter = buildFieldSearchFilter(query.search, [F.value, F.label])
        if (searchFilter) Object.assign(filters, searchFilter)
        return filters
      },
      transformItem: (item: Record<string, unknown>) => ({
        id: item.id,
        value: item.value,
        label: item.label,
        color: item.color ?? null,
        icon: item.icon ?? null,
        organizationId: item.organization_id ?? null,
        tenantId: item.tenant_id ?? null,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
      }),
    },
    actions: {
      create: {
        commandId: `${definition.commandPrefix}.create`,
        schema: rawBodySchema,
        mapInput: async ({ raw, ctx }) => {
          const { translate } = await resolveTranslations()
          return parseScopedCommandInput(statusDictionaryCreateSchema, raw ?? {}, ctx, translate)
        },
        response: ({ result }) => ({ id: result?.entryId ?? null }),
        status: 201,
      },
      update: {
        commandId: `${definition.commandPrefix}.update`,
        schema: rawBodySchema,
        mapInput: async ({ raw, ctx }) => {
          const { translate } = await resolveTranslations()
          return parseScopedCommandInput(statusDictionaryUpdateSchema, raw ?? {}, ctx, translate)
        },
        response: () => ({ ok: true }),
      },
      delete: {
        commandId: `${definition.commandPrefix}.delete`,
        schema: rawBodySchema,
        mapInput: async ({ parsed, ctx }) => {
          const { translate } = await resolveTranslations()
          const id = resolveCrudRecordId(parsed, ctx, translate)
          return { id }
        },
        response: () => ({ ok: true }),
      },
    },
  })

  const openApi = createSalesCrudOpenApi({
    resourceName: config.openApi.resourceName,
    pluralName: config.openApi.pluralName,
    description: config.openApi.description,
    querySchema: listSchema,
    listResponseSchema: dictionaryListResponseSchema,
    create: { schema: statusDictionaryCreateSchema },
    update: { schema: statusDictionaryUpdateSchema },
    del: { schema: defaultDeleteRequestSchema },
  })

  return {
    metadata,
    openApi,
    GET: crud.GET,
    POST: crud.POST,
    PUT: crud.PUT,
    DELETE: crud.DELETE,
  }
}
