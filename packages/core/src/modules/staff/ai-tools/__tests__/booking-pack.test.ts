type RunRequest = { method: string; path: string; query?: Record<string, unknown>; body?: Record<string, unknown> }

const mockRun = jest.fn<Promise<unknown>, [RunRequest]>()
const mockFindStatus = jest.fn()

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => ({
  createAiApiOperationRunner: () => ({ run: (request: RunRequest) => mockRun(request) }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => ({ id: 'resource-1', name: 'Room A' })),
}))

import bookingAiTools, { resolveAvailabilityRange } from '../booking-pack'
import { resolveBookingInteractionId } from '../../lib/bookingIdempotency'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const personId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const resourceId = '55555555-5555-4555-8555-555555555555'

const checkTool = bookingAiTools.find((tool) => tool.name === 'staff.check_availability')!
const bookTool = bookingAiTools.find((tool) => tool.name === 'staff.book_appointment')!

function context(overrides: Record<string, unknown> = {}) {
  return {
    tenantId,
    organizationId,
    userId: 'staff-user',
    userFeatures: ['staff.availability.view', 'customers.interactions.manage'],
    isSuperAdmin: false,
    container: {
      resolve: (name: string) => {
        if (name === 'customerInteractionReader') return { findInteractionStatus: mockFindStatus }
        if (name === 'em') return { fork() { return this } }
        return undefined
      },
    },
    ...overrides,
  } as never
}

const futureStart = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
futureStart.setUTCHours(10, 0, 0, 0)
const startIso = futureStart.toISOString()
const endIso = new Date(futureStart.getTime() + 30 * 60_000).toISOString()

function freeSlotsResponse(free: boolean) {
  return {
    success: true,
    statusCode: 200,
    data: free
      ? { slots: [{ start: startIso, end: endIso }], busy: [] }
      : { slots: [], busy: [{ start: startIso, end: endIso, kind: 'appointment' }] },
  }
}

const bookingInput = {
  personId,
  userId,
  start: startIso,
  title: 'Consultation',
  source: 'voice_agent',
  timezone: 'Europe/Warsaw',
}

beforeEach(() => {
  mockRun.mockReset()
  mockFindStatus.mockReset().mockResolvedValue(null)
})

describe('staff booking tools — declarations', () => {
  it('exposes check_availability read-only to external runtimes without a subject', () => {
    expect(checkTool.isMutation).toBe(false)
    expect(checkTool.requiredFeatures).toEqual(['staff.availability.view'])
    expect(checkTool.external).toMatchObject({ expose: true, subjectFree: true })
  })

  it('declares book_appointment as an approval-gated, subject-pinned mutation', () => {
    expect(bookTool.isMutation).toBe(true)
    expect(bookTool.isDestructive).toBe(false)
    expect(bookTool.requiredFeatures).toEqual(['staff.availability.view', 'customers.interactions.manage'])
    expect(bookTool.mcp).toEqual({ expose: true, approvalMode: 'queue' })
    expect(bookTool.external).toMatchObject({ expose: true, allowMutation: true, subjectArg: 'personId' })
    expect(bookTool.external?.subjectFree).toBeUndefined()
  })
})

describe('resolveAvailabilityRange', () => {
  it('resolves a local day in the requested timezone', () => {
    const range = resolveAvailabilityRange({ date: '2026-12-22', startTime: '09:00', endTime: '17:00', timezone: 'Europe/Warsaw' })
    expect(range?.from.toISOString()).toBe('2026-12-22T08:00:00.000Z')
    expect(range?.to.toISOString()).toBe('2026-12-22T16:00:00.000Z')
  })

  it('defaults to the whole local day', () => {
    const range = resolveAvailabilityRange({ date: '2026-12-22', timezone: 'UTC' })
    expect(range?.from.toISOString()).toBe('2026-12-22T00:00:00.000Z')
    expect(range?.to.toISOString()).toBe('2026-12-23T00:00:00.000Z')
  })

  it('rejects an inverted explicit range', () => {
    expect(resolveAvailabilityRange({ from: '2026-12-22T10:00:00Z', to: '2026-12-22T09:00:00Z', timezone: 'UTC' })).toBeNull()
  })
})

describe('staff.check_availability', () => {
  it('queries the free-slots route and returns local times', async () => {
    mockRun.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: { slots: [{ start: '2026-12-22T08:00:00.000Z', end: '2026-12-22T08:30:00.000Z' }], hasWorkingHours: true, calendarChecked: true },
    })
    const result = await checkTool.handler(
      checkTool.inputSchema.parse({ userId, date: '2026-12-22', startTime: '09:00', endTime: '12:00', timezone: 'Europe/Warsaw' }),
      context(),
    ) as { slots: Array<{ localTime: string; localDate: string }>; hasWorkingHours: boolean }
    expect(mockRun).toHaveBeenCalledWith(expect.objectContaining({
      method: 'GET',
      path: '/staff/availability/free-slots',
      query: expect.objectContaining({ userId, from: '2026-12-22T08:00:00.000Z', to: '2026-12-22T11:00:00.000Z', slotMinutes: 30, organizationId }),
    }))
    expect(result.slots).toEqual([expect.objectContaining({ localDate: '2026-12-22', localTime: '09:00' })])
    expect(result.hasWorkingHours).toBe(true)
  })

  it('requires a day or a range', () => {
    expect(() => checkTool.inputSchema.parse({ userId })).toThrow()
  })
})

