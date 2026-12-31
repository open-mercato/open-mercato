import { NextResponse } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { RoleAcl, Role } from '@open-mercato/core/modules/auth/data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { publishAclChangeFromAuditLog } from '@open-mercato/core/modules/auth/lib/acl-audit-event'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  assertActorCanGrantAcl,
  assertActorCanModifySuperAdminRoleTarget,
  normalizeGrantFeatureList,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import { isAllOrganizationsSelection, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  getSelectedOrganizationFromRequest,
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  AUTH_ROLE_ACL_UPDATE_COMMAND_ID,
  type AclUpdateResult,
  type RoleAclUpdateInput,
} from '@open-mercato/core/modules/auth/commands/acl'

const getSchema = z.object({
  roleId: z.string().uuid(),
  tenantId: z.string().uuid().optional(),
})
const putSchema = z.object({
  roleId: z.string().uuid(),
  isSuperAdmin: z.boolean().optional(),
  features: z.array(z.string()).optional(),
  organizations: z.array(z.string()).nullable().optional(),
  tenantId: z.string().uuid().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['auth.acl.manage'] },
  // `honorsBodyTenantId`: the body's `tenantId` can target a tenant other than the actor's own
  // (superadmin-gated below) — the dispatcher's tenant-selection gate must fail closed on this
  // route when it cannot peek the body (issue #7877).
  PUT: { requireAuth: true, requireFeatures: ['auth.acl.manage'], honorsBodyTenantId: true },
}

const roleAclResponseSchema = z.object({
  isSuperAdmin: z.boolean(),
  features: z.array(z.string()),
  organizations: z.array(z.string()).nullable(),
  updatedAt: z.string().nullable(),
})

const roleAclUpdateResponseSchema = z.object({
  ok: z.literal(true),
  sanitized: z.boolean(),
  actionLogId: z.string().uuid().nullable(),
})

const roleAclErrorSchema = z.object({ error: z.string() })

function crudErrorResponse(err: { status: number; body: Record<string, unknown>; headers?: HeadersInit }) {
  return NextResponse.json(
    err.body,
    err.headers ? { status: err.status, headers: err.headers } : { status: err.status },
  )
}

type AuthenticatedActor = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
type AuthWithSuperAdminOverrides = AuthenticatedActor & {
  actorTenantId?: string | null
  actorOrgId?: string | null
}

function normalizeActorAuth(
  auth: AuthWithSuperAdminOverrides,
  isSuperAdmin: boolean,
): AuthenticatedActor {
  if (isSuperAdmin) return auth
  if (!isSuperAdminAuth(auth) && !('actorTenantId' in auth) && !('actorOrgId' in auth)) return auth
  const { actorTenantId, actorOrgId, ...rest } = auth
  return {
    ...rest,
    isSuperAdmin: false,
    ...('actorTenantId' in auth ? { tenantId: actorTenantId ?? null } : {}),
    ...('actorOrgId' in auth ? { orgId: actorOrgId ?? null } : {}),
  }
}

function isForeignTenantContext(params: {
  auth: AuthenticatedActor
  targetTenantId: string | null
  isSuperAdmin: boolean
}): boolean {
  const authTenantId = params.auth.tenantId ?? null
  if (params.targetTenantId !== authTenantId) return true
  if (!params.isSuperAdmin) return false
  // `applySuperAdminScope` sets `actorTenantId` on a tenant switch cookie and
  // only sets `actorOrgId` when an organization cookie was also supplied. A
  // tenant switch without an org cookie leaves `auth.orgId` pointing at the
  // superadmin's home tenant, so it must not be stamped onto the switched tenant.
  const actorHomeTenantId = 'actorTenantId' in params.auth
    ? ((params.auth as { actorTenantId?: string | null }).actorTenantId ?? null)
    : authTenantId
  const hasExplicitOrgOverride = 'actorOrgId' in params.auth
  return params.targetTenantId !== actorHomeTenantId && !hasExplicitOrgOverride
}

