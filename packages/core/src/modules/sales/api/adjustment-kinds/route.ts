import { z } from 'zod'
import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
  resolveSingleOrganizationIdOrDeny,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { ensureOrganizationScope } from '@open-mercato/shared/lib/commands/scope'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { E } from '#generated/entities.ids.generated'
import * as F from '#generated/entities/dictionary_entry'
import { statusDictionaryCreateSchema, statusDictionaryUpdateSchema } from '../../data/validators'
import { getSalesDictionaryDefinition, ensureSalesDictionary, type SalesDictionaryKind } from '../../lib/dictionaries'
import { buildFieldSearchFilter, parseScopedCommandInput, resolveCrudRecordId } from '../utils'
import {
  createPagedListResponseSchema,
  createSalesCrudOpenApi,
  defaultDeleteRequestSchema,
} from '../openapi'

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    search: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

const kind: SalesDictionaryKind = 'adjustment-kind'
const definition = getSalesDictionaryDefinition(kind)

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['sales.orders.view'] },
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

function isOrganizationAllowedByScope(
  scope: CrudCtx['organizationScope'],
  organizationId: string,
): boolean {
  if (!scope) return true
  if (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(organizationId)) {
    return false
  }
  if (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId)) {
    return false
  }
  return true
}

function resolveAuthorizedDictionaryOrgIds(ctx: CrudCtx): string[] {
  const scope = ctx.organizationScope
  if (scope?.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }

  const scopeSelectedId = normalizeId(scope?.selectedId)
  const ctxSelectedId = normalizeId(ctx.selectedOrganizationId)
  if (scopeSelectedId && !isOrganizationAllowedByScope(scope, scopeSelectedId)) {
    throw forbidden()
  }
  if (ctxSelectedId && !isOrganizationAllowedByScope(scope, ctxSelectedId)) {
    throw forbidden()
  }
  const explicitSelectedId = scopeSelectedId ?? ctxSelectedId
  if (explicitSelectedId) {
    return [explicitSelectedId]
  }

  if (scope) {
    const hasFiniteScope = Array.isArray(scope.filterIds) || Array.isArray(scope.allowedIds)
    if (hasFiniteScope) {
      const candidateOrgIds = new Set<string>()
      const pushIfAuthorized = (value: unknown) => {
        const normalized = normalizeId(value)
        if (normalized && isOrganizationAllowedByScope(scope, normalized)) {
          candidateOrgIds.add(normalized)
        }
      }
      if (Array.isArray(scope.filterIds)) {
        for (const id of scope.filterIds) pushIfAuthorized(id)
      }
      if (Array.isArray(scope.allowedIds)) {
        for (const id of scope.allowedIds) pushIfAuthorized(id)
      }
      if (candidateOrgIds.size === 0) {
        throw forbidden()
      }
      return Array.from(candidateOrgIds)
    }

    const singleOrgId =
      resolveSingleOrganizationIdOrDeny(scope, ctx.auth)
      ?? resolveActiveOrganizationId(ctx.auth)
    if (singleOrgId) {
      if (!isOrganizationAllowedByScope(scope, singleOrgId)) {
        throw forbidden()
      }
      return [singleOrgId]
    }
    return []
  }

  const fallbackOrgId =
    resolveSingleOrganizationIdOrDeny(null, ctx.auth)
    ?? resolveActiveOrganizationId(ctx.auth)
  return fallbackOrgId ? [fallbackOrgId] : []
}

