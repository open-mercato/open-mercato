import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createSyncScheduleSchema, listSyncSchedulesQuerySchema } from '../../data/validators'
import type { SyncScheduleService } from '../../lib/sync-schedule-service'
import { serializeSchedule } from './serialize'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isInvalidScheduleValueError } from '@open-mercato/shared/lib/schedule/invalidScheduleValue'
import { buildScheduleValueErrorBody } from '../../lib/schedule-value'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { scheduleWriteErrorResponse } from '../../lib/schedule-write-error'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
  POST: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
}

export const openApi = {
  tags: ['DataSync'],
  summary: 'List or create sync schedules',
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const url = new URL(req.url)
  const parsed = listSyncSchedulesQuerySchema.safeParse({
    integrationId: url.searchParams.get('integrationId') ?? undefined,
    entityType: url.searchParams.get('entityType') ?? undefined,
    direction: url.searchParams.get('direction') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })

  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query', details: parsed.error.flatten() }, { status: 400 })
  }

  const scheduleService = container.resolve('dataSyncScheduleService') as SyncScheduleService
  const scope = { organizationId, tenantId: auth.tenantId }
  const { items, total } = await scheduleService.listSchedules(parsed.data, scope)

  return NextResponse.json({
    items: items.map(serializeSchedule),
    total,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    totalPages: Math.max(1, Math.ceil(total / parsed.data.pageSize)),
  })
}

function invalidPayloadResponse(error: ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 422 })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const payload = await readJsonSafe(req)
  const parsed = createSyncScheduleSchema.safeParse(payload)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)

  const scheduleService = container.resolve('dataSyncScheduleService') as SyncScheduleService
  const scope = { organizationId, tenantId: auth.tenantId }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: auth.tenantId,
      organizationId: scope.organizationId,
      userId: auth.sub,
    },
    input: {
      resourceKind: 'data_sync.schedule',
      resourceId: scope.organizationId,
      operation: 'create',
      mutationPayload: parsed.data,
    },
    legacyOperation: 'create',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = createSyncScheduleSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsed.data = updated.data
  }

  try {
    const schedule = await scheduleService.saveSchedule({
      ...parsed.data,
      expectedUpdatedAt: readOptimisticLockExpected(req),
    }, scope, container)

    await guardResult.runAfterSuccess(schedule.id)

    return NextResponse.json(serializeSchedule(schedule), { status: 201 })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (isInvalidScheduleValueError(error)) {
      return NextResponse.json(buildScheduleValueErrorBody(error.scheduleType), { status: 422 })
    }
    return scheduleWriteErrorResponse(error, {
      ...scope,
      operation: 'create',
      integrationId: parsed.data.integrationId,
    })
  }
}
