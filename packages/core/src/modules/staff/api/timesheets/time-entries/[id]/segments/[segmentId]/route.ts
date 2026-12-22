import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { StaffTimeEntry, StaffTimeEntrySegment } from '../../../../../../data/entities'
import { staffTimeEntrySegmentUpdateSchema } from '../../../../../../data/validators'
import { assertTimeEntryUnlocked } from '../../../../../../commands/timesheets-entries'
import { getOwnStaffMemberIds } from '../../../../../../lib/staffMemberResolver'
import { assertTimeEntrySegmentRangeOrdered } from '../../../../../../lib/timesheets/timeEntrySegmentRange'
import { emitStaffEvent } from '../../../../../../events'
import { runTimesheetInterceptors } from '../../../../_shared/withTimesheetInterceptors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  STAFF_TIME_TRACKING_RESOURCE_KINDS,
  runStaffMutationGuardAfterSuccess,
  runStaffMutationGuards,
} from '../../../../../guards'

const logger = createLogger('staff').child({ component: 'api/timesheets/time-entries/segments' })

const routeMetadata = {
  PATCH: { requireAuth: true, requireFeatures: ['staff.timesheets.manage_own'] },
}

export const metadata = routeMetadata

function extractIdsFromUrl(request?: Request): { entryId: string; segmentId: string } | null {
  if (!request?.url) return null
  try {
    const url = new URL(request.url)
    const match = url.pathname.match(/\/time-entries\/([^/]+)\/segments\/([^/]+)/)
    if (!match?.[1] || !match?.[2]) return null
    return { entryId: match[1], segmentId: match[2] }
  } catch {
    return null
  }
}

