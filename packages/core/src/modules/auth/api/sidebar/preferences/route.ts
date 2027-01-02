import { NextResponse } from 'next/server'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runWithCacheTenant } from '@open-mercato/cache/tenantContext'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  sidebarPreferencesInputSchema,
  sidebarPreferencesScopeSchema,
} from '../../../data/validators'
import {
  findSidebarPreference,
  loadRoleSidebarPreferenceUpdatedAt,
  loadRoleSidebarPreferences,
  loadSidebarPreferenceUpdatedAt,
  saveRoleSidebarPreference,
  saveSidebarPreference,
} from '../../../services/sidebarPreferencesService'
import { SIDEBAR_PREFERENCES_VERSION } from '@open-mercato/shared/modules/navigation/sidebarPreferences'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { enforceCommandOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { Role, RoleSidebarPreference } from '../../../data/entities'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { z } from 'zod'

export const metadata = {
  GET: { requireAuth: true },
  PUT: { requireAuth: true, requireFeatures: ['auth.sidebar.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['auth.sidebar.manage'] },
}

type SidebarCache = { deleteByTags?: (tags: string[]) => Promise<unknown> }

async function invalidateSidebarCache(cache: SidebarCache | undefined, tenantId: string | null, tags: string[]) {
  try {
    await runWithCacheTenant(tenantId, () => cache?.deleteByTags?.(tags))
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.sidebar_cache_invalidation_failed' })
    } catch {
      // Telemetry reporting on a committed sidebar preference save must not fail the response.
    }
  }
}

const sidebarSettingsSchema = z.object({
  version: z.number().int().positive(),
  groupOrder: z.array(z.string()),
  groupLabels: z.record(z.string(), z.string()),
  itemLabels: z.record(z.string(), z.string()),
  hiddenItems: z.array(z.string()),
  itemOrder: z.record(z.string(), z.array(z.string())),
})

const sidebarRoleEntrySchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  hasPreference: z.boolean(),
})

const sidebarPreferencesResponseSchema = z.object({
  locale: z.string(),
  settings: sidebarSettingsSchema,
  canApplyToRoles: z.boolean(),
  roles: z.array(sidebarRoleEntrySchema),
  scope: sidebarPreferencesScopeSchema,
  updatedAt: z.string().datetime().nullable(),
})

const sidebarPreferencesUpdateResponseSchema = sidebarPreferencesResponseSchema.extend({
  appliedRoles: z.array(z.string().uuid()),
  clearedRoles: z.array(z.string().uuid()),
})

const sidebarPreferencesDeleteResponseSchema = z.object({
  ok: z.literal(true),
  scope: sidebarPreferencesScopeSchema,
})

const sidebarErrorSchema = z.object({
  error: z.string(),
})

const FEATURE_MANAGE = 'auth.sidebar.manage'

async function resolveSidebarOrganizationId(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>,
  req: Request,
): Promise<{ ok: true; organizationId: string | null } | { ok: false; response: NextResponse }> {
  try {
    const organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })
    return { ok: true, organizationId }
  } catch (err) {
    if (isCrudHttpError(err)) {
      return {
        ok: false,
        response: NextResponse.json(err.body, {
          status: err.status,
          ...(err.headers ? { headers: err.headers } : {}),
        }),
      }
    }
    throw err
  }
}

type EmptySettings = {
  version: number
  groupOrder: string[]
  groupLabels: Record<string, string>
  itemLabels: Record<string, string>
  hiddenItems: string[]
  itemOrder: Record<string, string[]>
}

function emptySettings(): EmptySettings {
  return {
    version: SIDEBAR_PREFERENCES_VERSION,
    groupOrder: [],
    groupLabels: {},
    itemLabels: {},
    hiddenItems: [],
    itemOrder: {},
  }
}

