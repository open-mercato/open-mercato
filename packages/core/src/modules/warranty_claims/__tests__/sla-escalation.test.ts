import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  addBusinessMillis,
  businessMillisBetween,
  slaProgressPct,
  slaProgressPctFromDue,
  type BusinessHoursConfig,
} from '../lib/businessHours'
import {
  isSlaEscalationCandidate,
  parseEscalationTiers,
  tiersToFire,
  type EscalationTier,
} from '../lib/escalation'
import type { WarrantyClaim } from '../data/entities'
import type { WarrantyClaimEffectiveSettings } from '../lib/settings'

const emitWarrantyClaimsEventMock = jest.fn<Promise<void>, [string, unknown, unknown?]>()
const resolveEffectiveWarrantyClaimSettingsMock = jest.fn<Promise<WarrantyClaimEffectiveSettings>, [unknown, unknown]>()
const enforceWithGuardsMock = jest.fn<Promise<void>, [unknown, Record<string, unknown>]>()
const createNotificationMock = jest.fn()
const createForFeatureNotificationMock = jest.fn()
const notificationServiceMock = {
  create: createNotificationMock,
  createForFeature: createForFeatureNotificationMock,
}

let mockClaims: WarrantyClaim[] = []
let mockSignals: Array<Record<string, unknown>> = []

jest.mock('../events', () => ({
  emitWarrantyClaimsEvent: (eventId: string, payload: unknown, options?: unknown) =>
    emitWarrantyClaimsEventMock(eventId, payload, options),
}))

jest.mock('../lib/settings', () => ({
  resolveEffectiveWarrantyClaimSettings: (em: unknown, scope: unknown) =>
    resolveEffectiveWarrantyClaimSettingsMock(em, scope),
}))

jest.mock('../../notifications/lib/notificationBuilder', () => ({
  buildFeatureNotificationFromType: jest.fn((_type, input) => input),
  buildNotificationFromType: jest.fn((_type, input) => input),
}))

jest.mock('../notifications', () => ({
  notificationTypes: [{ type: 'warranty_claims.claim.escalated' }],
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: (container: unknown, input: Record<string, unknown>) =>
    enforceWithGuardsMock(container, input),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, phases: Array<() => unknown | Promise<unknown>>) => {
    for (const phase of phases) {
      await phase()
    }
  },
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (_em: unknown, entity: { name?: string }, where: Record<string, unknown>) =>
    entity?.name === 'WarrantyClaimSlaSignal'
      ? mockSignals.find((signal) => Object.entries(where).every(([key, value]) => signal[key] === value)) ?? null
      : mockClaims[0] ?? null,
  findWithDecryption: async (_em: unknown, entity: { name?: string }) =>
    entity?.name === 'WarrantyClaimSlaSignal'
      ? mockSignals.filter((signal) => !signal.publishedAt)
      : mockClaims,
}))

import handleSlaEscalationSweep from '../workers/sla-escalation-sweep'
import { transitionClaimCommand } from '../commands/claims'

const HOUR_MS = 60 * 60 * 1000

const utcWorkweek: BusinessHoursConfig = {
  timezone: 'UTC',
  week: {
    mon: [{ start: '09:00', end: '17:00' }],
    tue: [{ start: '09:00', end: '17:00' }],
    wed: [{ start: '09:00', end: '17:00' }],
    thu: [{ start: '09:00', end: '17:00' }],
    fri: [{ start: '09:00', end: '17:00' }],
  },
}