export async function PATCH(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const ids = extractIdsFromUrl(req)
  if (!ids) {
    return NextResponse.json({ error: 'Segment id is required' }, { status: 400 })
  }

  const rawBody = await readJsonSafe<Record<string, unknown>>(req, null)
  if (!rawBody) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const tenantId = scope?.tenantId ?? auth.tenantId ?? null
  const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
  if (!tenantId || !organizationId) {
    return NextResponse.json({ error: 'Missing tenant or organization scope.' }, { status: 400 })
  }

  const interceptors = await runTimesheetInterceptors({
    request: req,
    method: 'PATCH',
    scope: { container, userId: auth.sub, tenantId, organizationId },
    body: rawBody,
  })
  if (!interceptors.ok) return interceptors.response
  const { session } = interceptors

  const parsed = staffTimeEntrySegmentUpdateSchema.safeParse({ ...session.body, id: ids.segmentId })
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', details: parsed.error.flatten() }, { status: 400 })
  }

  const em = (container.resolve('em') as EntityManager).fork()
  const scopeCtx = { tenantId, organizationId }

  const entry = await findOneWithDecryption(em, StaffTimeEntry, { id: ids.entryId, tenantId, organizationId, deletedAt: null }, {}, scopeCtx)
  if (!entry) {
    return NextResponse.json({ error: 'Time entry not found' }, { status: 404 })
  }

  const ownStaffMemberIds = await getOwnStaffMemberIds(em, auth.sub, tenantId, organizationId)
  if (!ownStaffMemberIds.includes(entry.staffMemberId)) {
    return NextResponse.json({ error: 'You can only manage your own time entries.' }, { status: 403 })
  }

  const segment = await findOneWithDecryption(em, StaffTimeEntrySegment, {
    id: ids.segmentId,
    timeEntryId: ids.entryId,
    tenantId,
    organizationId,
    deletedAt: null,
  }, {}, scopeCtx)

  if (!segment) {
    return NextResponse.json({ error: 'Segment not found' }, { status: 404 })
  }

  const guardResult = await runStaffMutationGuards(
    container,
    {
      tenantId,
      organizationId,
      userId: auth.sub ?? '',
      resourceKind: STAFF_TIME_TRACKING_RESOURCE_KINDS.timeEntrySegment,
      resourceId: segment.id,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: parsed.data as unknown as Record<string, unknown>,
    },
  )
  if (!guardResult.ok) {
    return NextResponse.json(
      guardResult.errorBody ?? { error: 'Operation blocked by guard' },
      { status: guardResult.errorStatus ?? 422 },
    )
  }

  // Apply the segment edit inside a single transaction with a PESSIMISTIC_WRITE
  // lock on the parent time entry row, re-loading the segment under the lock so
  // concurrent segment edits / timer-stop recomputes on the same entry serialize
  // instead of racing on a shared in-memory snapshot (issue #2416).
  let updatedSegment: StaffTimeEntrySegment
  const { translate } = await resolveTranslations()
  try {
    updatedSegment = await em.transactional(async (trx) => {
      const lockedEntry = await findOneWithDecryption(
        trx,
        StaffTimeEntry,
        { id: ids.entryId, tenantId, organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scopeCtx,
      )
      if (!lockedEntry) {
        throw new CrudHttpError(404, { error: 'Time entry not found' })
      }

      const lockedSegment = await findOneWithDecryption(
        trx,
        StaffTimeEntrySegment,
        { id: ids.segmentId, timeEntryId: ids.entryId, tenantId, organizationId, deletedAt: null },
        {},
        scopeCtx,
      )
      if (!lockedSegment) {
        throw new CrudHttpError(404, { error: 'Segment not found' })
      }

      assertTimeEntryUnlocked(lockedEntry, translate)

      if (parsed.data.startedAt !== undefined || parsed.data.endedAt !== undefined) {
        assertTimeEntrySegmentRangeOrdered(
          parsed.data.startedAt ?? lockedSegment.startedAt,
          parsed.data.endedAt !== undefined ? parsed.data.endedAt : lockedSegment.endedAt,
          parsed.data.endedAt === undefined ? 'startedAt' : 'endedAt',
          translate,
        )
      }

      if (parsed.data.startedAt !== undefined) {
        lockedSegment.startedAt = parsed.data.startedAt
      }
      if (parsed.data.endedAt !== undefined) {
        lockedSegment.endedAt = parsed.data.endedAt ?? null
      }
      if (parsed.data.segmentType !== undefined) {
        lockedSegment.segmentType = parsed.data.segmentType
      }

      await trx.flush()
      return lockedSegment
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    throw err
  }

  if (guardResult.afterSuccessCallbacks.length) {
    await runStaffMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
      tenantId,
      organizationId,
      userId: auth.sub ?? '',
      resourceKind: STAFF_TIME_TRACKING_RESOURCE_KINDS.timeEntrySegment,
      resourceId: updatedSegment.id,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
    })
  }

  void emitStaffEvent('staff.timesheets.time_entry_segment.updated', {
    id: updatedSegment.id,
    timeEntryId: updatedSegment.timeEntryId,
    tenantId,
    organizationId,
  }, { persistent: true, ...organizationEventScope({ tenantId, organizationId }) }).catch((err) => {
    logger.error('staff.timesheets emit time_entry_segment.updated failed', { err })
  })

  return session.respond(200, {
    ok: true,
    item: {
      id: updatedSegment.id,
      timeEntryId: updatedSegment.timeEntryId,
      startedAt: updatedSegment.startedAt,
      endedAt: updatedSegment.endedAt,
      segmentType: updatedSegment.segmentType,
      createdAt: updatedSegment.createdAt,
      updatedAt: updatedSegment.updatedAt,
    },
  })
}

const errorSchema = z.object({ error: z.string() })
const segmentResponseSchema = z.object({
  ok: z.literal(true),
  item: z.object({
    id: z.string(),
    timeEntryId: z.string(),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    segmentType: z.enum(['work', 'break']),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Time entry segment management',
  methods: {
    PATCH: {
      summary: 'Update a time entry segment',
      description: 'Updates fields on an existing time entry segment (startedAt, endedAt, segmentType).',
      requestBody: {
        contentType: 'application/json',
        schema: staffTimeEntrySegmentUpdateSchema.omit({ id: true }),
      },
      responses: [
        { status: 200, description: 'Segment updated successfully', schema: segmentResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload, missing segment id, or an endedAt earlier than startedAt', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Segment not found', schema: errorSchema },
      ],
    },
  },
}
