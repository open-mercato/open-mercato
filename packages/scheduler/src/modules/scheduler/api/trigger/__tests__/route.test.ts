import { NextRequest } from 'next/server'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import type { TriggerScheduleResult } from '../../../commands/trigger'

const scheduleId = '44444444-4444-4444-8444-444444444444'
const userId = '33333333-3333-4333-8333-333333333333'
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'

const commandBusExecuteMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
<<<<<<< HEAD
=======
const resolveScopeForRequestMock = jest.fn()
const reportErrorMock = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()

const mockLogger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: (...args: unknown[]) => mockLoggerWarn(...args),
  error: (...args: unknown[]) => mockLoggerError(...args),
  child: () => mockLogger,
}
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: commandBusExecuteMock }
    return {}
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

<<<<<<< HEAD
=======
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => mockLogger,
}))

>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))
import { POST } from '../route'

function request(body: unknown = { id: scheduleId }): NextRequest {
  return new NextRequest('http://localhost/api/scheduler/trigger', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function outcome(partial: Partial<TriggerScheduleResult>): TriggerScheduleResult {
  return {
    scheduleId,
    scheduleName: null,
    targetType: null,
    target: null,
    outcome: 'enqueued',
    queueJobId: null,
    error: null,
    ...partial,
  }
}

describe('POST /api/scheduler/trigger', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
  })

  it('answers 401 without dispatching the command when there is no actor', async () => {
    getAuthFromRequestMock.mockResolvedValue(null)

    const response = await POST(request())

    expect(response.status).toBe(401)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('answers 400 without dispatching the command when the body is malformed', async () => {
    const response = await POST(request({ id: 'not-a-uuid' }))

    expect(response.status).toBe(400)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('dispatches a module-registered schedule id that lacks RFC 4122 version/variant bits', async () => {
    const moduleScheduleId = 'a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6'
    commandBusExecuteMock.mockResolvedValue({
      result: outcome({ scheduleId: moduleScheduleId, queueJobId: 'job-1' }),
    })

    const response = await POST(request({ id: moduleScheduleId }))

    expect(response.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'scheduler.jobs.trigger',
      expect.objectContaining({ input: { id: moduleScheduleId } }),
    )
  })

  it.each([
    ['enqueued' as const, 200],
    ['not_found' as const, 404],
    ['forbidden' as const, 403],
    ['strategy_unsupported' as const, 400],
    ['failed' as const, 400],
  ])('maps the %s outcome to HTTP %i', async (value, status) => {
    commandBusExecuteMock.mockResolvedValue({
      result: outcome({ outcome: value, queueJobId: value === 'enqueued' ? 'job-1' : null }),
    })

    const response = await POST(request())

    expect(response.status).toBe(status)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'scheduler.jobs.trigger',
      expect.objectContaining({ input: { id: scheduleId } }),
    )
  })

  it('returns the queue job id on a successful enqueue', async () => {
    commandBusExecuteMock.mockResolvedValue({
      result: outcome({ outcome: 'enqueued', queueJobId: 'job-1' }),
    })

    const response = await POST(request())

    expect(await response.json()).toEqual(expect.objectContaining({ ok: true, jobId: 'job-1' }))
  })

  it('surfaces the failure reason a failed outcome carries', async () => {
    commandBusExecuteMock.mockResolvedValue({
      result: outcome({ outcome: 'failed', error: 'Redis unavailable' }),
    })

    const response = await POST(request())

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Redis unavailable' })
  })

  // A `before` interceptor can block the dispatch with a deliberate status and body;
  // flattening that to the generic 400 would make a business rejection look like a
  // malformed request, unlike every CRUD route.
  it('passes an interceptor rejection through with its own status and body', async () => {
    commandBusExecuteMock.mockRejectedValue(
      new CommandInterceptorError('Period is closed', {
        status: 409,
        body: { error: 'Period is closed', reason: 'locked-period' },
      }),
    )

    const response = await POST(request())

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'Period is closed', reason: 'locked-period' })
  })

  it('keeps the generic 400 for an interceptor rejection that declares no status', async () => {
    commandBusExecuteMock.mockRejectedValue(new CommandInterceptorError('Blocked'))

    const response = await POST(request())

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Blocked' })
  })

<<<<<<< HEAD
  it('answers 400 when the bus throws after the enqueue, e.g. a failing audit store', async () => {
    commandBusExecuteMock.mockRejectedValue(new Error('action log write failed'))
=======
  it('answers 500 when the bus throws after the enqueue, e.g. a failing audit store', async () => {
    const marker = 'INTERNAL_MARKER_SCHED_13957_pg_dsn_secret'
    const unexpectedError = new Error(`action log write failed: ${marker}`)
    commandBusExecuteMock.mockRejectedValue(unexpectedError)
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))

    const response = await POST(request())
    const body = await response.json()

<<<<<<< HEAD
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'action log write failed' })
=======
    expect(response.status).toBe(500)
    expect(body).toEqual({ error: 'Failed to trigger schedule' })
    expect(JSON.stringify(body)).not.toContain(marker)
    expect(mockLoggerError).toHaveBeenCalledWith('Manual trigger failed', { err: unexpectedError })
    expect(reportErrorMock).toHaveBeenCalledWith(unexpectedError, {
      module: 'scheduler',
      code: 'scheduler.trigger_failed',
    })
  })

  it('still returns a masked 500 when telemetry reporting throws', async () => {
    const marker = 'INTERNAL_MARKER_SCHED_TELEM_13957'
    commandBusExecuteMock.mockRejectedValueOnce(new Error(`boom ${marker}`))
    reportErrorMock.mockImplementationOnce(() => {
      throw new Error('telemetry sink offline')
    })

    const response = await POST(request())
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toEqual({ error: 'Failed to trigger schedule' })
    expect(JSON.stringify(body)).not.toContain(marker)
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'Failed to report manual trigger error to telemetry',
      expect.objectContaining({ err: expect.any(Error) }),
    )
  })

  it('resolves organization scope for the request and passes it into the command context', async () => {
    const resolvedScope = {
      tenantId,
      selectedId: secondaryOrganizationId,
      filterIds: [secondaryOrganizationId],
      allowedIds: [organizationId, secondaryOrganizationId],
    }
    resolveScopeForRequestMock.mockResolvedValueOnce(resolvedScope)
    commandBusExecuteMock.mockResolvedValue({
      result: outcome({ outcome: 'enqueued', queueJobId: 'job-2' }),
    })

    const req = request()
    const response = await POST(req)

    expect(response.status).toBe(200)
    expect(resolveScopeForRequestMock).toHaveBeenCalledWith({
      auth: { sub: userId, tenantId, orgId: organizationId },
      request: req,
    })
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'scheduler.jobs.trigger',
      expect.objectContaining({
        input: { id: scheduleId },
        ctx: expect.objectContaining({
          auth: expect.objectContaining({ sub: userId, tenantId, orgId: secondaryOrganizationId }),
          organizationScope: resolvedScope,
          selectedOrganizationId: secondaryOrganizationId,
          organizationIds: [secondaryOrganizationId],
        }),
      }),
    )
  })

  it('passes null organizationIds for an explicit unrestricted All organizations scope', async () => {
    const allOrgsScope = {
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    }
    resolveScopeForRequestMock.mockResolvedValueOnce(allOrgsScope)
    commandBusExecuteMock.mockResolvedValue({
      result: outcome({ outcome: 'enqueued', queueJobId: 'job-3' }),
    })

    const response = await POST(request())

    expect(response.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'scheduler.jobs.trigger',
      expect.objectContaining({
        ctx: expect.objectContaining({
          auth: expect.objectContaining({ orgId: null }),
          organizationScope: allOrgsScope,
          selectedOrganizationId: null,
          organizationIds: null,
        }),
      }),
    )
  })

  it('fails closed with 500 without dispatching the command when organizationScopeService fails', async () => {
    const scopeError = new Error('private scope backend connection error')
    resolveScopeForRequestMock.mockRejectedValueOnce(scopeError)

    const response = await POST(request())
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toEqual({ error: 'Failed to trigger schedule' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(reportErrorMock).toHaveBeenCalledWith(scopeError, {
      module: 'scheduler',
      code: 'scheduler.trigger_scope_resolution_failed',
    })
  })

  it('rejects a rejected organization selection with 422 before dispatching the trigger command', async () => {
    resolveScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [secondaryOrganizationId],
      allowedIds: [secondaryOrganizationId],
      selectionRejected: true,
    })

    const response = await POST(request())
    const body = await response.json()

    expect(response.status).toBe(422)
    expect(body).toMatchObject({ code: 'organization_selection_invalid' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
>>>>>>> 45714a6aca (fix(security): mask unexpected route errors across scheduler, forms, workflows, notifications, eudr, and search (#14582))
  })
})
