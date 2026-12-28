import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { isCrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { perspectiveSaveSchema, rolePerspectiveSaveSchema } from '@open-mercato/core/modules/perspectives/data/validators'
import {
  loadPerspectivesState,
  saveUserPerspective,
  saveRolePerspectives,
  clearRolePerspectives,
  type PerspectiveScope,
} from '@open-mercato/core/modules/perspectives/services/perspectiveService'
import { resolveAuthorizedPerspectiveOrganizationId } from '@open-mercato/core/modules/perspectives/lib/authorizedScope'
import { Role } from '@open-mercato/core/modules/auth/data/entities'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  perspectivesTag,
  perspectivesErrorSchema,
  perspectivesIndexResponseSchema,
  perspectiveSaveResponseSchema,
} from '../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['perspectives.use'] },
  POST: { requireAuth: true, requireFeatures: ['perspectives.use'] },
}

const decodeParam = (value: string | string[] | undefined): string => {
  if (!value) return ''
  const raw = Array.isArray(value) ? value[0] : value
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function buildScope(
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  organizationId: string | null,
): PerspectiveScope {
  return {
    userId: auth.sub,
    tenantId: auth.tenantId ?? null,
    organizationId,
  }
}

async function invalidGuardPayload(error: z.ZodError) {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('api.errors.invalidPayload'), details: error.flatten() }, { status: 400 })
}

