import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  crudHttpErrorToResponse,
  resolveAuthorizedSingleOrgScope,
} from '../../../../../lib/timesheetsAuthorizedOrgScope'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { StaffTimeEntry, StaffTimeEntrySegment } from '../../../../../data/entities'
import { staffTimeEntrySegmentCreateSchema } from '../../../../../data/validators'
import { assertTimeEntryUnlocked } from '../../../../../commands/timesheets-entries'
import { getOwnStaffMemberIds } from '../../../../../lib/staffMemberResolver'
import { assertTimeEntrySegmentRangeOrdered } from '../../../../../lib/timesheets/timeEntrySegmentRange'
import {
  STAFF_TIME_TRACKING_RESOURCE_KINDS,
  runStaffMutationGuardAfterSuccess,
  runStaffMutationGuards,
} from '../../../../guards'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitStaffEvent } from '../../../../../events'
import { runTimesheetInterceptors } from '../../../_shared/withTimesheetInterceptors'

const logger = createLogger('staff')

function extractEntryIdFromUrl(request?: Request): string | null {
  if (!request?.url) return null
  try {
    const url = new URL(request.url)
    const match = url.pathname.match(/\/time-entries\/([^/]+)\/segments/)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['staff.timesheets.manage_own'] },
}

export async function POST(req: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()
    if (!auth) throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const resolved = await resolveAuthorizedSingleOrgScope({
      container,
      scope,
      auth,
      request: req,
      translate,
    })
    const { tenantId, organizationId } = resolved

    const em = (container.resolve('em') as EntityManager).fork()
    const scopeCtx = { tenantId, organizationId }

    const entryId = extractEntryIdFromUrl(req)
    if (!entryId) {
      throw new CrudHttpError(400, { error: translate('staff.timesheets.errors.missingEntryId', 'Missing entry ID.') })
    }

    const rawBody = assertExplicitBodyScopeMatches(
      await readJsonSafe<Record<string, unknown>>(req, {}),
      { tenantId, organizationId },
      translate,
    ) as Record<string, unknown>

    const entry = await findOneWithDecryption(
      em,
      StaffTimeEntry,
      { id: entryId, tenantId, organizationId, deletedAt: null },
      {},
      scopeCtx,
    )
    if (!entry) {
      throw new CrudHttpError(404, { error: translate('staff.timesheets.errors.entryNotFound', 'Time entry not found.') })
    }

    const ownStaffMemberIds = await getOwnStaffMemberIds(em, resolved.scopedAuth.sub, tenantId, organizationId)
    if (!ownStaffMemberIds.includes(entry.staffMemberId)) {
      throw new CrudHttpError(403, { error: translate('staff.timesheets.errors.notOwner', 'You can only manage your own time entries.') })
    }

    const interceptors = await runTimesheetInterceptors({
      request: req,
      method: 'POST',
      scope: { container, userId: resolved.scopedAuth.sub, tenantId, organizationId },
      body: rawBody,
    })
    if (!interceptors.ok) return interceptors.response
    const { session } = interceptors

    const verifiedBody = assertExplicitBodyScopeMatches(
      session.body,
      { tenantId, organizationId },
      translate,
    ) as Record<string, unknown>
    const input = parseScopedCommandInput(
      staffTimeEntrySegmentCreateSchema,
      { ...verifiedBody, timeEntryId: entryId },
      {
        container,
        auth: resolved.scopedAuth,
        organizationScope: resolved.organizationScope,
        selectedOrganizationId: organizationId,
        organizationIds: resolved.organizationIds,
        request: req,
      },
      translate,
    )
    assertTimeEntrySegmentRangeOrdered(input.startedAt, input.endedAt, 'endedAt', translate)

    const guardResult = await runStaffMutationGuards(
      container,
      {
        tenantId,
        organizationId,
        userId: resolved.scopedAuth.sub,
        resourceKind: STAFF_TIME_TRACKING_RESOURCE_KINDS.timeEntrySegment,
        resourceId: entry.id,
        operation: 'create',
        requestMethod: req.method,
        requestHeaders: req.headers,
        mutationPayload: input as unknown as Record<string, unknown>,
      },
    )
    if (!guardResult.ok) {
      return NextResponse.json(
        guardResult.errorBody ?? { error: 'Operation blocked by guard' },
        { status: guardResult.errorStatus ?? 422 },
      )
    }

    // Create the segment inside a single transaction with a PESSIMISTIC_WRITE
    // lock on the parent time entry row, so segment writes serialize against
    // concurrent timer-stop / segment mutations that recompute the entry from a
    // shared snapshot (issue #2416).
    const segment = await em.transactional(async (trx) => {
      const lockedEntry = await findOneWithDecryption(
        trx,
        StaffTimeEntry,
        { id: entryId, tenantId, organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scopeCtx,
      )
      if (!lockedEntry) {
        throw new CrudHttpError(404, { error: translate('staff.timesheets.errors.entryNotFound', 'Time entry not found.') })
      }

      assertTimeEntryUnlocked(lockedEntry, translate)

      const segmentData = {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        timeEntryId: input.timeEntryId,
        startedAt: input.startedAt,
        endedAt: input.endedAt ?? null,
        segmentType: input.segmentType,
      }
      const created = trx.create(StaffTimeEntrySegment, segmentData as never)

      await trx.flush()
      return created
    })

    if (guardResult.afterSuccessCallbacks.length) {
      await runStaffMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
        tenantId,
        organizationId,
        userId: resolved.scopedAuth.sub,
        resourceKind: STAFF_TIME_TRACKING_RESOURCE_KINDS.timeEntrySegment,
        resourceId: segment.id,
        operation: 'create',
        requestMethod: req.method,
        requestHeaders: req.headers,
      })
    }

    void emitStaffEvent('staff.timesheets.time_entry_segment.created', {
      id: segment.id,
      timeEntryId: segment.timeEntryId,
      tenantId,
      organizationId,
    }, { persistent: true, ...organizationEventScope({ tenantId, organizationId }) }).catch((err) => {
      logger.error('staff.timesheets emit time_entry_segment.created failed', { err })
    })

    return session.respond(201, {
      id: segment.id,
      timeEntryId: segment.timeEntryId,
      startedAt: segment.startedAt,
      endedAt: segment.endedAt ?? null,
      segmentType: segment.segmentType,
      createdAt: segment.createdAt,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return crudHttpErrorToResponse(err)
    }
    const { translate } = await resolveTranslations()
    logger.error('staff.timesheets.time-entries.segments.create failed', { err })
    return NextResponse.json(
      { error: translate('staff.timesheets.errors.segmentCreate', 'Failed to create time entry segment.') },
      { status: 400 },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Add a segment to a time entry',
  methods: {
    POST: {
      summary: 'Add a segment to a time entry',
      description: 'Creates a new work or break segment for the specified time entry.',
      requestBody: {
        contentType: 'application/json',
        schema: staffTimeEntrySegmentCreateSchema,
      },
      responses: [
        {
          status: 201,
          description: 'Segment created',
          schema: z.object({
            id: z.string().uuid(),
            timeEntryId: z.string().uuid(),
            startedAt: z.string(),
            endedAt: z.string().nullable(),
            segmentType: z.enum(['work', 'break']),
            createdAt: z.string(),
          }),
        },
        { status: 404, description: 'Time entry not found', schema: z.object({ error: z.string() }) },
        { status: 400, description: 'Invalid payload or an endedAt earlier than startedAt', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
