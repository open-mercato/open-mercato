import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { staffFreeSlotsQuerySchema } from '../../../data/validators'
import { computeFreeSlots, loadFreeSlotBlockers, staffFreeSlotBusyKinds } from '../../../lib/freeSlots'

const logger = createLogger('staff').child({ component: 'api/availability/free-slots' })
const AVAILABILITY_VIEW = 'staff.availability.view'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [AVAILABILITY_VIEW] },
}

const periodSchema = z.object({ start: z.string().datetime(), end: z.string().datetime() })

const staffFreeSlotsResponseSchema = z.object({
  userId: z.string().uuid(),
  resourceId: z.string().uuid().nullable(),
  organizationId: z.string().uuid(),
  from: z.string().datetime(),
  to: z.string().datetime(),
  slotMinutes: z.number().int(),
  stepMinutes: z.number().int(),
  hasStaffProfile: z.boolean().describe('False when the user has no active staff profile in the organization; no working hours or leave are applied then.'),
  hasWorkingHours: z.boolean().describe('False when no availability schedule applies; the whole range is then treated as working time.'),
  calendarChecked: z.boolean().describe('False when the customers calendar is not installed, so existing appointments were not subtracted.'),
  slots: z.array(periodSchema),
  busy: z.array(periodSchema.extend({ kind: z.enum(staffFreeSlotBusyKinds) })),
  truncated: z.boolean(),
})

export type StaffFreeSlotsResponse = z.infer<typeof staffFreeSlotsResponseSchema>

export async function GET(request: Request, context?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  const fail = (status: number, key: string, fallback: string) =>
    NextResponse.json({ error: translate(key, fallback) }, { status })
  const auth = context?.auth ?? await getAuthFromRequest(request)
  if (!auth?.sub || !auth.tenantId) return fail(401, 'staff.errors.unauthorized', 'Unauthorized')

  const parsed = staffFreeSlotsQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!parsed.success) return fail(400, 'staff.errors.invalidInput', 'Invalid request')

  try {
    const query = parsed.data
    const from = new Date(query.from)
    const to = new Date(query.to)
    const container = await createRequestContainer()
    const em = (container.resolve<EntityManager>('em')).fork()
    const rbac = container.resolve<RbacService>('rbacService')
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
    if (!scope.tenantId) return fail(403, 'staff.errors.forbidden', 'Forbidden')
    const tenantId = scope.tenantId
    const scopedOrganizationIds = scope.filterIds ?? (scope.selectedId ? [scope.selectedId] : scope.allowedIds)
    const organizationId = query.organizationId ?? scope.selectedId ?? auth.orgId ?? null
    if (!organizationId) return fail(400, 'staff.availability.errors.organizationRequired', 'Organization context is required.')
    if (scopedOrganizationIds && !scopedOrganizationIds.includes(organizationId)) return fail(403, 'staff.errors.forbidden', 'Forbidden')

    const organizations = await findWithDecryption(em, Organization, {
      tenant: tenantId,
      deletedAt: null,
      ...(scopedOrganizationIds ? { id: { $in: scopedOrganizationIds } } : {}),
    }, { fields: ['id', 'ancestorIds'] }, { tenantId })
    const access = await rbac.resolveFeatureOrganizationAccess(auth.sub, [AVAILABILITY_VIEW], { tenantId })
    const permittedOrganizationIds = access.filterOrganizationIds(organizations)
    if (!permittedOrganizationIds.includes(organizationId)) return fail(403, 'staff.errors.forbidden', 'Forbidden')

    const loaded = await loadFreeSlotBlockers({
      container,
      em,
      tenantId,
      organizationId,
      busyOrganizationIds: permittedOrganizationIds,
      userId: query.userId,
      resourceId: query.resourceId ?? null,
      from,
      to,
      excludeInteractionIds: query.excludeInteractionIds ?? [],
    })
    if (query.resourceId && !loaded.resourceFound) {
      return fail(404, 'staff.availability.errors.resourceNotFound', 'Resource not found')
    }
    const stepMinutes = query.stepMinutes ?? query.slotMinutes
    const { slots, truncated } = computeFreeSlots({
      range: { start: from.getTime(), end: to.getTime() },
      blockers: loaded.blockers,
      slotMinutes: query.slotMinutes,
      stepMinutes,
      notBefore: query.includePast ? null : Date.now(),
      limit: query.limit,
    })
    const iso = (value: number) => new Date(value).toISOString()
    const body: StaffFreeSlotsResponse = {
      userId: query.userId,
      resourceId: query.resourceId ?? null,
      organizationId,
      from: from.toISOString(),
      to: to.toISOString(),
      slotMinutes: query.slotMinutes,
      stepMinutes,
      hasStaffProfile: loaded.hasStaffProfile,
      hasWorkingHours: loaded.hasWorkingHours,
      calendarChecked: loaded.calendarChecked,
      slots: slots.map((slot) => ({ start: iso(slot.start), end: iso(slot.end) })),
      busy: loaded.blockers.map((blocker) => ({ start: iso(blocker.start), end: iso(blocker.end), kind: blocker.kind })),
      truncated,
    }
    return NextResponse.json(body)
  } catch (error) {
    logger.error('Failed to compute staff free slots', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'staff', code: 'staff.availability_free_slots_failed' })
    return fail(500, 'staff.errors.internal', 'Internal server error')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Staff free slots',
  methods: {
    GET: {
      summary: 'List free booking slots for a staff member',
      description: 'Returns consecutive free slots (default 30 minutes) for one staff member, and optionally one resource, between `from` and `to` (at most 31 days). '
        + 'Busy time is the union of planner unavailability and time outside working hours, approved and pending leave, and open calendar interactions the user owns or attends (or that link the resource). '
        + 'Only times are returned, never the titles or subjects of busy appointments. Slot starts are aligned to `from` in `stepMinutes` increments and slots starting before now are omitted unless `includePast=true`.',
      query: staffFreeSlotsQuerySchema,
      responses: [{ status: 200, description: 'Free slots and busy periods', schema: staffFreeSlotsResponseSchema }],
      errors: [400, 401, 403, 404, 500].map((status) => ({ status, description: 'Free slot request failed', schema: z.object({ error: z.string() }) })),
    },
  },
}