export async function GET(_req: Request, ctx: { params: { tableId: string } }) {
  const auth = await getAuthFromRequest(_req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const tableId = decodeParam(ctx.params?.tableId).trim()
  if (!tableId) return NextResponse.json({ error: 'Invalid table id' }, { status: 400 })

  const container = await createRequestContainer()
  const scopeResolution = await resolveAuthorizedPerspectiveOrganizationId({
    container,
    auth,
    request: _req,
  })
  if (!scopeResolution.ok) return scopeResolution.response
  const organizationId = scopeResolution.organizationId

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager
  const cache = ((): import('@open-mercato/cache').CacheStrategy | null => {
    try {
      return container.resolve('cache') as import('@open-mercato/cache').CacheStrategy
    } catch {
      return null
    }
  })()
  const rbac = container.resolve('rbacService') as {
    userHasAllFeatures?: (
      userId: string,
      features: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ) => Promise<boolean>
  }

  const assignedRoleNames = Array.isArray(auth.roles)
    ? Array.from(new Set(auth.roles.filter((role): role is string => typeof role === 'string' && role.trim().length > 0)))
    : []
  const assignedRoles = assignedRoleNames.length && auth.tenantId
    ? await em.find(Role, {
        name: { $in: assignedRoleNames as any },
        tenantId: auth.tenantId,
        deletedAt: null,
      } as any, { orderBy: { name: 'asc' } })
    : []
  const assignedRoleIds = assignedRoles.map((role) => role.id)

  const canApplyToRoles = await rbac.userHasAllFeatures?.(
    auth.sub,
    ['perspectives.role_defaults'],
    { tenantId: auth.tenantId ?? null, organizationId },
  ) ?? false

  const roleScope = auth.tenantId
    ? { $or: [{ tenantId: auth.tenantId }, { tenantId: null }] }
    : { tenantId: null }
  const availableRoles = canApplyToRoles
    ? await em.find(Role, { ...roleScope as any, deletedAt: null } as any, { orderBy: { name: 'asc' } })
    : assignedRoles
  const manageableRoleIds = canApplyToRoles
    ? availableRoles.map((role) => role.id)
    : assignedRoleIds

  const scope = buildScope(auth, organizationId)
  const state = await loadPerspectivesState(em, cache, {
    scope,
    tableId,
    roleIds: assignedRoleIds,
  })
  const manageableState = manageableRoleIds.length === assignedRoleIds.length
    && manageableRoleIds.every((roleId) => assignedRoleIds.includes(roleId))
    ? state
    : await loadPerspectivesState(em, cache, {
      scope,
      tableId,
      roleIds: manageableRoleIds,
    })

  const rolePerspectiveByRole = new Map<string, { hasDefault: boolean; count: number }>()
  for (const item of manageableState.rolePerspectives) {
    const entry = rolePerspectiveByRole.get(item.roleId) ?? { hasDefault: false, count: 0 }
    entry.count += 1
    entry.hasDefault = entry.hasDefault || item.isDefault
    rolePerspectiveByRole.set(item.roleId, entry)
  }

  return NextResponse.json({
    tableId,
    perspectives: state.personal,
    defaultPerspectiveId: state.personalDefaultId,
    rolePerspectives: state.rolePerspectives.map((rp) => ({
      ...rp,
      roleName: availableRoles.find((role) => role.id === rp.roleId)?.name ?? assignedRoles.find((role) => role.id === rp.roleId)?.name ?? null,
    })),
    manageableRolePerspectives: manageableState.rolePerspectives.map((rp) => ({
      ...rp,
      roleName: availableRoles.find((role) => role.id === rp.roleId)?.name ?? assignedRoles.find((role) => role.id === rp.roleId)?.name ?? null,
    })),
    roles: availableRoles.map((role) => {
      const stats = rolePerspectiveByRole.get(role.id)
      return {
        id: role.id,
        name: role.name,
        hasPerspective: Boolean(stats?.count),
        hasDefault: Boolean(stats?.hasDefault),
      }
    }),
    canApplyToRoles,
  })
}

export async function POST(req: Request, ctx: { params: { tableId: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const tableId = decodeParam(ctx.params?.tableId).trim()
  if (!tableId) return NextResponse.json({ error: 'Invalid table id' }, { status: 400 })

  let parsedBody: unknown
  try {
    parsedBody = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = perspectiveSaveSchema.safeParse(parsedBody)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 400 })
  }

  const container = await createRequestContainer()
  const scopeResolution = await resolveAuthorizedPerspectiveOrganizationId({
    container,
    auth,
    request: req,
  })
  if (!scopeResolution.ok) return scopeResolution.response
  const organizationId = scopeResolution.organizationId

  const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager
  const cache = ((): import('@open-mercato/cache').CacheStrategy | null => {
    try {
      return container.resolve('cache') as import('@open-mercato/cache').CacheStrategy
    } catch {
      return null
    }
  })()
  const rbac = container.resolve('rbacService') as {
    userHasAllFeatures?: (
      userId: string,
      features: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ) => Promise<boolean>
  }

  const scope = buildScope(auth, organizationId)

  const applyToRoles = Array.from(new Set(parsed.data.applyToRoles ?? [])).filter((id) => id.trim().length > 0)
  const clearRoleIds = Array.from(new Set(parsed.data.clearRoleIds ?? [])).filter((id) => id.trim().length > 0)
  const hasRoleOps = applyToRoles.length > 0 || clearRoleIds.length > 0
  const targetRoleIds = Array.from(new Set([...applyToRoles, ...clearRoleIds]))

  if (hasRoleOps) {
    const canApplyToRoles = await rbac.userHasAllFeatures?.(
      auth.sub,
      ['perspectives.role_defaults'],
      { tenantId: auth.tenantId ?? null, organizationId },
    ) ?? false

    if (!canApplyToRoles) {
      return NextResponse.json({ error: 'Forbidden', requiredFeatures: ['perspectives.role_defaults'] }, { status: 403 })
    }

    const roleScope = auth.tenantId
      ? { $or: [{ tenantId: auth.tenantId }, { tenantId: null }] }
      : { tenantId: null }
    const roles = await em.find(Role, {
      id: { $in: targetRoleIds as any },
      ...(roleScope as any),
      deletedAt: null,
    } as any)
    const validRoleIds = new Set(roles.map((role) => role.id))

    const missing = targetRoleIds.filter((id) => !validRoleIds.has(id))
    if (missing.length) {
      return NextResponse.json({ error: 'Invalid roles', missing }, { status: 400 })
    }
  }

  const guardAuth = { tenantId: auth.tenantId ?? '', organizationId, userId: auth.sub }
  const guardResourceId = parsed.data.perspectiveId ?? tableId
  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: guardAuth,
    legacyOperation: 'custom',
    input: {
      resourceKind: 'perspectives.perspective',
      resourceId: guardResourceId,
      operation: parsed.data.createOnly && !parsed.data.perspectiveId ? 'create' : 'update',
      mutationPayload: { ...parsed.data, tableId },
    },
  })
  if (!guardResult.ok) return guardResult.response

  const perspective = perspectiveSaveSchema.safeParse({
    ...parsed.data,
    ...guardResult.modifiedPayload,
    perspectiveId: parsed.data.perspectiveId,
    createOnly: parsed.data.createOnly,
  })
  if (!perspective.success) return invalidGuardPayload(perspective.error)
  const rolePayload = {
    tableId,
    applyToRoles,
    clearRoleIds,
    name: perspective.data.name,
    settings: perspective.data.settings,
    setRoleDefault: parsed.data.setRoleDefault ?? false,
  }
  let roleGuardResult: Awaited<ReturnType<typeof runRouteMutationGuards>> | null = null
  if (hasRoleOps) {
    roleGuardResult = await runRouteMutationGuards({
      container,
      req,
      auth: guardAuth,
      legacyOperation: 'custom',
      input: {
        resourceKind: 'perspectives.role_perspective',
        resourceId: targetRoleIds.join(','),
        operation: 'custom',
        mutationPayload: rolePayload,
      },
    })
  }
  if (roleGuardResult && !roleGuardResult.ok) {
    return roleGuardResult.response
  }

  const roleData = { ...rolePayload, ...roleGuardResult?.modifiedPayload }
  const roleInput = applyToRoles.length ? rolePerspectiveSaveSchema.safeParse({
    roleIds: applyToRoles,
    name: roleData.name,
    settings: roleData.settings,
    setDefault: roleData.setRoleDefault,
  }) : null
  if (roleInput && !roleInput.success) return invalidGuardPayload(roleInput.error)

  let saved: Awaited<ReturnType<typeof saveUserPerspective>> | null = null
  let updatedRolePerspectives: Awaited<ReturnType<typeof saveRolePerspectives>> | null = null
  let clearedRolePerspectiveCount = 0

  try {
    await withAtomicFlush(em, [
      async () => {
        saved = await saveUserPerspective(em, cache, {
          scope,
          tableId,
          input: perspective.data,
          request: req,
        })
      },
      async () => {
        if (roleInput?.success) {
          updatedRolePerspectives = await saveRolePerspectives(em, cache, {
            tableId,
            tenantId: auth.tenantId ?? null,
            organizationId,
            input: roleInput.data,
            expectedUpdatedAtByRoleId: parsed.data.roleExpectedUpdatedAtByRoleId,
            expectedUpdatedAtByPerspectiveId: parsed.data.roleExpectedUpdatedAtByPerspectiveId,
            request: req,
            createOnly: parsed.data.createOnly === true,
          })
        }
      },
      async () => {
        if (clearRoleIds.length) {
          clearedRolePerspectiveCount = await clearRolePerspectives(em, cache, {
            tableId,
            tenantId: auth.tenantId ?? null,
            organizationId,
            roleIds: clearRoleIds,
            expectedUpdatedAtByRoleId: parsed.data.roleExpectedUpdatedAtByRoleId,
            expectedUpdatedAtByPerspectiveId: parsed.data.roleExpectedUpdatedAtByPerspectiveId,
            request: req,
          })
        }
      },
    ], { transaction: true })
  } catch (err) {
    if (isUniqueViolation(err) || (isCrudHttpError(err) && err.body.code === 'duplicate_name')) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        error: translate('ui.perspectives.error.nameExists', 'A view with this name already exists.'),
        code: 'duplicate_name',
      }, { status: 409 })
    }
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    if (err instanceof Error && 'code' in err && err.code === 'NOT_FOUND') {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        error: translate('api.errors.notFound', 'Not Found'),
        code: 'NOT_FOUND',
      }, { status: 404 })
    }
    throw err
  }

  await guardResult.runAfterSuccess()

  const didWriteRolePerspectives = applyToRoles.length > 0 || clearedRolePerspectiveCount > 0
  if (didWriteRolePerspectives && roleGuardResult?.ok) await roleGuardResult.runAfterSuccess()

  return NextResponse.json({
    perspective: saved,
    rolePerspectives: updatedRolePerspectives ?? [],
    clearedRoleIds: clearRoleIds ?? [],
  })
}

