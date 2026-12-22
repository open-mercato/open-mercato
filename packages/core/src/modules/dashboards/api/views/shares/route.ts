import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveDashboardOrganization } from '../../../lib/layoutScope'
import { NextResponse } from 'next/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { assertOptimisticLock, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { DashboardLayout, DashboardViewShare } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardViewShareUpdateSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { normalizeLayoutState } from '@open-mercato/core/modules/dashboards/lib/layoutState'
import { isOrganizationShare, planViewShares, summarizeViewShares } from '@open-mercato/core/modules/dashboards/lib/viewShares'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../openapi'
import { dashboardsErrorResponse } from '../../../lib/apiErrors'

const SHARE_FEATURE = 'dashboards.views.share'
const SET_DEFAULT_FEATURE = 'dashboards.views.set-default'
const SHARE_ORGANIZATION_FEATURE = 'dashboards.views.share-organization'
const RESOURCE_KIND = 'dashboards.viewShares'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [SHARE_FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [SHARE_FEATURE] },
}

type ShareScope = { tenantId: string | null; organizationId: string | null }

// The version of a view's recipient list is the newest change among its rows. A view with no
// rows carries the reserved not-yet-saved version, so removing every recipient or sharing for the
// first time is a change a writer holding an older copy cannot overwrite.
const NEVER_SHARED_VERSION = OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION

function resolveShareVersion(rows: DashboardViewShare[]): string {
  let newest = 0
  for (const row of rows) newest = Math.max(newest, (row.updatedAt ?? row.createdAt).getTime())
  return rows.length > 0 ? new Date(newest).toISOString() : NEVER_SHARED_VERSION
}