describe('warranty claim SLA escalation helpers', () => {
  test('businessMillisBetween falls back to wall-clock elapsed time without a config', () => {
    expect(businessMillisBetween(
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-01T02:30:00.000Z'),
      null,
    )).toBe(2.5 * HOUR_MS)
  })

  test('businessMillisBetween skips weekends and configured holidays', () => {
    const start = new Date('2026-01-02T16:00:00.000Z')
    const end = new Date('2026-01-05T10:00:00.000Z')

    expect(businessMillisBetween(start, end, utcWorkweek)).toBe(2 * HOUR_MS)
    expect(businessMillisBetween(start, end, {
      ...utcWorkweek,
      holidays: ['2026-01-05'],
    })).toBe(1 * HOUR_MS)
  })

  test('overlapping business windows count shared time once', () => {
    const overlapping = {
      timezone: 'UTC',
      week: {
        mon: [
          { start: '09:00', end: '12:00' },
          { start: '11:00', end: '14:00' },
        ],
      },
    }
    const start = new Date('2026-01-05T09:00:00.000Z')
    const end = new Date('2026-01-05T14:00:00.000Z')

    expect(businessMillisBetween(start, end, overlapping)).toBe(5 * HOUR_MS)
    expect(addBusinessMillis(start, 5 * HOUR_MS, overlapping)).toEqual(end)
  })

  test('slaProgressPct uses business time and can exceed one hundred percent', () => {
    expect(slaProgressPct(
      new Date('2026-01-05T09:00:00.000Z'),
      new Date('2026-01-05T13:00:00.000Z'),
      8,
      utcWorkweek,
    )).toBe(50)

    expect(slaProgressPct(
      new Date('2026-01-05T09:00:00.000Z'),
      new Date('2026-01-06T13:00:00.000Z'),
      8,
      utcWorkweek,
    )).toBe(150)
  })

  test('addBusinessMillis falls back to wall-clock addition without a config', () => {
    expect(addBusinessMillis(
      new Date('2026-01-01T00:00:00.000Z'),
      2.5 * HOUR_MS,
      null,
    ).toISOString()).toBe('2026-01-01T02:30:00.000Z')
  })

  test('addBusinessMillis walks weekends and holidays forward', () => {
    const fridayAfternoon = new Date('2026-01-02T16:00:00.000Z')

    expect(addBusinessMillis(fridayAfternoon, 2 * HOUR_MS, utcWorkweek).toISOString())
      .toBe('2026-01-05T10:00:00.000Z')
    expect(addBusinessMillis(fridayAfternoon, 2 * HOUR_MS, {
      ...utcWorkweek,
      holidays: ['2026-01-05'],
    }).toISOString()).toBe('2026-01-06T10:00:00.000Z')
  })

  test('addBusinessMillis is the inverse of businessMillisBetween', () => {
    const start = new Date('2026-01-02T11:00:00.000Z')
    const dueAt = addBusinessMillis(start, 8 * HOUR_MS, utcWorkweek)

    expect(businessMillisBetween(start, dueAt, utcWorkweek)).toBe(8 * HOUR_MS)
  })

  test('slaProgressPctFromDue anchors on the due date in the configured time base', () => {
    const dueAt = new Date('2026-01-05T13:00:00.000Z')

    expect(slaProgressPctFromDue(new Date('2026-01-05T11:00:00.000Z'), dueAt, 8, null)).toBe(75)
    expect(slaProgressPctFromDue(dueAt, dueAt, 8, null)).toBe(100)
    expect(slaProgressPctFromDue(new Date('2026-01-05T17:00:00.000Z'), dueAt, 8, null)).toBe(150)
    expect(slaProgressPctFromDue(new Date('2026-01-05T09:00:00.000Z'), dueAt, 8, utcWorkweek)).toBe(50)
  })

  test('parseEscalationTiers sorts valid tiers and drops malformed tiers', () => {
    expect(parseEscalationTiers([
      { atPct: 90, action: 'reassign', toUserId: 'user-2' },
      { atPct: '50', action: 'notify' },
      { atPct: 'bad', action: 'notify' },
      { atPct: 75, action: 'reassign' },
      { atPct: 80, action: 'page' },
      null,
    ])).toEqual([
      { atPct: 50, action: 'notify' },
      { atPct: 90, action: 'reassign', toUserId: 'user-2' },
    ])
  })

  test('tiersToFire only returns crossed tiers above the current escalation level', () => {
    const tiers: EscalationTier[] = [
      { atPct: 50, action: 'notify' },
      { atPct: 75, action: 'notify' },
      { atPct: 90, action: 'reassign', toUserId: 'user-3' },
    ]

    expect(tiersToFire(95, 1, tiers)).toEqual([
      { tierIndex: 2, tier: tiers[1] },
      { tierIndex: 3, tier: tiers[2] },
    ])
    expect(tiersToFire(95, 3, tiers)).toEqual([])
    expect(tiersToFire(70, 0, tiers)).toEqual([{ tierIndex: 1, tier: tiers[0] }])
  })

  test('isSlaEscalationCandidate excludes paused and terminal claims', () => {
    const base = {
      status: 'submitted' as const,
      slaDueAt: new Date('2026-01-05T17:00:00.000Z'),
      submittedAt: new Date('2026-01-05T09:00:00.000Z'),
      slaPausedAt: null,
    }

    expect(isSlaEscalationCandidate(base)).toBe(true)
    expect(isSlaEscalationCandidate({ ...base, slaPausedAt: new Date() })).toBe(false)
    expect(isSlaEscalationCandidate({ ...base, status: 'resolved' })).toBe(false)
    expect(isSlaEscalationCandidate({ ...base, status: 'rejected' })).toBe(false)
    expect(isSlaEscalationCandidate({ ...base, slaDueAt: null })).toBe(false)
  })
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CLAIM_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

const sweepSettings: WarrantyClaimEffectiveSettings = {
  slaHours: 8,
  slaPauseOnInfoRequested: true,
  slaAtRiskThresholdPct: 75,
  autoApproveEnabled: false,
  autoApproveMaxAmount: null,
  autoApproveCurrencyCode: null,
  autoApproveRequireInWarranty: true,
  defaultWarrantyMonths: null,
  businessHours: null,
  escalationTiers: null,
  adjudicationUseRules: false,
  quarantineGrades: null,
  returnLabelProvider: null,
}

function makeSweepClaim(fields: Partial<WarrantyClaim> = {}): WarrantyClaim {
  return {
    id: CLAIM_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    claimNumber: 'WTY-000001',
    claimType: 'warranty',
    status: 'submitted',
    customerId: null,
    escalationLevel: 0,
    slaDueAt: new Date(Date.now() + 2 * HOUR_MS),
    slaPausedAt: null,
    slaAtRiskNotifiedAt: null,
    slaBreachedNotifiedAt: null,
    submittedAt: new Date(Date.now() - 6 * HOUR_MS),
    ...fields,
  } as unknown as WarrantyClaim
}

type SweepHandlerArgs = Parameters<typeof handleSlaEscalationSweep>

function makeSweepContext(options: { failPublishUpdateOnce?: boolean } = {}): {
  ctx: SweepHandlerArgs[1]
  nativeUpdate: jest.Mock
} {
  let failPublishUpdate = options.failPublishUpdateOnce ?? false
  const nativeUpdate = jest.fn(async (
    entity: { name?: string },
    where: Record<string, unknown>,
    data: Record<string, unknown>,
  ) => {
    if (entity?.name === 'WarrantyClaimSlaSignal') {
      const signal = mockSignals.find((candidate) => candidate.id === where.id)
      if (!signal) return 0
      if (where.publishedAt === null && signal.publishedAt) return 0
      if (typeof where.leaseToken === 'string' && signal.leaseToken !== where.leaseToken) return 0
      if ('publishedAt' in data && failPublishUpdate) {
        failPublishUpdate = false
        return 0
      }
      Object.assign(signal, data)
      return 1
    }
    const claim = mockClaims.find((candidate) => candidate.id === where.id)
    if (!claim) return 0
    if (where.slaAtRiskNotifiedAt === null && claim.slaAtRiskNotifiedAt) return 0
    if (where.slaBreachedNotifiedAt === null && claim.slaBreachedNotifiedAt) return 0
    Object.assign(claim, data)
    return 1
  })
  const em = {
    nativeUpdate,
    transactional: async (run: (tx: EntityManager) => Promise<unknown>) => run(em as unknown as EntityManager),
    create: (entity: { name?: string }, data: Record<string, unknown>) => ({
      ...data,
      ...(entity?.name === 'WarrantyClaimSlaSignal'
        ? { leaseToken: null, leaseExpiresAt: null, publishedAt: null, createdAt: new Date() }
        : {}),
    }),
    persist: (entity: Record<string, unknown>) => ({
      flush: async () => {
        mockSignals.push(entity)
      },
    }),
  }
  const ctx = {
    resolve: <T = unknown>(name: string): T => {
      if (name === 'em') return em as T
      throw new Error(`[internal] unexpected sweep dependency ${name}`)
    },
  } as unknown as SweepHandlerArgs[1]
  return { ctx, nativeUpdate }
}

function makeSweepJob(): SweepHandlerArgs[0] {
  return {
    payload: { scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
  } as unknown as SweepHandlerArgs[0]
}

function emittedEventIds(): string[] {
  return emitWarrantyClaimsEventMock.mock.calls.map(([eventId]) => eventId)
}

describe('warranty claim SLA escalation sweep dedupe', () => {
  beforeEach(() => {
    mockClaims = []
    mockSignals = []
    emitWarrantyClaimsEventMock.mockReset()
    emitWarrantyClaimsEventMock.mockResolvedValue(undefined)
    resolveEffectiveWarrantyClaimSettingsMock.mockReset()
    resolveEffectiveWarrantyClaimSettingsMock.mockResolvedValue({ ...sweepSettings })
    createNotificationMock.mockReset()
    createNotificationMock.mockResolvedValue(undefined)
    createForFeatureNotificationMock.mockReset()
    createForFeatureNotificationMock.mockResolvedValue([])
  })

  test('first sweep emits at-risk once and stamps it; second sweep does not re-emit', async () => {
    mockClaims = [makeSweepClaim()]
    const { ctx, nativeUpdate } = makeSweepContext()

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emittedEventIds()).toEqual(['warranty_claims.claim.sla_at_risk'])
    expect(nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: CLAIM_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        slaAtRiskNotifiedAt: null,
        slaDueAt: mockClaims[0].slaDueAt,
      }),
      { slaAtRiskNotifiedAt: expect.any(Date) },
    )
    expect(mockClaims[0].slaAtRiskNotifiedAt).toBeInstanceOf(Date)
    expect(mockSignals[0].publishedAt).toBeInstanceOf(Date)

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emittedEventIds()).toEqual(['warranty_claims.claim.sla_at_risk'])
    expect(mockSignals).toHaveLength(1)
  })

  test('a resumed SLA cycle emits a new signal with a distinct cycle key', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-13T10:00:00.000Z'))
    try {
      mockClaims = [makeSweepClaim()]
      const { ctx } = makeSweepContext()

      await handleSlaEscalationSweep(makeSweepJob(), ctx)
      const firstCycleKey = mockSignals[0].cycleKey

      mockClaims[0].slaAtRiskNotifiedAt = null
      mockClaims[0].slaDueAt = new Date(mockClaims[0].slaDueAt!.getTime() + HOUR_MS)
      jest.advanceTimersByTime(HOUR_MS)
      await handleSlaEscalationSweep(makeSweepJob(), ctx)

      expect(emittedEventIds()).toEqual([
        'warranty_claims.claim.sla_at_risk',
        'warranty_claims.claim.sla_at_risk',
      ])
      expect(mockSignals).toHaveLength(2)
      expect(mockSignals[1].cycleKey).not.toBe(firstCycleKey)
    } finally {
      jest.useRealTimers()
    }
  })

  test('breach emits once, stamps both timestamps, and never re-emits', async () => {
    mockClaims = [makeSweepClaim({
      submittedAt: new Date(Date.now() - 10 * HOUR_MS),
      slaDueAt: new Date(Date.now() - 2 * HOUR_MS),
    })]
    const { ctx, nativeUpdate } = makeSweepContext()

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emittedEventIds()).toEqual(['warranty_claims.claim.sla_breached'])
    expect(nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: CLAIM_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        slaBreachedNotifiedAt: null,
        slaDueAt: mockClaims[0].slaDueAt,
      }),
      { slaBreachedNotifiedAt: expect.any(Date), slaAtRiskNotifiedAt: expect.any(Date) },
    )
    expect(mockClaims[0].slaBreachedNotifiedAt).toBeInstanceOf(Date)
    expect(mockClaims[0].slaAtRiskNotifiedAt).toBeInstanceOf(Date)

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emittedEventIds()).toEqual(['warranty_claims.claim.sla_breached'])
  })

  test('persists a pending signal before enqueue and retries it with the same delivery id', async () => {
    mockClaims = [makeSweepClaim()]
    const { ctx, nativeUpdate } = makeSweepContext()
    emitWarrantyClaimsEventMock
      .mockRejectedValueOnce(new Error('event queue unavailable'))
      .mockResolvedValueOnce(undefined)

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(mockClaims[0].slaAtRiskNotifiedAt).toBeInstanceOf(Date)
    expect(mockSignals).toHaveLength(1)
    expect(mockSignals[0].publishedAt).toBeNull()

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emitWarrantyClaimsEventMock).toHaveBeenCalledTimes(2)
    expect(emitWarrantyClaimsEventMock.mock.calls[0][1]).toMatchObject({ deliveryId: mockSignals[0].id })
    expect(emitWarrantyClaimsEventMock.mock.calls[1][1]).toMatchObject({ deliveryId: mockSignals[0].id })
    expect(mockSignals[0].publishedAt).toBeInstanceOf(Date)
    expect(nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: mockSignals[0].id }),
      expect.objectContaining({ publishedAt: expect.any(Date) }),
    )
  })

  test('retries after enqueue succeeds but publication stamping fails', async () => {
    mockClaims = [makeSweepClaim()]
    const { ctx } = makeSweepContext({ failPublishUpdateOnce: true })

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emitWarrantyClaimsEventMock).toHaveBeenCalledTimes(1)
    expect(mockSignals).toHaveLength(1)
    expect(mockSignals[0].publishedAt).toBeNull()

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emitWarrantyClaimsEventMock).toHaveBeenCalledTimes(2)
    expect(emitWarrantyClaimsEventMock.mock.calls[0][1]).toMatchObject({ deliveryId: mockSignals[0].id })
    expect(emitWarrantyClaimsEventMock.mock.calls[1][1]).toMatchObject({ deliveryId: mockSignals[0].id })
    expect(mockSignals[0].publishedAt).toBeInstanceOf(Date)
  })

  test('sweep honors the pause-shifted due date instead of elapsed-since-submission', async () => {
    mockClaims = [makeSweepClaim({
      submittedAt: new Date(Date.now() - 5 * 24 * HOUR_MS),
      slaDueAt: new Date(Date.now() + 6 * HOUR_MS),
    })]
    const { ctx } = makeSweepContext()

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(emittedEventIds()).toEqual([])
  })

  test('repairs a lost stamp for a published breach and runs each due tier once', async () => {
    const claim = makeSweepClaim({
      submittedAt: new Date(Date.now() - 10 * HOUR_MS),
      slaDueAt: new Date(Date.now() - 2 * HOUR_MS),
    })
    mockClaims = [claim]
    const { ctx } = makeSweepContext()
    await handleSlaEscalationSweep(makeSweepJob(), ctx)
    claim.slaBreachedNotifiedAt = null
    resolveEffectiveWarrantyClaimSettingsMock.mockResolvedValue({
      ...sweepSettings,
      escalationTiers: [50, 80].map((atPct) => ({ atPct, action: 'reassign' as const, toUserId: USER_ID })),
    })
    const execute = jest.fn(async (_command: string, { input }: { input: { toLevel: number } }) => {
      claim.escalationLevel = input.toLevel
      return { result: { escalated: true } }
    })
    ctx.container = { resolve: <T = unknown>(name: string): T => name === 'commandBus' ? { execute } as T : ctx.resolve<T>(name) }
    await handleSlaEscalationSweep(makeSweepJob(), ctx)
    await handleSlaEscalationSweep(makeSweepJob(), ctx)
    expect(mockSignals).toHaveLength(1)
    expect(emittedEventIds()).toEqual(['warranty_claims.claim.sla_breached'])
    expect(claim.slaBreachedNotifiedAt).toBeInstanceOf(Date)
    expect(execute.mock.calls.map(([, { input }]) => input.toLevel)).toEqual([1, 2])
  })

  test('applies every crossed escalation tier in one sweep, not only the highest', async () => {
    mockClaims = [makeSweepClaim({
      submittedAt: new Date(Date.now() - 10 * HOUR_MS),
      slaDueAt: new Date(Date.now() - 2 * HOUR_MS),
      slaAtRiskNotifiedAt: new Date(Date.now() - HOUR_MS),
      slaBreachedNotifiedAt: new Date(Date.now() - HOUR_MS),
    })]
    resolveEffectiveWarrantyClaimSettingsMock.mockResolvedValue({
      ...sweepSettings,
      escalationTiers: [
        { atPct: 50, action: 'reassign', toUserId: USER_ID },
        { atPct: 80, action: 'notify' },
      ],
    })
    const executeMock = jest.fn(async (
      _commandId: string,
      { input }: { input: { id: string; toLevel: number; reassignToUserId?: string } },
    ) => ({
      result: { claimId: input.id, escalationLevel: input.toLevel, escalated: true },
    }))
    const nativeUpdate = jest.fn(async () => 1)
    const em = { nativeUpdate } as unknown as EntityManager
    const ctx = {
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return em as T
        if (name === 'commandBus') return { execute: executeMock } as T
        if (name === 'notificationService') return notificationServiceMock as T
        throw new Error(`[internal] unexpected sweep dependency ${name}`)
      },
    } as unknown as SweepHandlerArgs[1]

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(executeMock).toHaveBeenCalledTimes(2)
    expect(executeMock.mock.calls[0][1].input).toMatchObject({ toLevel: 1, reassignToUserId: USER_ID })
    expect(executeMock.mock.calls[1][1].input).toMatchObject({ toLevel: 2 })
    expect(executeMock.mock.calls[1][1].input.reassignToUserId).toBeUndefined()
    expect(mockClaims[0].assigneeUserId).toBe(USER_ID)
  })

  test('does not commit a notify escalation until idempotent notification delivery succeeds', async () => {
    mockClaims = [makeSweepClaim({
      submittedAt: new Date(Date.now() - 6 * HOUR_MS),
      slaDueAt: new Date(Date.now() + 2 * HOUR_MS),
      slaAtRiskNotifiedAt: new Date(),
    })]
    resolveEffectiveWarrantyClaimSettingsMock.mockResolvedValue({
      ...sweepSettings,
      escalationTiers: [{ atPct: 50, action: 'notify' }],
    })
    const executeMock = jest.fn(async (_commandId: string, { input }: { input: { id: string; toLevel: number } }) => ({
      result: { claimId: input.id, escalationLevel: input.toLevel, escalated: true },
    }))
    const em = { nativeUpdate: jest.fn(async () => 1) } as unknown as EntityManager
    const ctx = {
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return em as T
        if (name === 'commandBus') return { execute: executeMock } as T
        if (name === 'notificationService') return notificationServiceMock as T
        throw new Error(`[internal] unexpected sweep dependency ${name}`)
      },
    } as unknown as SweepHandlerArgs[1]
    createForFeatureNotificationMock
      .mockRejectedValueOnce(new Error('notification store unavailable'))
      .mockResolvedValueOnce([])

    await handleSlaEscalationSweep(makeSweepJob(), ctx)
    expect(executeMock).not.toHaveBeenCalled()

    await handleSlaEscalationSweep(makeSweepJob(), ctx)
    expect(createForFeatureNotificationMock).toHaveBeenCalledTimes(2)
    expect(executeMock).toHaveBeenCalledTimes(1)
  })

  test('escalates a notify tier without the notification when the notifications module is disabled', async () => {
    mockClaims = [makeSweepClaim({
      submittedAt: new Date(Date.now() - 6 * HOUR_MS),
      slaDueAt: new Date(Date.now() + 2 * HOUR_MS),
      slaAtRiskNotifiedAt: new Date(),
    })]
    resolveEffectiveWarrantyClaimSettingsMock.mockResolvedValue({
      ...sweepSettings,
      escalationTiers: [{ atPct: 50, action: 'notify' }],
    })
    const executeMock = jest.fn(async (_commandId: string, { input }: { input: { id: string; toLevel: number } }) => ({
      result: { claimId: input.id, escalationLevel: input.toLevel, escalated: true },
    }))
    const em = { nativeUpdate: jest.fn(async () => 1) } as unknown as EntityManager
    const ctx = {
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return em as T
        if (name === 'commandBus') return { execute: executeMock } as T
        throw new Error(`[internal] unexpected sweep dependency ${name}`)
      },
    } as unknown as SweepHandlerArgs[1]
    createForFeatureNotificationMock.mockRejectedValue(new Error('[internal] Metadata for entity Notification not found'))

    await handleSlaEscalationSweep(makeSweepJob(), ctx)

    expect(createForFeatureNotificationMock).not.toHaveBeenCalled()
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(executeMock).toHaveBeenCalledWith(
      'warranty_claims.claim.escalate',
      expect.objectContaining({ input: expect.objectContaining({ id: CLAIM_ID, toLevel: 1 }) }),
    )
  })
})