describe('staff.book_appointment', () => {
  it('creates the interaction through the customers route with the caller-provided source and label', async () => {
    mockRun.mockImplementation(async (request) => {
      if (request.path === '/staff/availability/free-slots') return freeSlotsResponse(true)
      if (request.path === '/customers/interactions') return { success: true, statusCode: 201, data: { id: request.body?.id } }
      throw new Error(`unexpected ${request.path}`)
    })
    const result = await bookTool.handler({ ...bookingInput, appearanceIcon: 'lucide:phone', appearanceColor: '#112233', resourceId }, context()) as Record<string, unknown>
    const expectedId = resolveBookingInteractionId({ tenantId, organizationId, personId, userId, start: futureStart, source: 'voice_agent' }).id
    expect(result).toMatchObject({ ok: true, status: 'created', interactionId: expectedId, source: 'voice_agent' })
    const create = mockRun.mock.calls.map(([request]) => request).find((request) => request.method === 'POST')
    expect(create?.body).toMatchObject({
      id: expectedId,
      tenantId,
      organizationId,
      entityId: personId,
      interactionType: 'meeting',
      title: 'Consultation',
      status: 'planned',
      scheduledAt: startIso,
      durationMinutes: 30,
      ownerUserId: userId,
      source: 'voice_agent',
      appearanceIcon: 'lucide:phone',
      appearanceColor: '#112233',
      linkedEntities: [{ id: 'resource-1', type: 'resource', label: 'Room A' }],
    })
    const recheck = mockRun.mock.calls.map(([request]) => request).filter((request) => request.method === 'GET').at(-1)
    expect(recheck?.query).toMatchObject({ excludeInteractionIds: expectedId })
  })

  it('replays an open booking with the same natural key without writing', async () => {
    mockFindStatus.mockResolvedValue({ id: 'existing-id', status: 'planned' })
    const result = await bookTool.handler(bookingInput, context())
    expect(result).toMatchObject({ ok: true, status: 'replayed', interactionId: 'existing-id', interactionStatus: 'planned' })
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('replays an explicit idempotency key even when the booking was canceled', async () => {
    mockFindStatus.mockResolvedValue({ id: 'existing-id', status: 'canceled' })
    const result = await bookTool.handler({ ...bookingInput, idempotencyKey: 'call-42-attempt-1' }, context())
    expect(result).toMatchObject({ ok: true, status: 'replayed', interactionStatus: 'canceled' })
  })

  it('books a fresh record when the natural key points at a canceled booking', async () => {
    mockFindStatus.mockResolvedValue({ id: 'existing-id', status: 'canceled' })
    mockRun.mockImplementation(async (request) => {
      if (request.path === '/staff/availability/free-slots') return freeSlotsResponse(true)
      return { success: true, statusCode: 201, data: { id: request.body?.id } }
    })
    const result = await bookTool.handler(bookingInput, context()) as { ok: boolean; interactionId: string }
    expect(result.ok).toBe(true)
    expect(result.interactionId).not.toBe(resolveBookingInteractionId({ tenantId, organizationId, personId, userId, start: futureStart, source: 'voice_agent' }).id)
  })

  it('returns a structured conflict with alternatives instead of double-booking', async () => {
    mockRun.mockImplementation(async (request) => {
      if (request.query?.limit === 1) return freeSlotsResponse(false)
      return { success: true, statusCode: 200, data: { slots: [{ start: endIso, end: new Date(futureStart.getTime() + 60 * 60_000).toISOString() }] } }
    })
    const result = await bookTool.handler(bookingInput, context()) as Record<string, unknown>
    expect(result).toMatchObject({ ok: false, code: 'slot_unavailable' })
    expect(result.conflicts).toEqual([{ start: startIso, end: endIso, kind: 'appointment' }])
    expect(result.alternatives).toEqual([expect.objectContaining({ start: endIso })])
    expect(mockRun.mock.calls.some(([request]) => request.method === 'POST')).toBe(false)
  })

  it('cancels its own booking when a concurrent booking won the slot', async () => {
    let freeChecks = 0
    mockRun.mockImplementation(async (request) => {
      if (request.path === '/staff/availability/free-slots' && request.query?.limit === 1) {
        freeChecks += 1
        return freeSlotsResponse(freeChecks === 1)
      }
      if (request.path === '/staff/availability/free-slots') return { success: true, statusCode: 200, data: { slots: [] } }
      return { success: true, statusCode: 201, data: { id: request.body?.id ?? 'x' } }
    })
    const result = await bookTool.handler(bookingInput, context())
    expect(result).toMatchObject({ ok: false, code: 'slot_unavailable' })
    expect(mockRun.mock.calls.map(([request]) => request.path)).toContain('/customers/interactions/cancel')
  })

  it('refuses past start times', async () => {
    mockRun.mockResolvedValue({ success: true, statusCode: 200, data: { slots: [] } })
    const result = await bookTool.handler({ ...bookingInput, start: '2020-01-01T10:00:00Z' }, context())
    expect(result).toMatchObject({ ok: false, code: 'slot_in_past' })
  })

  it('fails closed when the customers calendar is not installed', async () => {
    const result = await bookTool.handler(bookingInput, context({ container: { resolve: () => undefined } }))
    expect(result).toMatchObject({ ok: false, code: 'calendar_unavailable' })
  })

  it('treats a create failure caused by a concurrent duplicate as a replay', async () => {
    mockRun.mockImplementation(async (request) => {
      if (request.path === '/staff/availability/free-slots') return freeSlotsResponse(true)
      return { success: false, statusCode: 500, error: 'duplicate' }
    })
    mockFindStatus.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'dup-id', status: 'planned' })
    const result = await bookTool.handler(bookingInput, context())
    expect(result).toMatchObject({ ok: true, status: 'replayed', interactionId: 'dup-id' })
  })

  it('rejects free-form source values', () => {
    expect(() => bookTool.inputSchema.parse({ ...bookingInput, source: 'Voice booking!' })).toThrow()
  })
})
