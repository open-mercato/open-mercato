import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildAccessSubject, createRecordReadGuard } from '@open-mercato/shared/lib/access'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createCrudOpenApiFactory } from '@open-mercato/shared/lib/openapi/crud'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  accessScopeRecordAssignmentCreateSchema,
  accessScopeRecordAssignmentDeleteSchema,
  accessScopeRecordAssignmentListQuerySchema,
  accessScopeRecordAssignmentListResponseSchema,
  accessScopeRecordAssignmentRelationSchema,
} from '../../data/validators'
import {
  assignmentBindingOf,
  createRecordAssignmentEnvironment,
  listRecordAssignments,
  RECORD_ASSIGNMENTS_MANAGE_FEATURE,
} from '../../services/recordAssignments'
import {
  ACCESS_SCOPE_RECORD_ASSIGNMENT_RESOURCE_KIND,
  type RecordAssignmentChangeResult,
} from '../../commands/recordAssignments'
import { getAccessScopeEntityBindings } from '../../lib/registry'
import type { OrganizationScope } from '../../lib/resolution'
import type { ReadableRecordFilter, ReadableRowKey } from '../../services/readableListing'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

export const metadata = {
  GET: { requireAuth: true },
  POST: { requireAuth: true },
  DELETE: { requireAuth: true },
}

type RouteAuth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

async function errorResponse(status: number, key: string, fallback: string, extra: Record<string, unknown> = {}): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate(key, fallback), ...extra }, { status })
}

async function invalidInput(issues: z.ZodIssue[]): Promise<NextResponse> {
  return errorResponse(400, 'access_scopes.errors.invalidRecordAssignment', 'Invalid record assignment.', {
    issues: issues.map((issue) => ({ path: issue.path, message: issue.message })),
  })
}

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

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

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return errorResponse(400, 'access_scopes.errors.tenantRequired', 'Tenant context is required.')
  const url = new URL(req.url)
  const query = accessScopeRecordAssignmentListQuerySchema.safeParse({
    entityId: url.searchParams.get('entityId') ?? undefined,
    recordId: url.searchParams.get('recordId') ?? undefined,
    userId: url.searchParams.get('userId') ?? undefined,
    relation: url.searchParams.get('relation') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!query.success) return invalidInput(query.error.issues)
  const container = await createRequestContainer()
  const env = createRecordAssignmentEnvironment(container, auth)
  let allowedOrganizationIds: OrganizationScope = null
  let listExtraFeatures: string[] = []
  if (query.data.recordId && query.data.entityId) {
    const binding = assignmentBindingOf(query.data.entityId)
    if (!binding) {
      return errorResponse(400, 'access_scopes.errors.assignmentUnsupported', 'This record type does not support assignments.', {
        code: 'ACCESS_SCOPE_ASSIGNMENT_UNSUPPORTED',
      })
    }
    const record = await env.loadRecord(query.data.entityId, query.data.recordId, auth.tenantId)
    const readFeature = binding.recordFeatures?.read
    const visible = record !== null
      && (!readFeature || await env.hasFeatures([readFeature], record.organizationId))
      && await env.canRead(query.data.entityId, query.data.recordId, readFeature ? [readFeature] : [])
    if (!visible) return errorResponse(404, 'access_scopes.errors.recordNotFound', 'Record not found.')
  } else {
    const callerUserId = await env.resolveCallerUserId()
    const isAdminMode = query.data.userId !== callerUserId
    if (isAdminMode) {
      listExtraFeatures = [RECORD_ASSIGNMENTS_MANAGE_FEATURE]
      allowedOrganizationIds = await resolveFeatureOrganizations(container, auth, listExtraFeatures)
      if ((allowedOrganizationIds !== null && allowedOrganizationIds.length === 0)
        || !(await env.hasFeatures([RECORD_ASSIGNMENTS_MANAGE_FEATURE], null, { anyOrganization: true }))) {
        return errorResponse(403, 'access_scopes.errors.assignmentListDenied', 'You cannot view assignments of other users.', {
          code: 'ACCESS_SCOPE_ASSIGNMENT_DENIED',
        })
      }
    } else {
      allowedOrganizationIds = await resolveFeatureOrganizations(container, auth, [])
    }
  }
  const em = container.resolve<EntityManager>('em').fork()
  const filterReadable = query.data.recordId ? undefined : readableRecordFilter(container, auth, listExtraFeatures)
  const { items, total } = await listRecordAssignments(em, auth.tenantId, { ...query.data, allowedOrganizationIds }, filterReadable)
  return NextResponse.json({
    items,
    total,
    page: query.data.page,
    pageSize: query.data.pageSize,
    totalPages: Math.max(1, Math.ceil(total / query.data.pageSize)),
  })
}