async function loadRolesPayload(
  em: EntityManager,
  options: { tenantId: string | null; locale: string },
): Promise<Array<{ id: string; name: string; hasPreference: boolean }>> {
  const roleScope: FilterQuery<Role> = options.tenantId
    ? { $or: [{ tenantId: options.tenantId }, { tenantId: null }] }
    : { tenantId: null }
  const roles = await findWithDecryption(
    em,
    Role,
    roleScope,
    { orderBy: { name: 'asc' } },
    { tenantId: options.tenantId, organizationId: null },
  )
  if (roles.length === 0) return []
  const rolePrefs = await loadRoleSidebarPreferences(em, {
    roleIds: roles.map((r: Role) => r.id),
    tenantId: options.tenantId,
    locale: options.locale,
  })
  return roles.map((role: Role) => ({
    id: role.id,
    name: role.name,
    hasPreference: rolePrefs.has(role.id),
  }))
}

async function findRoleInScope(
  em: EntityManager,
  options: { roleId: string; tenantId: string | null },
): Promise<Role | null> {
  // Scope the DB query so MikroORM only fetches in-scope rows: a role belongs to either
  // the auth tenant or the global (null tenant) pool. Mirrors loadRolesPayload()'s scoping
  // so cross-tenant role rows are never loaded or decrypted into memory in the first place.
  const roleScope: FilterQuery<Role> = options.tenantId
    ? { id: options.roleId, $or: [{ tenantId: options.tenantId }, { tenantId: null }] }
    : { id: options.roleId, tenantId: null }
  const role = await findOneWithDecryption(
    em,
    Role,
    roleScope,
    undefined,
    { tenantId: options.tenantId, organizationId: null },
  )
  if (!role) return null
  // Cross-tenant guard (defense-in-depth): a role belongs to either the auth tenant or the
  // global (null tenant) pool. Reject the lookup otherwise so a multi-tenant deployment can't
  // leak across tenants even if the query above is later changed.
  if (role.tenantId && options.tenantId && role.tenantId !== options.tenantId) return null
  if (role.tenantId && !options.tenantId) return null
  return role
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const roleIdParam = url.searchParams.get('roleId')

  const container = await createRequestContainer()
  const orgScope = await resolveSidebarOrganizationId(container, auth, req)
  if (!orgScope.ok) return orgScope.response
  const organizationId = orgScope.organizationId

  const { locale } = await resolveTranslations()
  const em = container.resolve('em') as EntityManager
  const rbac = container.resolve('rbacService') as any

  const canApplyToRoles = await rbac.userHasAllFeatures?.(
    auth.sub,
    [FEATURE_MANAGE],
    { tenantId: auth.tenantId ?? null, organizationId },
  ) ?? false

  // Role-scoped read: requires `auth.sidebar.manage`.
  if (roleIdParam) {
    if (!canApplyToRoles) {
      return NextResponse.json({ error: 'Forbidden', requiredFeatures: [FEATURE_MANAGE] }, { status: 403 })
    }
    const role = await findRoleInScope(em, { roleId: roleIdParam, tenantId: auth.tenantId ?? null })
    if (!role) {
      return NextResponse.json({ error: 'Role not found' }, { status: 404 })
    }
    const rolePrefs = await loadRoleSidebarPreferences(em, {
      roleIds: [role.id],
      tenantId: auth.tenantId ?? null,
      locale,
    })
    const pref = rolePrefs.get(role.id) ?? null
    const rolesPayload = await loadRolesPayload(em, { tenantId: auth.tenantId ?? null, locale })
    const roleVersion = await loadRoleSidebarPreferenceUpdatedAt(em, {
      roleId: role.id,
      tenantId: auth.tenantId ?? null,
      locale,
    })
    return NextResponse.json({
      locale,
      settings: pref
        ? {
            version: pref.version ?? SIDEBAR_PREFERENCES_VERSION,
            groupOrder: pref.groupOrder ?? [],
            groupLabels: pref.groupLabels ?? {},
            itemLabels: pref.itemLabels ?? {},
            hiddenItems: pref.hiddenItems ?? [],
            itemOrder: pref.itemOrder ?? {},
          }
        : emptySettings(),
      canApplyToRoles,
      roles: rolesPayload,
      scope: { type: 'role', roleId: role.id },
      updatedAt: roleVersion?.updatedAt ? roleVersion.updatedAt.toISOString() : null,
    })
  }

  // For API key auth, use userId (the actual user) if available
  const effectiveUserId = auth.isApiKey ? auth.userId : auth.sub
  const settings = effectiveUserId
    ? await findSidebarPreference(em, {
        userId: effectiveUserId,
        tenantId: auth.tenantId ?? null,
        organizationId,
        locale,
      })
    : null

  const rolesPayload = canApplyToRoles
    ? await loadRolesPayload(em, { tenantId: auth.tenantId ?? null, locale })
    : []

  const userVersion = effectiveUserId
    ? await loadSidebarPreferenceUpdatedAt(em, {
        userId: effectiveUserId,
        tenantId: auth.tenantId ?? null,
        organizationId,
        locale,
      })
    : null

  return NextResponse.json({
    locale,
    settings: {
      version: settings?.version ?? SIDEBAR_PREFERENCES_VERSION,
      groupOrder: settings?.groupOrder ?? [],
      groupLabels: settings?.groupLabels ?? {},
      itemLabels: settings?.itemLabels ?? {},
      hiddenItems: settings?.hiddenItems ?? [],
      itemOrder: settings?.itemOrder ?? {},
    },
    canApplyToRoles,
    roles: rolesPayload,
    scope: { type: 'user' },
    updatedAt: userVersion?.updatedAt ? userVersion.updatedAt.toISOString() : null,
  })
}