const perspectivePathParamsSchema = z.object({
  tableId: z.string().min(1),
})

const perspectivesGetDoc: OpenApiMethodDoc = {
  summary: 'Load perspectives for a table',
  description: 'Returns personal perspectives and available role defaults for the requested table identifier.',
  tags: [perspectivesTag],
  responses: [
    { status: 200, description: 'Current perspectives and defaults.', schema: perspectivesIndexResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid table identifier', schema: perspectivesErrorSchema },
    { status: 401, description: 'Authentication required', schema: perspectivesErrorSchema },
    { status: 403, description: 'Organization access scope is empty', schema: perspectivesErrorSchema },
    { status: 422, description: 'Selected organization is unavailable or outside access scope', schema: perspectivesErrorSchema },
  ],
}

const perspectivesPostDoc: OpenApiMethodDoc = {
  summary: 'Create or update a perspective',
  description: 'Saves a personal perspective and optionally applies the same configuration to selected roles.',
  tags: [perspectivesTag],
  requestBody: {
    contentType: 'application/json',
    schema: perspectiveSaveSchema,
    description: 'Perspective payload including optional role defaults.',
  },
  responses: [
    { status: 200, description: 'Perspective saved successfully.', schema: perspectiveSaveResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Validation failed or invalid roles provided', schema: perspectivesErrorSchema },
    { status: 401, description: 'Authentication required', schema: perspectivesErrorSchema },
    { status: 403, description: 'Missing perspectives.role_defaults feature or empty organization scope', schema: perspectivesErrorSchema },
    { status: 404, description: 'Personal perspective does not exist in the current user scope', schema: perspectivesErrorSchema },
    { status: 409, description: 'Optimistic lock conflict or perspective name already exists', schema: perspectivesErrorSchema },
    { status: 422, description: 'Selected organization is unavailable or outside access scope', schema: perspectivesErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: perspectivesTag,
  summary: 'Manage table perspectives',
  pathParams: perspectivePathParamsSchema,
  methods: {
    GET: perspectivesGetDoc,
    POST: perspectivesPostDoc,
  },
}
