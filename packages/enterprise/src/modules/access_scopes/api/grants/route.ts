import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { systemAccessSubject } from '@open-mercato/shared/lib/access'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { QueryEngine, Where } from '@open-mercato/shared/lib/query/types'
import {
  createCrudOpenApiFactory,
  defaultOkResponseSchema,
} from '@open-mercato/shared/lib/openapi/crud'
import { DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { AccessScopeGrant } from '../../data/entities'
import {
  ACCESS_SCOPE_ALL,
  accessScopeGrantCreateSchema,
  accessScopeGrantListQuerySchema,
  accessScopeGrantUpdateSchema,
} from '../../data/validators'
import { accessScopeGrantCrudEvents, snapshotGrant, type AccessScopeGrantSnapshot } from '../../commands/grants'
import { resolveAccessScopeDimension } from '../../services/dimensionCatalog'

const manageFeatures = ['access_scopes.grants.manage', 'auth.users.edit']

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.grants.view'] },
  POST: { requireAuth: true, requireFeatures: manageFeatures },
  PUT: { requireAuth: true, requireFeatures: manageFeatures },
  DELETE: { requireAuth: true, requireFeatures: manageFeatures },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()

function readDeleteId(parsed: unknown, request: Request | undefined): string | null {
  const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  const body = record.body && typeof record.body === 'object' ? record.body as Record<string, unknown> : {}
  const query = record.query && typeof record.query === 'object' ? record.query as Record<string, unknown> : {}
  const candidate = record.id ?? body.id ?? query.id ?? (request ? new URL(request.url).searchParams.get('id') : null)
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null
}

const crud = makeCrudRoute<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: AccessScopeGrant,
    idField: 'id',
    orgField: null,
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  events: accessScopeGrantCrudEvents,
  actions: {
    create: {
      commandId: 'access_scopes.grants.create',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => accessScopeGrantCreateSchema.parse(raw ?? {}),
      response: ({ result }) => ({ id: result.id, updatedAt: result.updatedAt }),
      status: 201,
    },
    update: {
      commandId: 'access_scopes.grants.update',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => accessScopeGrantUpdateSchema.parse(raw ?? {}),
      response: ({ result }) => ({ ok: true, updatedAt: result.updatedAt }),
    },
    delete: {
      commandId: 'access_scopes.grants.delete',
      mapInput: async ({ parsed, ctx }) => {
        const id = readDeleteId(parsed, ctx.request)
        if (!id) {
          const { translate } = await resolveTranslations()
          throw badRequest(translate('access_scopes.errors.grantIdRequired', 'Grant id is required.'))
        }
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const { POST, PUT, DELETE } = crud

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

function readLabelText(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

async function resolveGrantRestrictionLabels(
  container: RequestContainer,
  em: EntityManager,
  tenantId: string,
  items: readonly AccessScopeGrantSnapshot[],
  translate: (key: string, fallback: string) => string,
): Promise<{
  dimensionLabels: Record<string, string>
  restrictionValueLabels: Record<string, Record<string, string>>
}> {
  const valuesByCode = new Map<string, Set<string>>()
  for (const item of items) {
    for (const [code, values] of Object.entries(item.restrictions ?? {})) {
      const bucket = valuesByCode.get(code) ?? new Set<string>()
      for (const value of values) {
        if (value && value !== ACCESS_SCOPE_ALL) bucket.add(value)
      }
      valuesByCode.set(code, bucket)
    }
  }
  const dimensionLabels: Record<string, string> = {}
  const restrictionValueLabels: Record<string, Record<string, string>> = {}
  if (valuesByCode.size === 0) return { dimensionLabels, restrictionValueLabels }

  const queryEngine = tryResolve<QueryEngine>(container, 'queryEngine')
  for (const [code, valueSet] of valuesByCode) {
    const dimension = await resolveAccessScopeDimension(em, tenantId, code)
    if (!dimension) continue
    dimensionLabels[code] = dimension.origin === 'declared'
      ? translate(dimension.declared.labelKey, code)
      : dimension.custom.label
    const values = Array.from(valueSet)
    if (values.length === 0) continue

    const labelMap: Record<string, string> = {}
    if (dimension.origin === 'declared') {
      const source = dimension.declared.valueSource
      if (source.kind === 'static') {
        for (const entry of source.values) {
          if (valueSet.has(entry.value)) {
            labelMap[entry.value] = translate(entry.labelKey, entry.value)
          }
        }
      } else if (queryEngine) {
        try {
          const valueField = source.valueField ?? 'id'
          const result = await queryEngine.query<Record<string, unknown>>(source.entityId, {
            tenantId,
            fields: Array.from(new Set([valueField, source.labelField])),
            filters: { [valueField]: { $in: values } } as Where<Record<string, unknown>>,
            page: { page: 1, pageSize: Math.max(values.length, 1) },
            accessSubject: systemAccessSubject(tenantId, 'access_scopes.grants.label_enrichment'),
          })
          for (const row of result.items) {
            const key = readLabelText(row[valueField])
            if (key) labelMap[key] = readLabelText(row[source.labelField]) || key
          }
        } catch {
          // Best-effort enrichment for entity-backed labels.
        }
      }
    } else if (dimension.custom.valueSource === 'dictionary' && dimension.custom.dictionaryId) {
      const entries = await findWithDecryption(
        em,
        DictionaryEntry,
        {
          tenantId,
          dictionary: dimension.custom.dictionaryId,
          deletedAt: null,
          value: { $in: values },
        } as FilterQuery<DictionaryEntry>,
        { limit: values.length },
        { tenantId, organizationId: null },
      )
      for (const entry of Array.isArray(entries) ? entries : []) {
        labelMap[entry.value] = entry.label || entry.value
      }
    } else {
      for (const value of values) labelMap[value] = value
    }

    if (Object.keys(labelMap).length > 0) {
      restrictionValueLabels[code] = labelMap
    }
  }
  return { dimensionLabels, restrictionValueLabels }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const url = new URL(req.url)
  const parsed = accessScopeGrantListQuerySchema.safeParse({
    subjectKind: url.searchParams.get('subjectKind') ?? undefined,
    subjectId: url.searchParams.get('subjectId') ?? undefined,
    roleId: url.searchParams.get('roleId') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: translate('access_scopes.errors.invalidQuery', 'Invalid grant query.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  const grants = await em.find(
    AccessScopeGrant,
    {
      tenantId: auth.tenantId,
      subjectKind: parsed.data.subjectKind,
      subjectId: parsed.data.subjectId,
      ...(parsed.data.roleId ? { roleId: parsed.data.roleId } : {}),
      deletedAt: null,
    },
    { orderBy: { createdAt: 'asc', id: 'asc' } },
  )
  const items = grants.map(snapshotGrant)
  const { dimensionLabels, restrictionValueLabels } = await resolveGrantRestrictionLabels(
    container,
    em,
    auth.tenantId,
    items,
    translate,
  )
  return NextResponse.json({ items, dimensionLabels, restrictionValueLabels })
}

const grantItemSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  subjectKind: z.enum(['role_assignment', 'role', 'user']),
  subjectId: z.string().uuid(),
  roleId: z.string().uuid().nullable(),
  featurePatterns: z.array(z.string()).nullable(),
  organizationIds: z.array(z.string()).nullable(),
  includeDescendants: z.boolean(),
  replacesGeneral: z.boolean(),
  restrictions: z.record(z.string(), z.array(z.string())),
  source: z.enum(['manual', 'sso', 'integration']),
  note: z.string().nullable(),
  updatedAt: z.string(),
})

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeGrant',
  pluralName: 'AccessScopeGrants',
  description: 'Returns the live access scope grants of one subject in the caller tenant: a role assignment (`subjectId` is the user, `roleId` the role), a role or a user.',
  querySchema: accessScopeGrantListQuerySchema,
  listResponseSchema: z.object({
    items: z.array(grantItemSchema),
    dimensionLabels: z.record(z.string(), z.string()).optional(),
    restrictionValueLabels: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  }),
  create: {
    schema: accessScopeGrantCreateSchema,
    responseSchema: z.object({ id: z.string().uuid(), updatedAt: z.string() }),
    description: 'Creates an access scope grant. Rejected with 403 ACCESS_SCOPE_ESCALATION when the grant exceeds the caller own reach.',
  },
  update: {
    schema: accessScopeGrantUpdateSchema,
    responseSchema: z.object({ ok: z.literal(true), updatedAt: z.string() }),
    description: 'Updates an access scope grant (optimistic-locked on updatedAt). Rejected with 403 ACCESS_SCOPE_ESCALATION when the grant exceeds the caller own reach.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Soft-deletes an access scope grant identified by `id` (body or query string).',
  },
})
