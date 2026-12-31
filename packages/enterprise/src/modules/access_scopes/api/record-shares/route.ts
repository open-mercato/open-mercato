import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildAccessSubject, createRecordReadGuard } from '@open-mercato/shared/lib/access'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createCrudOpenApiFactory } from '@open-mercato/shared/lib/openapi/crud'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  accessScopeRecordShareAccessSchema,
  accessScopeRecordShareCreateSchema,
  accessScopeRecordShareDeleteSchema,
  accessScopeRecordShareGranteeKindSchema,
  accessScopeRecordShareListQuerySchema,
  accessScopeRecordShareListResponseSchema,
  accessScopeRecordShareUpdateSchema,
} from '../../data/validators'
import {
  ACCESS_SCOPE_SHARE_ERROR_CODES,
  createRecordShareEnvironment,
  listRecordShares,
  RECORD_SHARES_MANAGE_FEATURE,
  RECORD_SHARES_SHARE_FEATURE,
  RECORD_SHARES_VIEW_FEATURE,
  sharingBindingOf,
  type RecordShareListFilter,
} from '../../services/recordShares'
import { createGranteeDirectoryDeps, listShareGrantees } from '../../services/recordShareGrantees'
import type { AccessScopeRecordShareItem } from '../../data/validators'
import { ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND, type RecordShareChangeResult } from '../../commands/recordShares'
import { getAccessScopeEntityBindings } from '../../lib/registry'
import type { OrganizationScope } from '../../lib/resolution'
import type { ReadableRecordFilter, ReadableRowKey } from '../../services/readableListing'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [RECORD_SHARES_VIEW_FEATURE] },
  POST: { requireAuth: true, requireFeatures: [RECORD_SHARES_SHARE_FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [RECORD_SHARES_SHARE_FEATURE] },
  DELETE: { requireAuth: true, requireFeatures: [RECORD_SHARES_VIEW_FEATURE] },
}

type RouteAuth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

type ShareCommandId =
  | 'access_scopes.record_shares.create'
  | 'access_scopes.record_shares.update'
  | 'access_scopes.record_shares.delete'

async function errorResponse(status: number, key: string, fallback: string, extra: Record<string, unknown> = {}): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate(key, fallback), ...extra }, { status })
}

async function invalidInput(issues: z.ZodIssue[]): Promise<NextResponse> {
  return errorResponse(400, 'access_scopes.errors.invalidRecordShare', 'Invalid record share.', {
    issues: issues.map((issue) => ({ path: issue.path, message: issue.message })),
  })
}

type OrganizationScopeRbac = {
  resolveFeatureOrganizationScope?: (
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ organizations: OrganizationScope }>
}

async function resolveFeatureOrganizations(
  container: RequestContainer,
  auth: RouteAuth,
  features: readonly string[],
): Promise<OrganizationScope> {
  const rbac = tryResolve<OrganizationScopeRbac>(container, 'rbacService')
  if (typeof rbac?.resolveFeatureOrganizationScope !== 'function') return null
  const resolved = await rbac.resolveFeatureOrganizationScope(auth.sub, features, { tenantId: auth.tenantId ?? null })
  return resolved.organizations
}

function readableRecordFilter(
  container: RequestContainer,
  auth: RouteAuth,
  extraFeatures: readonly string[],
): ReadableRecordFilter {
  const orgScopeCache = new Map<string, OrganizationScope>()
  return async (entityId: string, recordIds: readonly string[], rows?: readonly ReadableRowKey[]) => {
    const binding = getAccessScopeEntityBindings(entityId)?.relationship
    if (!binding) return []
    const readFeature = binding.recordFeatures?.read
    const scopeFeatures = Array.from(new Set([...(readFeature ? [readFeature] : []), ...extraFeatures]))
    let allowedOrgs = orgScopeCache.get(entityId)
    if (allowedOrgs === undefined) {
      allowedOrgs = await resolveFeatureOrganizations(container, auth, scopeFeatures)
      orgScopeCache.set(entityId, allowedOrgs)
    }
    if (allowedOrgs !== null && allowedOrgs.length === 0) return []
    let candidateIds = [...recordIds]
    if (allowedOrgs !== null && rows) {
      const allowedSet = new Set(allowedOrgs)
      const orgAllowedIds = new Set<string>()
      for (const row of rows) {
        if (row.organizationId && allowedSet.has(row.organizationId)) orgAllowedIds.add(row.recordId)
      }
      candidateIds = candidateIds.filter((id) => orgAllowedIds.has(id))
      if (candidateIds.length === 0) return []
    }
    const guard = createRecordReadGuard(container, buildAccessSubject({
      auth,
      requiredFeatures: readFeature ? [readFeature] : [],
      effectiveOrganizationId: null,
    }))
    if (!guard.isActive) return candidateIds
    return guard.filterIds(entityId, candidateIds)
  }
}