function assertAuthorizedWriteContext(ctx: CrudCtx): void {
  if (!ctx.auth || !ctx.auth.tenantId) {
    throw new CrudHttpError(401, { error: 'Tenant context is required.' })
  }
  const scope = ctx.organizationScope
  if (scope?.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
}

function parseAuthorizedScopedWriteInput<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  raw: unknown,
  ctx: CrudCtx,
  translate: (key: string, fallback?: string) => string,
) {
  assertAuthorizedWriteContext(ctx)
  const rawRecord = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const hasExplicitOrganizationId =
    Object.prototype.hasOwnProperty.call(rawRecord, 'organizationId') && rawRecord.organizationId != null
  if (!hasExplicitOrganizationId) {
    resolveSingleOrganizationIdOrDeny(ctx.organizationScope, ctx.auth)
  }
  const parsed = parseScopedCommandInput(schema, rawRecord, ctx, translate)
  const organizationId = normalizeId((parsed as { organizationId?: unknown }).organizationId)
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: translate('sales.configuration.errors.organization_required', 'Organization context is required.'),
    })
  }
  ensureOrganizationScope(ctx, organizationId)
  return parsed
}

async function resolveDictionaryContext(ctx: CrudCtx): Promise<{ dictionaryId: string; organizationId: string }> {
  if (!ctx.auth || !ctx.auth.tenantId) {
    throw new CrudHttpError(401, { error: 'Tenant context is required.' })
  }
  const em = ctx.container.resolve('em') as EntityManager
  const tenantId: string = ctx.auth.tenantId
  const candidateOrgIds = resolveAuthorizedDictionaryOrgIds(ctx)
  if (candidateOrgIds.length === 0) {
    throw new CrudHttpError(400, { error: 'Organization context is required.' })
  }

  const matches = await em.find(Dictionary, {
    tenantId,
    key: definition.key,
    organizationId: { $in: candidateOrgIds },
    deletedAt: null,
  })
  if (matches.length > 0) {
    const byOrg = new Map<string, Dictionary>()
    for (const dictionary of matches) {
      if (dictionary.organizationId && !byOrg.has(dictionary.organizationId)) {
        byOrg.set(dictionary.organizationId, dictionary)
      }
    }
    for (const orgId of candidateOrgIds) {
      const dictionary = byOrg.get(orgId)
      if (dictionary) {
        return { dictionaryId: dictionary.id, organizationId: orgId }
      }
    }
  }

  const primaryOrgId = candidateOrgIds[0]
  const dictionary = await ensureSalesDictionary({
    em,
    tenantId,
    organizationId: primaryOrgId,
    kind,
  })
  return { dictionaryId: dictionary.id, organizationId: primaryOrgId }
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
  indexer: { entityType: E.dictionaries.dictionary_entry },
  list: {
    schema: listSchema,
    entityId: E.dictionaries.dictionary_entry,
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
      const searchFilter = buildFieldSearchFilter(query.search, [F.value, F.label])
      if (searchFilter) Object.assign(filters, searchFilter)
      return filters
    },
    transformItem: (item: any) => ({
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
        return parseAuthorizedScopedWriteInput(statusDictionaryCreateSchema, raw, ctx, translate)
      },
      response: ({ result }) => ({ id: result?.entryId ?? null }),
      status: 201,
    },
    update: {
      commandId: `${definition.commandPrefix}.update`,
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        return parseAuthorizedScopedWriteInput(statusDictionaryUpdateSchema, raw, ctx, translate)
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: `${definition.commandPrefix}.delete`,
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        assertAuthorizedWriteContext(ctx)
        const { translate } = await resolveTranslations()
        const id = resolveCrudRecordId(parsed, ctx, translate)
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const { GET, POST, PUT, DELETE } = crud

export const openApi = createSalesCrudOpenApi({
  resourceName: 'Sales adjustment kind',
  querySchema: listSchema,
  listResponseSchema: dictionaryListResponseSchema,
  create: {
    schema: rawBodySchema,
    responseSchema: z.object({ id: z.string().uuid().nullable() }),
    description: 'Creates an adjustment kind.',
  },
  update: {
    schema: rawBodySchema,
    responseSchema: defaultDeleteRequestSchema,
    description: 'Updates an adjustment kind.',
  },
  del: {
    schema: rawBodySchema,
    responseSchema: defaultDeleteRequestSchema,
    description: 'Deletes an adjustment kind.',
  },
})
