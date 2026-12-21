import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { organizationScopeRequiredResponse } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isInvalidScheduleValueError } from '@open-mercato/shared/lib/schedule/invalidScheduleValue'
import { buildScheduleValueErrorBody } from '../../../lib/schedule-value'
import { updateSyncScheduleSchema } from '../../../data/validators'
import type { SyncScheduleService } from '../../../lib/sync-schedule-service'
import { serializeSchedule } from '../serialize'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { scheduleWriteErrorResponse } from '../../../lib/schedule-write-error'

const paramsSchema = z.object({
  id: z.string().uuid(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
  PUT: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
  DELETE: { requireAuth: true, requireFeatures: ['data_sync.configure'] },
}

export const openApi = {
  tags: ['DataSync'],
  summary: 'Manage a sync schedule',
}

export async function GET(req: Request, ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const rawParams = (ctx.params && typeof (ctx.params as Promise<unknown>).then === 'function')
    ? await (ctx.params as Promise<{ id?: string }>)
    : (ctx.params as { id?: string } | undefined)

  const parsedParams = paramsSchema.safeParse(rawParams)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid schedule id' }, { status: 400 })
  }

  const scheduleService = container.resolve('dataSyncScheduleService') as SyncScheduleService
  const schedule = await scheduleService.getById(parsedParams.data.id, {
    organizationId,
    tenantId: auth.tenantId,
  })

  if (!schedule) {
    return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
  }

  return NextResponse.json(serializeSchedule(schedule))
}

function invalidPayloadResponse(error: z.ZodError) {
  return NextResponse.json({ error: 'Invalid payload', details: error.flatten() }, { status: 422 })
}

export async function PUT(req: Request, ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const rawParams = (ctx.params && typeof (ctx.params as Promise<unknown>).then === 'function')
    ? await (ctx.params as Promise<{ id?: string }>)
    : (ctx.params as { id?: string } | undefined)

  const parsedParams = paramsSchema.safeParse(rawParams)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid schedule id' }, { status: 400 })
  }

  const payload = await readJsonSafe(req)
  const parsed = updateSyncScheduleSchema.safeParse(payload)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)

  const scheduleService = container.resolve('dataSyncScheduleService') as SyncScheduleService
  const scope = { organizationId, tenantId: auth.tenantId }
  const current = await scheduleService.getById(parsedParams.data.id, scope)

  if (!current) {
    return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
  }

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
      resourceId: current.id,
      operation: 'update',
      mutationPayload: parsed.data,
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = updateSyncScheduleSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsed.data = updated.data
  }

  try {
    const schedule = await scheduleService.saveSchedule({
      id: current.id,
      integrationId: parsed.data.integrationId ?? current.integrationId,
      entityType: parsed.data.entityType ?? current.entityType,
      direction: parsed.data.direction ?? current.direction,
      scheduleType: parsed.data.scheduleType ?? current.scheduleType,
      scheduleValue: parsed.data.scheduleValue ?? current.scheduleValue,
      timezone: parsed.data.timezone ?? current.timezone,
      fullSync: parsed.data.fullSync ?? current.fullSync,
      isEnabled: parsed.data.isEnabled ?? current.isEnabled,
      expectedUpdatedAt: readOptimisticLockExpected(req),
    }, scope, container)

    await guardResult.runAfterSuccess(schedule.id)
    return NextResponse.json(serializeSchedule(schedule))
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (isInvalidScheduleValueError(error)) {
      return NextResponse.json(buildScheduleValueErrorBody(error.scheduleType), { status: 422 })
    }
    return scheduleWriteErrorResponse(error, {
      ...scope,
      operation: 'update',
      scheduleId: current.id,
      integrationId: current.integrationId,
    })
  }
}

export async function DELETE(req: Request, ctx: { params?: Promise<{ id?: string }> | { id?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    return organizationScopeRequiredResponse()
  }

  const rawParams = (ctx.params && typeof (ctx.params as Promise<unknown>).then === 'function')
    ? await (ctx.params as Promise<{ id?: string }>)
    : (ctx.params as { id?: string } | undefined)

  const parsedParams = paramsSchema.safeParse(rawParams)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid schedule id' }, { status: 400 })
  }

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
      resourceId: parsedParams.data.id,
      operation: 'delete',
      mutationPayload: null,
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  try {
    const deleted = await scheduleService.deleteSchedule(
      parsedParams.data.id,
      scope,
      container,
      readOptimisticLockExpected(req),
    )

    if (!deleted) {
      return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
    }

    await guardResult.runAfterSuccess()

    return NextResponse.json({ deleted: true })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    return scheduleWriteErrorResponse(error, {
      ...scope,
      operation: 'delete',
      scheduleId: parsedParams.data.id,
    })
  }
}