function makeCommandFork(): EntityManager {
  const kyselyBuilder = {
    select: () => kyselyBuilder,
    where: () => kyselyBuilder,
    limit: () => kyselyBuilder,
    execute: async () => [],
    executeTakeFirst: async () => undefined,
  }
  const fork = {
    create: (_entity: unknown, data: Record<string, unknown>) => data,
    persist: () => undefined,
    flush: async () => undefined,
    transactional: async (fn: (tx: EntityManager) => Promise<unknown>) => fn(fork as unknown as EntityManager),
    getKysely: () => ({ selectFrom: () => kyselyBuilder }),
    fork: () => fork,
  }
  return fork as unknown as EntityManager
}

function makeCommandContext(): CommandRuntimeContext {
  const fork = makeCommandFork()
  return {
    container: {
      resolve: (key: string) => {
        if (key === 'em') return { fork: () => fork }
        if (key === 'dataEngine') return { markOrmEntityChange: jest.fn() }
        throw new Error(`[internal] unregistered test dependency ${key}`)
      },
    },
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: true, sub: USER_ID },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: [ORG_ID],
  } as unknown as CommandRuntimeContext
}

describe('warranty claim SLA resume re-arms notification stamps', () => {
  beforeEach(() => {
    mockClaims = []
    emitWarrantyClaimsEventMock.mockReset()
    emitWarrantyClaimsEventMock.mockResolvedValue(undefined)
    resolveEffectiveWarrantyClaimSettingsMock.mockReset()
    resolveEffectiveWarrantyClaimSettingsMock.mockResolvedValue({ ...sweepSettings })
    enforceWithGuardsMock.mockReset()
    enforceWithGuardsMock.mockResolvedValue(undefined)
    createNotificationMock.mockReset()
    createNotificationMock.mockResolvedValue(undefined)
    createForFeatureNotificationMock.mockReset()
    createForFeatureNotificationMock.mockResolvedValue([])
  })

  test('resuming from info_requested clears both notification stamps', async () => {
    const claim = makeSweepClaim({
      status: 'info_requested',
      slaPausedAt: new Date(Date.now() - HOUR_MS),
      slaAtRiskNotifiedAt: new Date(Date.now() - 3 * HOUR_MS),
      slaBreachedNotifiedAt: new Date(Date.now() - 2 * HOUR_MS),
    })
    mockClaims = [claim]

    await transitionClaimCommand.execute({ id: CLAIM_ID, toStatus: 'in_review' }, makeCommandContext())

    expect(claim.status).toBe('in_review')
    expect(claim.slaPausedAt).toBeNull()
    expect(claim.slaAtRiskNotifiedAt).toBeNull()
    expect(claim.slaBreachedNotifiedAt).toBeNull()
  })

  test('resume preserves the business time remaining when the clock stopped', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-07T09:00:00.000Z') })
    try {
      resolveEffectiveWarrantyClaimSettingsMock.mockResolvedValue({ ...sweepSettings, businessHours: utcWorkweek })
      const claim = makeSweepClaim({
        status: 'info_requested',
        slaPausedAt: new Date('2026-01-02T16:00:00.000Z'),
        slaDueAt: new Date('2026-01-05T10:00:00.000Z'),
      })
      mockClaims = [claim]

      await transitionClaimCommand.execute({ id: CLAIM_ID, toStatus: 'in_review' }, makeCommandContext())

      expect(claim.slaPausedAt).toBeNull()
      expect(claim.slaDueAt?.toISOString()).toBe('2026-01-07T11:00:00.000Z')
    } finally {
      jest.useRealTimers()
    }
  })

  test('resume keeps a claim that was already past due when paused past due', async () => {
    const pastDue = new Date(Date.now() - 2 * HOUR_MS)
    const claim = makeSweepClaim({
      status: 'info_requested',
      slaPausedAt: new Date(Date.now() - HOUR_MS),
      slaDueAt: pastDue,
      slaAtRiskNotifiedAt: pastDue,
      slaBreachedNotifiedAt: pastDue,
    })
    mockClaims = [claim]

    await transitionClaimCommand.execute({ id: CLAIM_ID, toStatus: 'in_review' }, makeCommandContext())

    expect(claim.slaPausedAt).toBeNull()
    expect(claim.slaDueAt?.getTime()).toBe(pastDue.getTime())
    expect(claim.slaAtRiskNotifiedAt).toEqual(pastDue)
    expect(claim.slaBreachedNotifiedAt).toEqual(pastDue)
  })
})