async function resolveActorOrganizationId(params: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: AuthenticatedActor
  request: Request
  isSuperAdmin: boolean
  targetTenantId?: string | null
}): Promise<{ ok: true; organizationId: string | null } | { ok: false; response: NextResponse }> {
  try {
    if (params.isSuperAdmin) {
      const selectedFromCookie = getSelectedOrganizationFromRequest(params.request)
      if (selectedFromCookie && isAllOrganizationsSelection(selectedFromCookie)) {
        return { ok: true, organizationId: null }
      }
      if (selectedFromCookie) {
        const scope = await resolveOrganizationScopeForRequest({
          container: params.container,
          auth: isSuperAdminAuth(params.auth) ? params.auth : { ...params.auth, isSuperAdmin: true },
          request: params.request,
          tenantId: params.targetTenantId ?? params.auth.tenantId ?? null,
        })
        if (scope.selectionRejected) {
          const { translate } = await resolveTranslations()
          const headers = params.request.method.toUpperCase() === 'GET'
            ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
            : undefined
          return {
            ok: false,
            response: NextResponse.json(
              {
                error: translate(
                  'directory.errors.organizationSelectionInvalid',
                  'Your selected organization is no longer available. Please re-select an organization and try again.',
                ),
                code: 'organization_selection_invalid',
              },
              headers ? { status: 422, headers } : { status: 422 },
            ),
          }
        }
        return { ok: true, organizationId: scope.selectedId }
      }
    }
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container: params.container,
      auth: params.auth,
      request: params.request,
      allowAllOrganizations: true,
    })
    return { ok: true, organizationId }
  } catch (err) {
    if (isCrudHttpError(err)) return { ok: false, response: crudErrorResponse(err) }
    throw err
  }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const parsed = getSchema.safeParse({
    roleId: url.searchParams.get('roleId'),
    tenantId: url.searchParams.get('tenantId') || undefined,
  })
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('errors.invalid_input', 'Invalid input') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const isSuperAdmin = await resolveIsSuperAdmin({ auth, container })
  const actorAuth = normalizeActorAuth(auth as AuthWithSuperAdminOverrides, isSuperAdmin)
  const em = container.resolve('em') as EntityManager
  const authTenantId = actorAuth.tenantId ?? null

  let authorizedOrganizationId: string | null = null
  if (!isSuperAdmin) {
    const resolved = await resolveActorOrganizationId({ container, auth: actorAuth, request: req, isSuperAdmin: false })
    if (!resolved.ok) return resolved.response
    authorizedOrganizationId = resolved.organizationId
  }

  const roleFilter: Record<string, unknown> = { id: parsed.data.roleId }
  if (!isSuperAdmin && authTenantId) {
    roleFilter.$or = [{ tenantId: authTenantId }, { tenantId: null }]
  }
  const role = await em.findOne(Role, roleFilter)
  if (!role) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const roleTenantId = role?.tenantId ? String(role.tenantId) : null

  let tenantScope = parsed.data.tenantId ?? roleTenantId ?? authTenantId ?? null
  if (parsed.data.tenantId && parsed.data.tenantId !== tenantScope) {
    if (isSuperAdmin || parsed.data.tenantId === authTenantId) tenantScope = parsed.data.tenantId
    else return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (!tenantScope && !isSuperAdmin) tenantScope = authTenantId ?? null
  if (!isSuperAdmin && tenantScope !== authTenantId) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const isForeignTenant = isForeignTenantContext({ auth: actorAuth, targetTenantId: tenantScope, isSuperAdmin })
  let actorOrgId: string | null = null
  if (!isForeignTenant) {
    if (isSuperAdmin) {
      const resolved = await resolveActorOrganizationId({
        container,
        auth: actorAuth,
        request: req,
        isSuperAdmin: true,
        targetTenantId: tenantScope,
      })
      if (!resolved.ok) return resolved.response
      actorOrgId = resolved.organizationId
    } else {
      actorOrgId = authorizedOrganizationId
    }
  }

  if (!isSuperAdmin && actorAuth.sub) {
    try {
      await assertActorCanModifySuperAdminRoleTarget({
        em,
        rbacService: container.resolve('rbacService') as RbacService,
        actorUserId: actorAuth.sub,
        tenantId: tenantScope,
        organizationId: actorOrgId,
        targetRoleId: parsed.data.roleId,
        actorIsSuperAdmin: false,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return crudErrorResponse(err)
      throw err
    }
  }

  const acl = tenantScope
    ? await em.findOne(RoleAcl, { role, tenantId: tenantScope, deletedAt: null })
    : null
  const response = acl
    ? {
        isSuperAdmin: !!acl.isSuperAdmin,
        features: Array.isArray(acl.featuresJson) ? acl.featuresJson : [],
        organizations: Array.isArray(acl.organizationsJson) ? acl.organizationsJson : null,
        updatedAt: acl.updatedAt instanceof Date ? acl.updatedAt.toISOString() : null,
      }
    : { isSuperAdmin: false, features: [], organizations: null, updatedAt: null }

  await logCrudAccess({
    container,
    auth: { ...actorAuth, orgId: actorOrgId },
    request: req,
    items: [{ id: parsed.data.roleId, ...response }],
    idField: 'id',
    resourceKind: 'auth.role_acl',
    organizationId: actorOrgId,
    tenantId: tenantScope,
    query: { roleId: parsed.data.roleId, tenantId: tenantScope },
    accessType: 'read:item',
  })

  return NextResponse.json(response)
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({}))
  const parsed = putSchema.safeParse(body)
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('errors.invalid_input', 'Invalid input') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const isSuperAdmin = await resolveIsSuperAdmin({ auth, container })
  const actorAuth = normalizeActorAuth(auth as AuthWithSuperAdminOverrides, isSuperAdmin)
  const rbacService = container.resolve('rbacService') as RbacService
  const authTenantId = actorAuth.tenantId ?? null

  let authorizedOrganizationId: string | null = null
  if (!isSuperAdmin) {
    const resolved = await resolveActorOrganizationId({ container, auth: actorAuth, request: req, isSuperAdmin: false })
    if (!resolved.ok) return resolved.response
    authorizedOrganizationId = resolved.organizationId
  }

  const putRoleFilter: Record<string, unknown> = { id: parsed.data.roleId }
  if (!isSuperAdmin && authTenantId) {
    putRoleFilter.$or = [{ tenantId: authTenantId }, { tenantId: null }]
  }
  const role = await em.findOne(Role, putRoleFilter)
  if (!role) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const roleTenantId = role?.tenantId ? String(role.tenantId) : null

  let targetTenantId = parsed.data.tenantId ?? roleTenantId ?? authTenantId ?? null
  if (parsed.data.tenantId && parsed.data.tenantId !== targetTenantId) {
    if (isSuperAdmin || parsed.data.tenantId === authTenantId) {
      targetTenantId = parsed.data.tenantId
    } else {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
  }
  if (!targetTenantId && !isSuperAdmin) targetTenantId = authTenantId ?? null
  if (!targetTenantId) return NextResponse.json({ error: 'Tenant required' }, { status: 400 })

  if (!isSuperAdmin && targetTenantId !== authTenantId) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const isForeignTenant = isForeignTenantContext({ auth: actorAuth, targetTenantId, isSuperAdmin })
  let actorOrgId: string | null = null
  if (!isForeignTenant) {
    if (isSuperAdmin) {
      const resolved = await resolveActorOrganizationId({
        container,
        auth: actorAuth,
        request: req,
        isSuperAdmin: true,
        targetTenantId,
      })
      if (!resolved.ok) return resolved.response
      actorOrgId = resolved.organizationId
    } else {
      actorOrgId = authorizedOrganizationId
    }
  }

  if (!isSuperAdmin && actorAuth.sub) {
    try {
      await assertActorCanModifySuperAdminRoleTarget({
        em,
        rbacService,
        actorUserId: actorAuth.sub,
        tenantId: targetTenantId,
        organizationId: actorOrgId,
        targetRoleId: parsed.data.roleId,
        actorIsSuperAdmin: false,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return crudErrorResponse(err)
      throw err
    }
  }

  const acl = await em.findOne(RoleAcl, { role, tenantId: targetTenantId, deletedAt: null })
  // Optimistic lock: refuse a stale ACL overwrite so two admins editing the same
  // role's features in parallel cannot silently clobber each other (#2055). The
  // check is strictly additive — when the client sends no expected-version header
  // it is a no-op. Skipped when the ACL row does not exist yet (first grant has
  // no prior version to conflict with).
  if (acl) {
    try {
      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: 'auth.role_acl',
        resourceId: acl.id,
        current: acl.updatedAt ?? null,
        request: req,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return crudErrorResponse(err)
      throw err
    }
  }

  const existingIsSuperAdmin = !!acl?.isSuperAdmin
  const existingFeatures = normalizeGrantFeatureList(acl?.featuresJson)
  const existingOrganizations = normalizeOrganizations(acl?.organizationsJson)
  const requestedIsSuperAdmin = parsed.data.isSuperAdmin ?? existingIsSuperAdmin
  const requestedFeatures = parsed.data.features === undefined
    ? existingFeatures
    : normalizeGrantFeatureList(parsed.data.features)
  const requestedOrganizations = parsed.data.organizations === undefined
    ? existingOrganizations
    : normalizeOrganizations(parsed.data.organizations)

  try {
    await assertActorCanGrantAcl({
      em,
      rbacService,
      actorUserId: actorAuth.sub,
      tenantId: targetTenantId,
      organizationId: actorOrgId,
      isSuperAdmin: requestedIsSuperAdmin,
      features: requestedFeatures,
      organizations: requestedOrganizations,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return crudErrorResponse(err)
    throw err
  }

  // Route the write through the command bus so the permission change lands in
  // the action log. The command owns the transactional write and the RBAC cache
  // invalidation that used to live here.
  const commandBus = container.resolve('commandBus') as CommandBus
  // A super admin may edit a role in another tenant, and a non-superadmin may
  // hold `auth.acl.manage` in a selected organization other than their home
  // `auth.orgId`. The command bus resolves the log row's organization — and the
  // command's transactional grant check — via `metadata.organizationId ??
  // ctx.selectedOrganizationId ?? ctx.auth.orgId`. Setting `auth.orgId` and
  // `selectedOrganizationId` to the resolved `actorOrgId` (`null` for a foreign
  // tenant, superadmin `__all__`, or an org-less tenant-wide actor; otherwise
  // the dispatcher-authorized organization) guarantees neither falls back to
  // an unauthorized raw home organization.
  const commandCtx: CommandRuntimeContext = {
    container,
    auth: { ...actorAuth, orgId: actorOrgId },
    organizationScope: null,
    selectedOrganizationId: actorOrgId,
    organizationIds: actorOrgId ? [actorOrgId] : null,
    request: req,
  }
  const { logEntry } = await commandBus.execute<RoleAclUpdateInput, AclUpdateResult>(AUTH_ROLE_ACL_UPDATE_COMMAND_ID, {
    input: {
      roleId: String(role.id),
      tenantId: targetTenantId,
      isSuperAdmin: requestedIsSuperAdmin,
      features: requestedFeatures,
      organizations: requestedOrganizations,
    },
    ctx: commandCtx,
  })

  const actionLogId = await publishAclChangeFromAuditLog(logEntry)
  return NextResponse.json({
    ok: true,
    sanitized: false,
    actionLogId,
  })
}

function normalizeOrganizations(organizations: unknown): string[] | null {
  if (!Array.isArray(organizations)) return null
  return normalizeGrantFeatureList(organizations)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Role ACL management',
  methods: {
    GET: {
      summary: 'Fetch role ACL',
      description: 'Returns the feature and organization assignments associated with a role within the current tenant.',
      query: getSchema,
      responses: [
        { status: 200, description: 'Role ACL entry', schema: roleAclResponseSchema },
        { status: 400, description: 'Invalid role id', schema: roleAclErrorSchema },
        { status: 401, description: 'Unauthorized', schema: roleAclErrorSchema },
        { status: 403, description: 'Insufficient privileges to inspect ACL', schema: roleAclErrorSchema },
        { status: 404, description: 'Role not found', schema: roleAclErrorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: roleAclErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update role ACL',
      description: 'Replaces the feature list, super admin flag, and optional organization assignments for a role.',
      requestBody: {
        contentType: 'application/json',
        schema: putSchema,
      },
      responses: [
        { status: 200, description: 'Role ACL updated', schema: roleAclUpdateResponseSchema },
        { status: 400, description: 'Invalid payload', schema: roleAclErrorSchema },
        { status: 401, description: 'Unauthorized', schema: roleAclErrorSchema },
        { status: 403, description: 'Insufficient privileges to modify ACL', schema: roleAclErrorSchema },
        { status: 404, description: 'Role not found', schema: roleAclErrorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: roleAclErrorSchema },
      ],
    },
  },
}
