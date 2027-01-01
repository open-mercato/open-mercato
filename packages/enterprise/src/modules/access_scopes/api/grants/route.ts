import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { isUuid } from '@open-mercato/shared/lib/crud/ids'
import { buildAccessSubject } from '@open-mercato/shared/lib/access'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { badRequest, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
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
import { resolveCallerDimensionReach } from '../../services/dimensionValues'
import type { GrantorReach } from '../../lib/antiEscalation'
import { assertActorCanModifySuperAdminUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  assertActorCanViewGrantSubject,
  buildGrantorReach,
  loadTenantOrganizations,
  resolveAccessScopeRbac,
} from '../../services/grantAdministration'

const logger = createLogger('access_scopes.grants')
const VIEW_FEATURE = 'access_scopes.grants.view'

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
  return isUuid(candidate) ? candidate : null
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
  auth: NonNullable<AuthContext>,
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
  const accessSubject = buildAccessSubject({ auth, requiredFeatures: [VIEW_FEATURE] }) ?? undefined
  let cachedReach: GrantorReach | null | undefined
  const loadCallerReach = async (): Promise<GrantorReach | null> => {
    if (cachedReach !== undefined) return cachedReach
    if (!auth.sub) {
      cachedReach = null
      return null
    }
    try {
      cachedReach = await buildGrantorReach({
        rbacService: resolveAccessScopeRbac(container),
        actorUserId: auth.sub,
        tenantId,
        features: [VIEW_FEATURE],
        organizations: await loadTenantOrganizations(em, tenantId),
      })
    } catch (error) {
      logger.warn('Failed to resolve caller reach for grant label enrichment', { err: error })
      reportTelemetryError(error, {
        module: 'access_scopes',
        code: 'access_scopes.grant_label_reach_failed',
      })
      cachedReach = null
    }
    return cachedReach
  }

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
      } else if (queryEngine && accessSubject) {
        try {
          const reach = await loadCallerReach()
          const caller = reach ? resolveCallerDimensionReach(reach, [VIEW_FEATURE], code) : null
          if (!caller || caller.organizationIds?.length === 0) continue
          if (!caller.reach.unrestricted && caller.reach.values.length === 0) continue
          const allowedSet = caller.reach.unrestricted ? null : new Set(caller.reach.values)
          const scopedValues = allowedSet ? values.filter((value) => allowedSet.has(value)) : values
          if (scopedValues.length === 0) continue
          const valueField = source.valueField ?? 'id'
          const result = await queryEngine.query<Record<string, unknown>>(source.entityId, {
            tenantId,
            ...(caller.organizationIds ? { organizationIds: caller.organizationIds } : {}),
            fields: Array.from(new Set([valueField, source.labelField])),
            filters: { [valueField]: { $in: scopedValues } } as Where<Record<string, unknown>>,
            page: { page: 1, pageSize: Math.max(scopedValues.length, 1) },
            accessSubject,
          })
          for (const row of result.items) {
            const key = readLabelText(row[valueField])
            if (key) labelMap[key] = readLabelText(row[source.labelField]) || key
          }
        } catch (error) {
          logger.warn('Failed to enrich grant restriction labels from entity source', {
            dimensionCode: code,
            entityId: source.entityId,
            err: error,
          })
          reportTelemetryError(error, {
            module: 'access_scopes',
            code: 'access_scopes.grant_label_enrichment_failed',
            attributes: { dimensionCode: code, sourceKind: 'entity' },
          })
        }
      }
    } else if (dimension.custom.valueSource === 'dictionary' && dimension.custom.dictionaryId) {
      try {
        const reach = await loadCallerReach()
        const caller = reach ? resolveCallerDimensionReach(reach, [VIEW_FEATURE], code) : null
        if (!caller || caller.organizationIds?.length === 0) continue
        if (!caller.reach.unrestricted && caller.reach.values.length === 0) continue
        const allowedSet = caller.reach.unrestricted ? null : new Set(caller.reach.values)
        const scopedValues = allowedSet ? values.filter((value) => allowedSet.has(value)) : values
        if (scopedValues.length === 0) continue
        const where: Record<string, unknown> = {
          tenantId,
          dictionary: dimension.custom.dictionaryId,
          value: { $in: scopedValues },
        }
        if (caller.organizationIds) where.organizationId = { $in: caller.organizationIds }
        const entries = await findWithDecryption(
          em,
          DictionaryEntry,
          where as FilterQuery<DictionaryEntry>,
          { limit: scopedValues.length },
          { tenantId, organizationId: null },
        )
        for (const entry of Array.isArray(entries) ? entries : []) {
          labelMap[entry.value] = entry.label || entry.value
        }
      } catch (error) {
        logger.warn('Failed to enrich grant restriction labels from dictionary source', {
          dimensionCode: code,
          dictionaryId: dimension.custom.dictionaryId,
          err: error,
        })
        reportTelemetryError(error, {
          module: 'access_scopes',
          code: 'access_scopes.grant_label_enrichment_failed',
          attributes: { dimensionCode: code, sourceKind: 'dictionary' },
        })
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
  const rbacService = resolveAccessScopeRbac(container)
  try {
    const { subjectKind, subjectId } = parsed.data
    await assertActorCanViewGrantSubject({
      em,
      rbacService,
      actorUserId: auth.sub,
      tenantId: auth.tenantId,
      target: subjectKind === 'role' ? { roleId: subjectId } : { userId: subjectId },
    })
    if (subjectKind !== 'role') {
      await assertActorCanModifySuperAdminUserTarget({
        em,
        rbacService: rbacService as RbacService,
        actorUserId: auth.sub,
        tenantId: auth.tenantId,
        targetUserId: subjectId,
      })
    }
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    throw error
  }
  const grants = await findWithDecryption(
    em,
    AccessScopeGrant,
    {
      tenantId: auth.tenantId,
      subjectKind: parsed.data.subjectKind,
      subjectId: parsed.data.subjectId,
      ...(parsed.data.roleId ? { roleId: parsed.data.roleId } : {}),
      deletedAt: null,
    },
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    { tenantId: auth.tenantId, organizationId: null },
  )
  const items = grants.map(snapshotGrant)
  const { dimensionLabels, restrictionValueLabels } = await resolveGrantRestrictionLabels(
    container,
    em,
    auth,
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