export async function PUT(req: Request) {
  // Display-only exception for issue #13902: sidebar preferences change navigation
  // chrome for a user or role. They are not tenant-wide business settings, so a
  // limited admin with `auth.sidebar.manage` may still write them.
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // For API key auth, use userId (the actual user) if available
  const effectiveUserId = auth.isApiKey ? auth.userId : auth.sub
  if (!effectiveUserId) {
    return NextResponse.json({ error: 'Cannot save preferences: no user associated with this API key' }, { status: 403 })
  }

  const container = await createRequestContainer()
  const orgScope = await resolveSidebarOrganizationId(container, auth, req)
  if (!orgScope.ok) return orgScope.response
  const organizationId = orgScope.organizationId

  let parsedBody: unknown
  try {
    parsedBody = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = sidebarPreferencesInputSchema.safeParse(parsedBody)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 400 })
  }

  const sanitizeRecord = (record?: Record<string, string>) => {
    if (!record) return {}
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(record)) {
      const trimmedKey = key.trim()
      const trimmedValue = value.trim()
      if (!trimmedKey || !trimmedValue) continue
      result[trimmedKey] = trimmedValue
    }
    return result
  }

  const groupOrderSource = parsed.data.groupOrder ?? []
  const seen = new Set<string>()
  const groupOrder: string[] = []
  for (const id of groupOrderSource) {
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    groupOrder.push(trimmed)
  }

  const payload = {
    version: parsed.data.version ?? SIDEBAR_PREFERENCES_VERSION,
    groupOrder,
    groupLabels: sanitizeRecord(parsed.data.groupLabels),
    itemLabels: sanitizeRecord(parsed.data.itemLabels),
    hiddenItems: (() => {
      const source = parsed.data.hiddenItems ?? []
      const seenHidden = new Set<string>()
      const values: string[] = []
      for (const href of source) {
        const trimmed = href.trim()
        if (!trimmed || seenHidden.has(trimmed)) continue
        seenHidden.add(trimmed)
        values.push(trimmed)
      }
      return values
    })(),
    itemOrder: (() => {
      const source = parsed.data.itemOrder ?? {}
      const out: Record<string, string[]> = {}
      for (const [groupKey, list] of Object.entries(source)) {
        const trimmedGroup = groupKey.trim()
        if (!trimmedGroup) continue
        const seenItem = new Set<string>()
        const values: string[] = []
        for (const itemKey of list) {
          const trimmedItem = itemKey.trim()
          if (!trimmedItem || seenItem.has(trimmedItem)) continue
          seenItem.add(trimmedItem)
          values.push(trimmedItem)
        }
        if (values.length > 0) out[trimmedGroup] = values
      }
      return out
    })(),
  }

  const { locale } = await resolveTranslations()
  const em = container.resolve('em') as EntityManager
  const rbac = container.resolve('rbacService') as any
  const cache = container.resolve('cache') as SidebarCache | undefined

  const canApplyToRoles = await rbac.userHasAllFeatures?.(
    auth.sub,
    [FEATURE_MANAGE],
    { tenantId: auth.tenantId ?? null, organizationId },
  ) ?? false

  const scope = parsed.data.scope ?? { type: 'user' as const }

  // Role-scoped write: requires `auth.sidebar.manage` and a role visible to this tenant.
  // applyToRoles/clearRoleIds are forbidden in role scope (validator already rejects them).
  if (scope.type === 'role') {
    if (!canApplyToRoles) {
      return NextResponse.json({ error: 'Forbidden', requiredFeatures: [FEATURE_MANAGE] }, { status: 403 })
    }
    const role = await findRoleInScope(em, { roleId: scope.roleId, tenantId: auth.tenantId ?? null })
    if (!role) {
      return NextResponse.json({ error: 'Role not found' }, { status: 404 })
    }
    const existingRolePref = await loadRoleSidebarPreferenceUpdatedAt(em, {
      roleId: role.id,
      tenantId: auth.tenantId ?? null,
      locale,
    })
    if (existingRolePref) {
      try {
        enforceCommandOptimisticLock({
          resourceKind: 'auth.role_sidebar_preference',
          resourceId: existingRolePref.id,
          current: existingRolePref.updatedAt ?? null,
          request: req,
        })
      } catch (err) {
        if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
        throw err
      }
    }
    const saved = await saveRoleSidebarPreference(em, {
      roleId: role.id,
      tenantId: auth.tenantId ?? null,
      locale,
    }, payload)
    const savedRoleVersion = await loadRoleSidebarPreferenceUpdatedAt(em, {
      roleId: role.id,
      tenantId: auth.tenantId ?? null,
      locale,
    })
    await invalidateSidebarCache(cache, auth.tenantId ?? null, [`nav:sidebar:role:${role.name}`])
    const rolesPayload = await loadRolesPayload(em, { tenantId: auth.tenantId ?? null, locale })
    return NextResponse.json({
      locale,
      settings: {
        version: saved?.version ?? payload.version,
        groupOrder: saved?.groupOrder ?? payload.groupOrder,
        groupLabels: saved?.groupLabels ?? payload.groupLabels,
        itemLabels: saved?.itemLabels ?? payload.itemLabels,
        hiddenItems: saved?.hiddenItems ?? payload.hiddenItems,
        itemOrder: saved?.itemOrder ?? payload.itemOrder,
      },
      canApplyToRoles,
      roles: rolesPayload,
      scope: { type: 'role', roleId: role.id },
      updatedAt: savedRoleVersion?.updatedAt ? savedRoleVersion.updatedAt.toISOString() : null,
      appliedRoles: [],
      clearedRoles: [],
    })
  }

  const applyToRolesSource = parsed.data.applyToRoles ?? []
  const applyToRoles = Array.from(new Set(applyToRolesSource.map((id) => id.trim()).filter((id) => id.length > 0)))
  const clearRoleIdsSource = parsed.data.clearRoleIds ?? []
  const clearRoleIds = Array.from(new Set(clearRoleIdsSource.map((id) => id.trim()).filter((id) => id.length > 0)))

  if ((applyToRoles.length > 0 || clearRoleIds.length > 0) && !canApplyToRoles) {
    return NextResponse.json({ error: 'Forbidden', requiredFeatures: [FEATURE_MANAGE] }, { status: 403 })
  }

  const existingUserPref = await loadSidebarPreferenceUpdatedAt(em, {
    userId: effectiveUserId,
    tenantId: auth.tenantId ?? null,
    organizationId,
    locale,
  })
  if (existingUserPref) {
    try {
      enforceCommandOptimisticLock({
        resourceKind: 'auth.sidebar_preference',
        resourceId: existingUserPref.id,
        current: existingUserPref.updatedAt ?? null,
        request: req,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }
  }

  const settings = await saveSidebarPreference(em, {
    userId: effectiveUserId,
    tenantId: auth.tenantId ?? null,
    organizationId,
    locale,
  }, payload)

  const roleScope: FilterQuery<Role> = auth.tenantId
    ? { $or: [{ tenantId: auth.tenantId }, { tenantId: null }] }
    : { tenantId: null }
  const availableRoles = canApplyToRoles
    ? await findWithDecryption(
        em,
        Role,
        roleScope,
        { orderBy: { name: 'asc' } },
        { tenantId: auth.tenantId ?? null, organizationId: null },
      )
    : []
  const roleMap = new Map<string, Role>(availableRoles.map((role: Role) => [String(role.id), role]))

  if (applyToRoles.length > 0) {
    const missing = applyToRoles.filter((id) => !roleMap.has(id))
    if (missing.length) {
      return NextResponse.json({ error: 'Invalid roles', missing }, { status: 400 })
    }
  }

  const updatedRoleIds: string[] = []
  const filteredClearRoleIds: string[] = []
  await withAtomicFlush(em, [
    async () => {
      for (const roleId of applyToRoles) {
        const role = roleMap.get(roleId)!
        await saveRoleSidebarPreference(em, {
          roleId: role.id,
          tenantId: auth.tenantId ?? null,
          locale,
        }, payload)
        updatedRoleIds.push(role.id)
      }

      const clearTargets = clearRoleIds.filter((id) => !updatedRoleIds.includes(id) && !applyToRoles.includes(id))
      filteredClearRoleIds.push(...clearTargets)

      if (filteredClearRoleIds.length > 0) {
        // Cross-locale: role preferences are unique per (role, tenantId); keep the delete
        // filter aligned with save/load helpers so a clear from one locale does not leave
        // a row created under another locale orphaned.
        await em.nativeDelete(RoleSidebarPreference, {
          role: { $in: filteredClearRoleIds },
          tenantId: auth.tenantId ?? null,
        })
      }
    },
  ], { transaction: true })

  const roleTags = [...updatedRoleIds, ...filteredClearRoleIds].flatMap((roleId) => {
    const role = roleMap.get(roleId)
    return role ? [`nav:sidebar:role:${role.name}`] : []
  })
  const userCacheTags = [
    `nav:sidebar:user:${auth.sub}`,
    `nav:sidebar:scope:${auth.sub}:${auth.tenantId ?? 'null'}:${organizationId ?? 'null'}:${locale}`,
  ]
  if (effectiveUserId && effectiveUserId !== auth.sub) {
    userCacheTags.push(
      `nav:sidebar:user:${effectiveUserId}`,
      `nav:sidebar:scope:${effectiveUserId}:${auth.tenantId ?? 'null'}:${organizationId ?? 'null'}:${locale}`,
    )
  }
  await invalidateSidebarCache(cache, auth.tenantId ?? null, [
    ...userCacheTags,
    ...roleTags,
  ])

  let rolesPayload: Array<{ id: string; name: string; hasPreference: boolean }> = []
  if (canApplyToRoles) {
    const rolePrefs = await loadRoleSidebarPreferences(em, {
      roleIds: availableRoles.map((role: Role) => role.id),
      tenantId: auth.tenantId ?? null,
      locale,
    })
    rolesPayload = availableRoles.map((role: Role) => ({
      id: role.id,
      name: role.name,
      hasPreference: rolePrefs.has(role.id),
    }))
  }

  const savedUserVersion = await loadSidebarPreferenceUpdatedAt(em, {
    userId: effectiveUserId,
    tenantId: auth.tenantId ?? null,
    organizationId,
    locale,
  })

  return NextResponse.json({
    locale,
    settings,
    canApplyToRoles,
    roles: rolesPayload,
    scope: { type: 'user' },
    updatedAt: savedUserVersion?.updatedAt ? savedUserVersion.updatedAt.toISOString() : null,
    appliedRoles: updatedRoleIds,
    clearedRoles: filteredClearRoleIds,
  })
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const roleIdParam = url.searchParams.get('roleId')
  if (!roleIdParam) {
    return NextResponse.json({ error: 'roleId query parameter is required' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const orgScope = await resolveSidebarOrganizationId(container, auth, req)
  if (!orgScope.ok) return orgScope.response
  const organizationId = orgScope.organizationId

  const em = container.resolve('em') as EntityManager
  const rbac = container.resolve('rbacService') as any
  const cache = container.resolve('cache') as SidebarCache | undefined

  const canApplyToRoles = await rbac.userHasAllFeatures?.(
    auth.sub,
    [FEATURE_MANAGE],
    { tenantId: auth.tenantId ?? null, organizationId },
  ) ?? false
  if (!canApplyToRoles) {
    return NextResponse.json({ error: 'Forbidden', requiredFeatures: [FEATURE_MANAGE] }, { status: 403 })
  }

  const role = await findRoleInScope(em, { roleId: roleIdParam, tenantId: auth.tenantId ?? null })
  if (!role) {
    return NextResponse.json({ error: 'Role not found' }, { status: 404 })
  }

  // Cross-locale: keep the delete filter aligned with save/load helpers (no locale).
  await em.nativeDelete(RoleSidebarPreference, {
    role: role.id,
    tenantId: auth.tenantId ?? null,
  })

  await invalidateSidebarCache(cache, auth.tenantId ?? null, [`nav:sidebar:role:${role.name}`])

  return NextResponse.json({ ok: true, scope: { type: 'role', roleId: role.id } })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Sidebar preferences',
  methods: {
    GET: {
      summary: 'Get sidebar preferences',
      description: 'Returns sidebar customization for the current user (default) or the specified role (`?roleId=…`, requires `auth.sidebar.manage`).',
      responses: [
        { status: 200, description: 'Current sidebar configuration', schema: sidebarPreferencesResponseSchema },
        { status: 401, description: 'Unauthorized', schema: sidebarErrorSchema },
        { status: 403, description: 'Forbidden (empty organization scope or missing features for role-scope read)', schema: sidebarErrorSchema },
        { status: 404, description: 'Role not found in current tenant scope', schema: sidebarErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: sidebarErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update sidebar preferences',
      description: 'Updates sidebar configuration. With `scope.type === "user"` (default) writes the calling user\'s personal preferences and may optionally apply the same settings to selected roles via `applyToRoles[]`. With `scope.type === "role"` writes the named role variant directly (requires `auth.sidebar.manage`); `applyToRoles[]` and `clearRoleIds[]` are rejected in this mode.',
      requestBody: {
        contentType: 'application/json',
        schema: sidebarPreferencesInputSchema,
      },
      responses: [
        { status: 200, description: 'Preferences saved', schema: sidebarPreferencesUpdateResponseSchema },
        { status: 400, description: 'Invalid payload', schema: sidebarErrorSchema },
        { status: 401, description: 'Unauthorized', schema: sidebarErrorSchema },
        { status: 403, description: 'Forbidden (empty organization scope or missing features for role-wide updates)', schema: sidebarErrorSchema },
        { status: 404, description: 'Role not found in current tenant scope', schema: sidebarErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: sidebarErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete a role sidebar variant',
      description: 'Removes the role variant for the current tenant + locale. Idempotent. Requires `auth.sidebar.manage`.',
      responses: [
        { status: 200, description: 'Variant deleted (or never existed)', schema: sidebarPreferencesDeleteResponseSchema },
        { status: 400, description: 'Missing roleId query parameter', schema: sidebarErrorSchema },
        { status: 401, description: 'Unauthorized', schema: sidebarErrorSchema },
        { status: 403, description: 'Forbidden (empty organization scope or missing features)', schema: sidebarErrorSchema },
        { status: 404, description: 'Role not found in current tenant scope', schema: sidebarErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: sidebarErrorSchema },
      ],
    },
  },
}
