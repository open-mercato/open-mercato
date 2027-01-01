import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import { Role, RoleAcl, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import {
  accessScopeSubjectsQuerySchema,
  accessScopeSubjectsResponseSchema,
  type AccessScopeSubjectItem,
} from '../../data/validators'
import { expandViewFeatures } from '../../lib/scopeDraft'
import { compareCodeUnits } from '../../lib/resolution'
import { assertActorCanViewGrantSubject, resolveAccessScopeRbac } from '../../services/grantAdministration'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.grants.view'] },
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function readRelationId(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    return typeof id === 'string' ? id : null
  }
  return null
}

function readRelationName(value: unknown): string {
  if (value && typeof value === 'object') {
    const name = (value as { name?: unknown }).name
    if (typeof name === 'string') return name
  }
  return ''
}

function registeredFeatureIds(): string[] {
  return getModules().flatMap((module) => (module.features ?? [])
    .map((feature) => (typeof feature === 'string' ? feature : feature?.id))
    .filter((id): id is string => typeof id === 'string'))
}

async function loadViewFeaturesByRole(em: EntityManager, tenantId: string, roleIds: readonly string[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  if (!roleIds.length) return result
  const acls = await findWithDecryption(
    em,
    RoleAcl,
    { tenantId, deletedAt: null, role: { $in: [...roleIds] } } as FilterQuery<RoleAcl>,
    {},
    { tenantId, organizationId: null },
  )
  const registered = registeredFeatureIds()
  for (const roleId of roleIds) {
    const roleAcls = acls.filter((acl) => readRelationId(acl.role) === roleId)
    const features = Array.from(new Set(roleAcls.flatMap((acl) => readStringList(acl.featuresJson))))
    const superAdmin = roleAcls.some((acl) => acl.isSuperAdmin)
    result.set(roleId, expandViewFeatures(features, registered, superAdmin))
  }
  return result
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const tenantId = auth.tenantId
  const url = new URL(req.url)
  const parsed = accessScopeSubjectsQuerySchema.safeParse({
    userId: url.searchParams.get('userId') ?? undefined,
    roleId: url.searchParams.get('roleId') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: translate('access_scopes.errors.subjectQuery', 'Choose either a user or a role.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()

  try {
    await assertActorCanViewGrantSubject({
      em,
      rbacService: resolveAccessScopeRbac(container),
      actorUserId: auth.sub,
      tenantId,
      target: parsed.data.roleId ? { roleId: parsed.data.roleId } : { userId: parsed.data.userId as string },
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    throw error
  }

  if (parsed.data.roleId) {
    const role = await findOneWithDecryption(
      em,
      Role,
      { id: parsed.data.roleId, tenantId, deletedAt: null } as FilterQuery<Role>,
      {},
      { tenantId, organizationId: null },
    )
    if (!role) {
      return NextResponse.json({ error: translate('access_scopes.errors.subjectNotFound', 'The selected user or role was not found.') }, { status: 404 })
    }
    const viewFeatures = await loadViewFeaturesByRole(em, tenantId, [role.id])
    const items: AccessScopeSubjectItem[] = [
      { kind: 'role', id: role.id, roleId: role.id, roleName: role.name, viewFeatures: viewFeatures.get(role.id) ?? [] },
    ]
    return NextResponse.json({ items, hasUserAcl: false })
  }

  const userId = parsed.data.userId as string
  const links = await findWithDecryption(
    em,
    UserRole,
    { user: userId, deletedAt: null, role: { tenantId, deletedAt: null } } as FilterQuery<UserRole>,
    { populate: ['role'] },
    { tenantId, organizationId: null },
  )
  const userAcl = await findOneWithDecryption(
    em,
    UserAcl,
    { user: userId, tenantId, deletedAt: null } as FilterQuery<UserAcl>,
    { fields: ['id'] },
    { tenantId, organizationId: null },
  )
  const assignmentsByRole = new Map<string, { id: string; roleId: string; roleName: string }>()
  for (const link of links) {
    const roleId = readRelationId(link.role)
    if (!roleId) continue
    const entry = { id: String(link.id), roleId, roleName: readRelationName(link.role) }
    const existing = assignmentsByRole.get(roleId)
    if (!existing || compareCodeUnits(entry.id, existing.id) < 0) assignmentsByRole.set(roleId, entry)
  }
  const assignments = Array.from(assignmentsByRole.values())
  const viewFeatures = await loadViewFeaturesByRole(em, tenantId, Array.from(new Set(assignments.map((entry) => entry.roleId))))
  const items: AccessScopeSubjectItem[] = assignments
    .map((entry) => ({ kind: 'role_assignment' as const, ...entry, viewFeatures: viewFeatures.get(entry.roleId) ?? [] }))
    .sort((left, right) => compareCodeUnits(left.roleName, right.roleName) || compareCodeUnits(left.id, right.id))
  return NextResponse.json({ items, hasUserAcl: Boolean(userAcl) })
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Grant subjects of a user or role',
  methods: {
    GET: {
      summary: 'List the role assignments of a user, or a role, as access scope grant subjects',
      description: 'Returns the role assignments of `userId` (or the role `roleId`) in the caller tenant with the exact view features of each role, used by the Limit scope editor to store View only company rows. Role assignment grants are keyed on the user and `roleId`, not on the assignment `id`, so they survive the assignment row being recreated.',
      query: accessScopeSubjectsQuerySchema,
      responses: [
        { status: 200, description: 'Grant subjects', schema: accessScopeSubjectsResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context or invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'The user or role is outside the companies the caller can view', schema: errorSchema },
        { status: 404, description: 'User or role not found', schema: errorSchema },
      ],
    },
  },
}