async function enrichShareGranteeLabels(
  container: RequestContainer,
  auth: RouteAuth,
  req: Request,
  items: readonly AccessScopeRecordShareItem[],
): Promise<AccessScopeRecordShareItem[]> {
  if (items.length === 0) return []
  const tenantId = auth.tenantId
  if (!tenantId) return items.map((item) => ({ ...item, granteeLabel: null }))
  const byKind: Record<'user' | 'team' | 'role', string[]> = { user: [], team: [], role: [] }
  for (const item of items) {
    const list = byKind[item.granteeKind]
    if (!list.includes(item.granteeId)) list.push(item.granteeId)
  }
  const labels = new Map<string, string>()
  try {
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req, tenantId })
    if (scope.selectionRejected) {
      return items.map((item) => ({ ...item, granteeLabel: null }))
    }
    const organizationIds = Array.isArray(scope.filterIds) ? scope.filterIds : null
    const deps = createGranteeDirectoryDeps(container)
    for (const kind of ['user', 'team', 'role'] as const) {
      const ids = byKind[kind]
      if (ids.length === 0) continue
      const resolved = await listShareGrantees(
        deps,
        { tenantId, organizationIds, omitEmailFallback: true },
        { kind, ids, pageSize: ids.length },
      )
      for (const entry of resolved) {
        if (entry.label) labels.set(`${kind}:${entry.id}`, entry.label)
      }
    }
  } catch {
    // Label enrichment is best-effort; items still carry granteeId fallback.
  }
  return items.map((item) => ({
    ...item,
    granteeLabel: labels.get(`${item.granteeKind}:${item.granteeId}`) ?? null,
  }))
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return errorResponse(400, 'access_scopes.errors.tenantRequired', 'Tenant context is required.')
  const url = new URL(req.url)
  const query = accessScopeRecordShareListQuerySchema.safeParse({
    entityId: url.searchParams.get('entityId') ?? undefined,
    recordId: url.searchParams.get('recordId') ?? undefined,
    granteeKind: url.searchParams.get('granteeKind') ?? undefined,
    granteeId: url.searchParams.get('granteeId') ?? undefined,
    sharedWithMe: url.searchParams.get('sharedWithMe') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!query.success) return invalidInput(query.error.issues)
  const container = await createRequestContainer()
  const env = createRecordShareEnvironment(container, auth)
  let filter: RecordShareListFilter
  let listExtraFeatures: string[] = [RECORD_SHARES_VIEW_FEATURE]
  if (query.data.recordId && query.data.entityId) {
    const binding = sharingBindingOf(query.data.entityId)
    if (!binding) {
      return errorResponse(400, 'access_scopes.errors.shareUnsupported', 'This record type does not support sharing.', {
        code: ACCESS_SCOPE_SHARE_ERROR_CODES.unsupported,
      })
    }
    const record = await env.loadRecord(query.data.entityId, query.data.recordId, auth.tenantId)
    const readFeature = binding.recordFeatures?.read
    const visible = record !== null
      && (!readFeature || await env.hasFeatures([readFeature], record.organizationId))
      && await env.canRead(query.data.entityId, query.data.recordId, readFeature ? [readFeature] : [])
    if (!visible) return errorResponse(404, 'access_scopes.errors.recordNotFound', 'Record not found.')
    if (!(await env.hasFeatures([RECORD_SHARES_VIEW_FEATURE], record.organizationId))) {
      return errorResponse(403, 'access_scopes.errors.shareListDenied', 'You cannot view shares of other users, teams or roles.', {
        code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied,
      })
    }
    filter = { kind: 'record', entityId: query.data.entityId, recordId: query.data.recordId }
  } else {
    const callerUserId = await env.resolveCallerUserId()
    if (!callerUserId) {
      return errorResponse(403, 'access_scopes.errors.shareListDenied', 'You cannot view shares of other users, teams or roles.', {
        code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied,
      })
    }
    if (query.data.sharedWithMe) {
      const allowedOrganizationIds = await resolveFeatureOrganizations(container, auth, [RECORD_SHARES_VIEW_FEATURE])
      filter = {
        kind: 'grantees',
        grantees: await env.callerGrantees(callerUserId, auth.tenantId),
        entityId: query.data.entityId,
        allowedOrganizationIds,
      }
    } else {
      const granteeKind = query.data.granteeKind
      const granteeId = query.data.granteeId
      if (!granteeKind || !granteeId) return invalidInput([])
      const self = granteeKind === 'user' && granteeId === callerUserId
      if (!self) {
        listExtraFeatures = [RECORD_SHARES_VIEW_FEATURE, RECORD_SHARES_MANAGE_FEATURE]
        const allowedOrganizationIds = await resolveFeatureOrganizations(container, auth, listExtraFeatures)
        if ((allowedOrganizationIds !== null && allowedOrganizationIds.length === 0)
          || !(await env.hasFeatures([RECORD_SHARES_MANAGE_FEATURE], null, { anyOrganization: true }))) {
          return errorResponse(403, 'access_scopes.errors.shareListDenied', 'You cannot view shares of other users, teams or roles.', {
            code: ACCESS_SCOPE_SHARE_ERROR_CODES.denied,
          })
        }
        filter = {
          kind: 'grantees',
          grantees: [{ granteeKind, granteeId }],
          entityId: query.data.entityId,
          allowedOrganizationIds,
        }
      } else {
        const allowedOrganizationIds = await resolveFeatureOrganizations(container, auth, [RECORD_SHARES_VIEW_FEATURE])
        filter = {
          kind: 'grantees',
          grantees: [{ granteeKind, granteeId }],
          entityId: query.data.entityId,
          allowedOrganizationIds,
        }
      }
    }
  }
  const em = container.resolve<EntityManager>('em').fork()
  const filterReadable = filter.kind === 'record' ? undefined : readableRecordFilter(container, auth, listExtraFeatures)
  const { items, total } = await listRecordShares(em, auth.tenantId, filter, query.data, filterReadable)
  const enrichedItems = await enrichShareGranteeLabels(container, auth, req, items)
  return NextResponse.json({
    items: enrichedItems,
    total,
    page: query.data.page,
    pageSize: query.data.pageSize,
    totalPages: Math.max(1, Math.ceil(total / query.data.pageSize)),
  })
}