async function loadOwnerShareRows(em: EntityManager, ownerUserId: string, presetId: string, scope: ShareScope) {
  return await findWithDecryption(em, DashboardViewShare, {
    ownerUserId,
    presetId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    hiddenAt: null,
    deletedAt: null,
  }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)

  const url = new URL(req.url)
  const presetId = url.searchParams.get('presetId')
  const listAll = !presetId && parseBooleanToken(url.searchParams.get('all')) === true
  if (!presetId && !listAll) return await dashboardsErrorResponse('dashboards.errors.preset_id_required', 'presetId is required', 400)

  const container = await createRequestContainer()
  // Keep share lookups and writes separate from any pending owner layout changes.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as RbacService
  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId }
  if (!(await rbac.userHasAllFeatures(String(auth.sub), [SHARE_FEATURE], scope))) {
    return await dashboardsErrorResponse('api.errors.forbidden', 'Forbidden', 403)
  }

  const ownerUserId = await resolveUserDataSubject(em, auth)
  if (!ownerUserId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  if (!presetId) {
    const ownRows = await findWithDecryption(em, DashboardViewShare, {
      ownerUserId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      hiddenAt: null,
      deletedAt: null,
    }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId })
    return NextResponse.json({
      views: summarizeViewShares(ownRows),
      canShareEveryone: await rbac.userHasAllFeatures(String(auth.sub), [SHARE_ORGANIZATION_FEATURE], scope),
    })
  }
  const rows = await loadOwnerShareRows(em, ownerUserId, presetId, scope)
  return NextResponse.json({
    presetId,
    userIds: rows.map((row) => row.recipientUserId).filter((value): value is string => !!value),
    roleIds: rows.map((row) => row.recipientRoleId).filter((value): value is string => !!value),
    everyone: rows.some(isOrganizationShare),
    isDefault: rows.some((row) => row.isDefault),
    version: resolveShareVersion(rows),
    canSetDefault: await rbac.userHasAllFeatures(String(auth.sub), [SET_DEFAULT_FEATURE], scope),
    canShareEveryone: await rbac.userHasAllFeatures(String(auth.sub), [SHARE_ORGANIZATION_FEATURE], scope),
  })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)

  const body = await readJsonSafe(req, null)
  const parsed = dashboardViewShareUpdateSchema.safeParse(body)
  if (!parsed.success) {
    return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: parsed.error.issues })
  }

  const container = await createRequestContainer()
  // Keep share lookups and writes separate from any pending owner layout changes.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as RbacService
  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId }
  if (!(await rbac.userHasAllFeatures(String(auth.sub), [SHARE_FEATURE], scope))) {
    return await dashboardsErrorResponse('api.errors.forbidden', 'Forbidden', 403)
  }

  const ownerUserId = await resolveUserDataSubject(em, auth)
  if (!ownerUserId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId, userId: auth.sub },
    input: {
      resourceKind: RESOURCE_KIND,
      resourceId: parsed.data.presetId,
      operation: 'update',
      mutationPayload: parsed.data,
    },
  })
  if (!guardResult.ok) return guardResult.response
  if (guardResult.modifiedPayload) {
    const updated = dashboardViewShareUpdateSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) {
      return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: updated.error.issues })
    }
    parsed.data = updated.data
  }

  const canSetDefault = await rbac.userHasAllFeatures(String(auth.sub), [SET_DEFAULT_FEATURE], scope)
  const isDefault = canSetDefault ? parsed.data.isDefault : false
  const canShareEveryone = await rbac.userHasAllFeatures(String(auth.sub), [SHARE_ORGANIZATION_FEATURE], scope)
  const everyone = canShareEveryone ? parsed.data.everyone : false
  const presetId = parsed.data.presetId
  const userIds = parsed.data.userIds.filter((id) => id !== ownerUserId)
  const roleIds = parsed.data.roleIds
  const expectedVersion = readOptimisticLockExpected(req)

  // Replacements of one owner run one at a time on the owner's locked layout row, and each plans
  // its changes on the rows as they are inside the transaction, so two writers never merge their
  // recipient lists. A writer that loaded an older version answers 409.
  let version: string
  try {
    const outcome = await em.transactional(async (tem) => {
      const layout = await findOneWithDecryption(tem, DashboardLayout, {
        userId: ownerUserId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
      }, { lockMode: LockMode.PESSIMISTIC_WRITE }, { tenantId: scope.tenantId, organizationId: scope.organizationId })
      const hasPreset = !!layout && (normalizeLayoutState(layout.layoutJson).presets ?? []).some((preset) => preset.id === presetId)
      if (!hasPreset) return null

      const existing = await loadOwnerShareRows(tem, ownerUserId, presetId, scope)
      assertOptimisticLock({
        resourceKind: RESOURCE_KIND,
        resourceId: presetId,
        expected: expectedVersion,
        current: resolveShareVersion(existing),
      })

      const plan = planViewShares(existing, { userIds, roleIds, everyone })
      const now = new Date()
      for (const row of plan.remove) tem.remove(row)
      for (const row of plan.keep) {
        row.isDefault = isDefault
        row.updatedAt = now
      }
      const base = { tenantId: scope.tenantId, organizationId: scope.organizationId, ownerUserId, presetId, isDefault, createdAt: now, updatedAt: now }
      if (plan.addEveryone) tem.persist(tem.create(DashboardViewShare, { ...base, recipientUserId: null, recipientRoleId: null }))
      for (const userId of plan.addUserIds) tem.persist(tem.create(DashboardViewShare, { ...base, recipientUserId: userId, recipientRoleId: null }))
      for (const roleId of plan.addRoleIds) tem.persist(tem.create(DashboardViewShare, { ...base, recipientUserId: null, recipientRoleId: roleId }))
      await tem.flush()
      const stored = plan.keep.length + plan.addUserIds.length + plan.addRoleIds.length + (plan.addEveryone ? 1 : 0)
      return { version: stored > 0 ? now.toISOString() : NEVER_SHARED_VERSION }
    })
    if (!outcome) return await dashboardsErrorResponse('dashboards.errors.view_not_found', 'View not found', 404)
    version = outcome.version
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  await guardResult.runAfterSuccess()

  return NextResponse.json({
    ok: true,
    presetId,
    userIds,
    roleIds,
    everyone,
    isDefault,
    canSetDefault,
    canShareEveryone,
    version,
  })
}

const sharesGetDoc: OpenApiMethodDoc = {
  summary: 'List recipients of a shared dashboard view',
  description: 'Returns the users and roles the authenticated owner shared the given view with, whether it is open to the whole organization, and `version`, to send back in the optimistic lock header when replacing the recipients. With `all=true` instead of `presetId` it returns `views`, a map of every shared view of the owner to its audience (`organization` or `selected`), and `canShareEveryone`.',
  tags: [dashboardsTag],
  responses: [
    { status: 200, description: 'Current share recipients for the view.' },
  ],
  errors: [
    { status: 400, description: 'Missing view identifier', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to share views', schema: dashboardsErrorSchema },
  ],
}

const sharesPutDoc: OpenApiMethodDoc = {
  summary: 'Replace recipients of a shared dashboard view',
  description: 'Declaratively sets the recipient users/roles, the whole-organization flag (needs `dashboards.views.share-organization`, otherwise ignored) and the default flag for one of the owner\'s saved views.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: dashboardViewShareUpdateSchema,
    description: 'View id plus the full recipient set. Scope is derived from the authenticated session.',
  },
  responses: [
    { status: 200, description: 'Share recipients saved.' },
  ],
  errors: [
    { status: 400, description: 'Invalid payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to share views', schema: dashboardsErrorSchema },
    { status: 404, description: 'View not found', schema: dashboardsErrorSchema },
    { status: 409, description: 'The recipients changed since the caller loaded them (version sent in the optimistic lock header)', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Manage dashboard view sharing',
  methods: {
    GET: sharesGetDoc,
    PUT: sharesPutDoc,
  },
}