async function runAssignmentCommand(
  req: Request,
  auth: RouteAuth,
  commandId: 'access_scopes.record_assignments.create' | 'access_scopes.record_assignments.delete',
  operation: 'create' | 'delete',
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
      resourceKind: ACCESS_SCOPE_RECORD_ASSIGNMENT_RESOURCE_KIND,
      resourceId,
      operation,
      mutationPayload: input,
    },
  })
  if (!guard.ok) return guard.response
  const commandInput = reparse({ ...input, ...(guard.modifiedPayload ?? {}) })
  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<typeof commandInput, RecordAssignmentChangeResult>(commandId, {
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
  const parsed = accessScopeRecordAssignmentCreateSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return invalidInput(parsed.error.issues)
  return runAssignmentCommand(
    req,
    auth,
    'access_scopes.record_assignments.create',
    'create',
    null,
    parsed.data,
    (value) => accessScopeRecordAssignmentCreateSchema.parse(value),
    201,
  )
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return errorResponse(400, 'access_scopes.errors.tenantRequired', 'Tenant context is required.')
  const url = new URL(req.url)
  const body = await readJsonSafe<Record<string, unknown>>(req, {})
  const source = body && typeof body === 'object' ? body : {}
  const parsed = accessScopeRecordAssignmentDeleteSchema.safeParse({
    ...source,
    id: source.id ?? url.searchParams.get('id') ?? undefined,
    updatedAt: source.updatedAt ?? url.searchParams.get('updatedAt') ?? undefined,
  })
  if (!parsed.success) return invalidInput(parsed.error.issues)
  return runAssignmentCommand(
    req,
    auth,
    'access_scopes.record_assignments.delete',
    'delete',
    parsed.data.id,
    parsed.data,
    (value) => accessScopeRecordAssignmentDeleteSchema.parse(value),
    200,
  )
}

const changeResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().uuid(),
  entityId: z.string(),
  recordId: z.string().uuid(),
  userId: z.string().uuid().nullable(),
  teamId: z.string().uuid().nullable(),
  relation: accessScopeRecordAssignmentRelationSchema,
  updatedAt: z.string(),
  changed: z.boolean(),
  displacedIds: z.array(z.string().uuid()),
  revokedShareIds: z.array(z.string().uuid()).optional(),
})

const assignmentErrors = [
  { status: 400, description: 'ACCESS_SCOPE_ASSIGNMENT_UNSUPPORTED: the record type has no relationship binding that uses assignments.' },
  { status: 403, description: 'ACCESS_SCOPE_ASSIGNMENT_DENIED (assigning other users needs access_scopes.record_assignments.manage), ACCESS_SCOPE_REASSIGN_DENIED (taking a record from another user needs access_scopes.record_assignments.reassign or the write broad grant) or ACCESS_SCOPE_WRITE_DENIED.' },
  { status: 404, description: 'The record, user or assignment does not exist or is outside your read scope.' },
]

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeRecordAssignment',
  pluralName: 'AccessScopeRecordAssignments',
  description: 'Owner and assignee assignments for record types whose relationship binding uses the assignments source. Self-assignment needs only read access to the record (and write access unless the record is unassigned); assigning others needs access_scopes.record_assignments.manage; displacing another user needs access_scopes.record_assignments.reassign or the write broad grant. The assignee is notified.',
  querySchema: accessScopeRecordAssignmentListQuerySchema,
  listResponseSchema: accessScopeRecordAssignmentListResponseSchema,
  create: {
    schema: accessScopeRecordAssignmentCreateSchema,
    responseSchema: changeResponseSchema,
    status: 201,
    description: 'Assigns a user or team to a record. An owner assignment replaces the current owner. An identical live assignment answers 200 with changed=false.',
    errors: assignmentErrors,
  },
  del: {
    schema: accessScopeRecordAssignmentDeleteSchema,
    responseSchema: changeResponseSchema,
    description: 'Revokes an assignment (id in the body or query). Optimistic-locked on updatedAt; a stale delete answers 409.',
    errors: assignmentErrors,
  },
})