async function runShareCommand(
  req: Request,
  auth: RouteAuth,
  commandId: ShareCommandId,
  operation: 'create' | 'update' | 'delete',
  resourceId: string | null,
  input: Record<string, unknown>,
  reparse: (value: unknown) => Record<string, unknown>,
  status: number,
): Promise<Response> {
  const container = await createRequestContainer()
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status, headers: error.headers })
    throw error
  }
  const guard = await runRouteMutationGuards({
    container,
    req,
    auth: { userId: auth.sub, tenantId: auth.tenantId ?? '', organizationId },
    input: {
      resourceKind: ACCESS_SCOPE_RECORD_SHARE_RESOURCE_KIND,
      resourceId,
      operation,
      mutationPayload: input,
    },
  })
  if (!guard.ok) return guard.response
  const commandInput = reparse({ ...input, ...(guard.modifiedPayload ?? {}) })
  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<typeof commandInput, RecordShareChangeResult>(commandId, {
      input: commandInput,
      ctx: {
        container,
        auth,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
        request: req,
      },
    })
    await guard.runAfterSuccess(result.id)
    return NextResponse.json({ ok: true, ...result }, { status: result.changed ? status : 200 })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    throw error
  }
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return errorResponse(400, 'access_scopes.errors.tenantRequired', 'Tenant context is required.')
  const parsed = accessScopeRecordShareCreateSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return invalidInput(parsed.error.issues)
  return runShareCommand(
    req,
    auth,
    'access_scopes.record_shares.create',
    'create',
    null,
    parsed.data,
    (value) => accessScopeRecordShareCreateSchema.parse(value),
    201,
  )
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return errorResponse(400, 'access_scopes.errors.tenantRequired', 'Tenant context is required.')
  const parsed = accessScopeRecordShareUpdateSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return invalidInput(parsed.error.issues)
  return runShareCommand(
    req,
    auth,
    'access_scopes.record_shares.update',
    'update',
    parsed.data.id,
    parsed.data,
    (value) => accessScopeRecordShareUpdateSchema.parse(value),
    200,
  )
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return errorResponse(400, 'access_scopes.errors.tenantRequired', 'Tenant context is required.')
  const url = new URL(req.url)
  const body = await readJsonSafe<Record<string, unknown>>(req, {})
  const source = body && typeof body === 'object' ? body : {}
  const parsed = accessScopeRecordShareDeleteSchema.safeParse({
    ...source,
    id: source.id ?? url.searchParams.get('id') ?? undefined,
    updatedAt: source.updatedAt ?? url.searchParams.get('updatedAt') ?? undefined,
  })
  if (!parsed.success) return invalidInput(parsed.error.issues)
  return runShareCommand(
    req,
    auth,
    'access_scopes.record_shares.delete',
    'delete',
    parsed.data.id,
    parsed.data,
    (value) => accessScopeRecordShareDeleteSchema.parse(value),
    200,
  )
}

const changeResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().uuid(),
  entityId: z.string(),
  recordId: z.string().uuid(),
  granteeKind: accessScopeRecordShareGranteeKindSchema,
  granteeId: z.string().uuid(),
  access: accessScopeRecordShareAccessSchema,
  updatedAt: z.string(),
  changed: z.boolean(),
  effective: z.boolean(),
})

const shareErrors = [
  { status: 400, description: 'ACCESS_SCOPE_SHARE_UNSUPPORTED: the record type has no relationship binding with sharing enabled.' },
  { status: 403, description: 'ACCESS_SCOPE_SHARE_DENIED (only the record owner, a holder of the write broad grant or of access_scopes.record_shares.manage can share; revoking is also open to the sharer and to a user grantee) or ACCESS_SCOPE_ESCALATION (an edit share needs the sharer to be able to edit the record).' },
  { status: 404, description: 'The record, grantee or share does not exist or is outside your read scope.' },
  { status: 409, description: 'ACCESS_SCOPE_SHARE_EXISTS: the grantee already holds a share on the record at another level (change it with PUT), or the share changed since it was read (optimistic lock).' },
]

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeRecordShare',
  pluralName: 'AccessScopeRecordShares',
  description: 'Record shares give one user, team or role read or edit reach on one record. A share only joins the relationship rules (own, team, subordinates): the grantee still needs the feature in the record company and still passes restrictions. Shares never grant delete. On record types whose read rule is open a share is stored but has no effect (effective=false). List by record (entityId, recordId), by grantee (granteeKind, granteeId; other grantees need access_scopes.record_shares.manage) or sharedWithMe=true (shares to the caller, the caller teams and roles).',
  querySchema: accessScopeRecordShareListQuerySchema,
  listResponseSchema: accessScopeRecordShareListResponseSchema,
  create: {
    schema: accessScopeRecordShareCreateSchema,
    responseSchema: changeResponseSchema,
    status: 201,
    description: 'Shares a record. An identical live share answers 200 with changed=false. A user grantee is notified.',
    errors: shareErrors,
  },
  update: {
    schema: accessScopeRecordShareUpdateSchema,
    responseSchema: changeResponseSchema,
    description: 'Changes the access level of a share. Optimistic-locked on updatedAt; a stale update answers 409.',
    errors: shareErrors,
  },
  del: {
    schema: accessScopeRecordShareDeleteSchema,
    responseSchema: changeResponseSchema,
    description: 'Revokes a share (id in the body or query). The row is kept with deleted_at set. Optimistic-locked on updatedAt; a stale delete answers 409.',
    errors: shareErrors,
  },
})
