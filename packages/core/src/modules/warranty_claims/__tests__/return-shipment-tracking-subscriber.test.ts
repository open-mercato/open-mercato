import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { WarrantyClaim } from '../data/entities'
import type { TransitionClaimInput } from '../data/validators'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const OTHER_ORG_ID = '88888888-8888-4888-8888-888888888888'
const SHIPMENT_ID = '33333333-3333-4333-8333-333333333333'
const CLAIM_ID = '44444444-4444-4444-8444-444444444444'
const CLAIM_TWO_ID = '55555555-5555-4555-8555-555555555555'
const TRACKING_NUMBER = 'RETURN-TRACK-123'
const SYSTEM_NOTE = 'warranty_claims.timeline.autoReceivedFromTracking'
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000000'

const mockLoggerDebug = jest.fn<void, [string, Record<string, unknown>?]>()
const mockLoggerInfo = jest.fn<void, [string, Record<string, unknown>?]>()
const mockLoggerWarn = jest.fn<void, [string, Record<string, unknown>?]>()
const mockLoggerError = jest.fn<void, [string, Record<string, unknown>?]>()
const mockLogger = {
  debug: mockLoggerDebug,
  info: mockLoggerInfo,
  warn: mockLoggerWarn,
  error: mockLoggerError,
  child: jest.fn(),
}
mockLogger.child.mockReturnValue(mockLogger)

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => mockLogger,
}))

let mockTransitionClaim: WarrantyClaim | null = null
let mockTransitionClaimQueue: WarrantyClaim[] = []
let mockLockEvents: string[] = []
let mockTimelineEvents: Array<Record<string, unknown>> = []
let mockLoadedClaimsById: Record<string, WarrantyClaim | null> = {}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (
    _em: unknown,
    _entity: unknown,
    where: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => {
    if (options?.lockMode) {
      mockLockEvents.push(`row_lock:${String(options.lockMode)}`)
    }
    if (mockTransitionClaimQueue.length > 0) {
      return mockTransitionClaimQueue.shift() ?? null
    }
    const id = typeof where.id === 'string' ? where.id : null
    if (id && Object.prototype.hasOwnProperty.call(mockLoadedClaimsById, id)) {
      return mockLoadedClaimsById[id]
    }
    return mockTransitionClaim
  },
  findWithDecryption: async () => [],
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: async () => undefined,
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, phases: Array<() => unknown | Promise<unknown>>) => {
    for (const phase of phases) await phase()
  },
}))

jest.mock('../lib/settings', () => ({
  resolveEffectiveWarrantyClaimSettings: async () => ({
    slaHours: 48,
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
  }),
}))

jest.mock('../events', () => ({
  emitWarrantyClaimsEvent: async () => undefined,
}))

import handle, { metadata } from '../subscribers/return-shipment-tracking'
import handleAwaiting, { metadata as awaitingMetadata } from '../subscribers/return-awaiting-reconciliation'
import { transitionClaimCommand } from '../commands/claims'
import { transitionClaimInputSchema } from '../data/validators'
import {
  COMPETING_RETURN_CLAIM_STATUSES,
  MAX_RETURN_TRACKING_MATCHES,
  PRE_AWAITING_RETURN_STATUSES,
  RETURN_DELIVERY_AMBIGUOUS_ACTION,
  RETURN_DELIVERY_NOT_APPLIED_ACTION,
  RETURN_TRACKING_AMBIGUOUS_ERROR_CODE,
  buildNormalizedTrackingMatchSql,
  buildReturnTrackingLockKey,
  normalizeReturnTrackingNumber,
  type ReturnTrackingDb,
} from '../lib/returnTracking'

type ShipmentRow = {
  id?: string
  tracking_number: string | null
  unified_status?: string | null
}

type ClaimRow = {
  id: string
  claim_number: string
  status?: string
  return_tracking_number?: string | null
  updated_at: Date | null
}

type CapturedQuery = {
  sql: string
  parameters: readonly unknown[]
}

type SubscriberDbOptions = {
  shipmentRow?: ShipmentRow | null
  claims?: ClaimRow[]
  claimsSequence?: ClaimRow[][]
  preAwaitingClaims?: ClaimRow[]
  singleClaimRow?: ClaimRow | null
  competingClaims?: ClaimRow[]
  existingEvents?: Array<{
    claimId: string
    action: string
    shipmentId: string
  }>
  shipmentError?: unknown
  claimError?: unknown
  preAwaitingClaimError?: unknown
  competingClaimError?: unknown
}

type CommandExecuteResult = Promise<{ result: { claimId: string }; logEntry: null }>
type CommandExecuteArgs = [string, { input: TransitionClaimInput; ctx: CommandRuntimeContext }]

function makePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shipmentId: SHIPMENT_ID,
    providerKey: 'test-carrier',
    previousStatus: 'in_transit',
    newStatus: 'delivered',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    ...overrides,
  }
}

function makeStatusChangedPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CLAIM_ID,
    claimId: CLAIM_ID,
    fromStatus: 'approved',
    toStatus: 'awaiting_return',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    ...overrides,
  }
}

function createCapturingKysely(
  onQuery: (compiled: CompiledQuery) => QueryResult<unknown>,
): Kysely<ReturnTrackingDb> {
  const connection: DatabaseConnection = {
    executeQuery: async <R>(compiledQuery: CompiledQuery) => onQuery(compiledQuery) as QueryResult<R>,
    streamQuery: async function* <R>() {
      yield undefined as unknown as QueryResult<R>
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  return new Kysely<ReturnTrackingDb>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function makeSubscriberContext(options: SubscriberDbOptions = {}) {
  const queries: CapturedQuery[] = []
  const persistedEvents: Array<Record<string, unknown>> = []
  const shipmentRow = options.shipmentRow === undefined
    ? { id: SHIPMENT_ID, tracking_number: TRACKING_NUMBER, unified_status: 'delivered' }
    : options.shipmentRow
  const defaultClaims: ClaimRow[] = [
    {
      id: CLAIM_ID,
      claim_number: 'WTY-000001',
      status: 'awaiting_return',
      return_tracking_number: TRACKING_NUMBER,
      updated_at: new Date(),
    },
  ]
  const awaitingClaims = options.claims ?? defaultClaims
  const claimsSequence = options.claimsSequence ? [...options.claimsSequence] : null
  const preAwaitingClaims = options.preAwaitingClaims ?? []
  const competingClaims = options.competingClaims ?? awaitingClaims
  const singleClaimRow = options.singleClaimRow === undefined ? awaitingClaims[0] ?? null : options.singleClaimRow
  const existingEvents = [...(options.existingEvents ?? [])]

  const db = createCapturingKysely((compiled) => {
    queries.push({ sql: compiled.sql, parameters: compiled.parameters })
    const querySql = compiled.sql

    if (querySql.includes('from "carrier_shipments"')) {
      if (options.shipmentError) throw options.shipmentError
      return { rows: shipmentRow ? [shipmentRow] : [] }
    }

    if (querySql.includes('from "warranty_claim_events"')) {
      const claimId = String(compiled.parameters[0])
      const tenantId = String(compiled.parameters[1])
      const organizationId = String(compiled.parameters[2])
      const kind = String(compiled.parameters[3])
      const action = String(compiled.parameters[4])
      const shipmentId = String(compiled.parameters[5])
      const found =
        tenantId === TENANT_ID
        && organizationId === ORG_ID
        && kind === 'system'
        && existingEvents.some(
          (evt) => evt.claimId === claimId && evt.action === action && evt.shipmentId === shipmentId,
        )
      return { rows: found ? [{ id: 'existing-evt' }] : [] }
    }

    if (querySql.includes('from "warranty_claims"')) {
      if (querySql.includes('where "id" = $1')) {
        if (options.claimError) throw options.claimError
        return { rows: singleClaimRow ? [singleClaimRow] : [] }
      }
      if (
        PRE_AWAITING_RETURN_STATUSES.every((status) => compiled.parameters.includes(status))
      ) {
        if (options.preAwaitingClaimError) throw options.preAwaitingClaimError
        return { rows: preAwaitingClaims }
      }
      if (compiled.parameters.includes('inspecting') && compiled.parameters.includes('closed')) {
        if (options.competingClaimError) throw options.competingClaimError
        if (options.claimError) throw options.claimError
        if (claimsSequence && claimsSequence.length > 0) {
          return { rows: claimsSequence.shift() ?? [] }
        }
        return { rows: competingClaims }
      }
      if (options.claimError) throw options.claimError
      return { rows: awaitingClaims }
    }

    throw new Error(`Unexpected query: ${querySql}`)
  })

  for (const row of [...awaitingClaims, ...preAwaitingClaims, ...competingClaims, ...(singleClaimRow ? [singleClaimRow] : [])]) {
    mockLoadedClaimsById[row.id] = {
      id: row.id,
      claimNumber: row.claim_number,
      status: row.status ?? 'awaiting_return',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      updatedAt: row.updated_at ?? new Date(),
      deletedAt: null,
    } as WarrantyClaim
  }

  const tx = {
    getKysely: () => db,
    create: (_entity: unknown, data: Record<string, unknown>) => data,
    persist: (entity: unknown) => {
      const record = toRecord(entity)
      persistedEvents.push(record)
      const payload = toRecord(record.payload)
      const claimObj = toRecord(record.claim)
      const claimId = typeof claimObj.id === 'string' ? claimObj.id : ''
      if (typeof payload.action === 'string' && typeof payload.shipmentId === 'string') {
        existingEvents.push({
          claimId,
          action: payload.action,
          shipmentId: payload.shipmentId,
        })
      }
    },
  }
  const fork = {
    getKysely: () => db,
    transactional: async <T>(fn: (transactionEm: typeof tx) => Promise<T>): Promise<T> => fn(tx),
  }
  const em = { fork: () => fork } as unknown as EntityManager
  const execute = jest.fn<CommandExecuteResult, CommandExecuteArgs>(async (_commandId, command) => ({
    result: { claimId: command.input.id },
    logEntry: null,
  }))
  const commandBus = { execute }
  const context = {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    resolve: <T = unknown>(name: string): T => {
      if (name === 'em') return em as T
      if (name === 'commandBus') return commandBus as T
      throw new Error(`Unexpected dependency: ${name}`)
    },
  }
  return { queries, persistedEvents, context, execute }
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function makeTransitionCommandContext(): CommandRuntimeContext {
  const fork = {
    execute: async () => [],
    create: (_entity: unknown, data: Record<string, unknown>) => data,
    persist: (entity: unknown) => {
      const record = toRecord(entity)
      if (record.kind === 'status_changed') mockTimelineEvents.push(record)
    },
    getKysely: () => {
      const builder = {
        select: () => builder,
        where: () => builder,
        limit: () => builder,
        execute: async () => [],
        executeTakeFirst: async () => undefined,
      }
      return { selectFrom: () => builder }
    },
  }
  const em = { fork: () => fork } as unknown as EntityManager
  const dataEngine = { markOrmEntityChange: jest.fn() }
  return {
    container: {
      resolve: <T = unknown>(name: string): T => {
        if (name === 'em') return em as T
        if (name === 'dataEngine') return dataEngine as T
        throw new Error(`Unexpected dependency: ${name}`)
      },
    } as CommandRuntimeContext['container'],
    auth: {
      sub: SYSTEM_USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    },
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    systemActor: true,
  }
}

function makeSystemActorTransitionContext(): CommandRuntimeContext {
  const base = makeTransitionCommandContext()
  return {
    ...base,
    auth: null,
    organizationScope: {
      selectedId: ORG_ID,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    },
  }
}

beforeEach(() => {
  mockLoggerDebug.mockReset()
  mockLoggerInfo.mockReset()
  mockLoggerWarn.mockReset()
  mockLoggerError.mockReset()
  mockTransitionClaim = null
  mockTransitionClaimQueue = []
  mockLockEvents = []
  mockTimelineEvents = []
  mockLoadedClaimsById = {}
})

describe('return tracking normalization helpers', () => {
  test('removes all whitespace and uppercases tracking numbers', () => {
    expect(normalizeReturnTrackingNumber('mockmv7hcafnknqo')).toBe('MOCKMV7HCAFNKNQO')
    expect(normalizeReturnTrackingNumber('  mock mv7h\tcafn\nknqo  ')).toBe('MOCKMV7HCAFNKNQO')
    expect(normalizeReturnTrackingNumber('   ')).toBeNull()
    expect(normalizeReturnTrackingNumber(null)).toBeNull()
    expect(normalizeReturnTrackingNumber(undefined)).toBeNull()
  })

  test('compiles normalized tracking SQL using upper(regexp_replace(...))', () => {
    const db = createCapturingKysely(() => ({ rows: [] }))
    const compiled = db
      .selectFrom('warranty_claims')
      .select('id')
      .where('return_tracking_number', 'is not', null)
      .where(buildNormalizedTrackingMatchSql('return_tracking_number', 'MOCKMV7H'))
      .compile()

    expect(compiled.sql).toContain('upper(regexp_replace("return_tracking_number", \'\\s+\', \'\', \'g\')) = $1')
    expect(compiled.parameters).toEqual(['MOCKMV7H'])
  })
})

describe('warranty claim return-shipment tracking subscriber', () => {
  test('declares the persistent delivered-event subscription', () => {
    expect(metadata).toEqual({
      event: 'shipping_carriers.shipment.delivered',
      persistent: true,
      id: 'warranty_claims:return-shipment-tracking',
    })
  })

  test('ignores missing or mismatched payload scope and uses trusted subscriber scope', async () => {
    const { queries, context, execute } = makeSubscriberContext()

    await handle(makePayload({ tenantId: OTHER_TENANT_ID, organizationId: OTHER_ORG_ID }), context)

    expect(queries).toHaveLength(2)
    expect(queries[0].parameters).toEqual([SHIPMENT_ID, TENANT_ID, ORG_ID])
    expect(queries[1].parameters).toContain(TENANT_ID)
    expect(queries[1].parameters).toContain(ORG_ID)
    expect(queries[1].parameters).not.toContain(OTHER_TENANT_ID)
    expect(queries[1].parameters).not.toContain(OTHER_ORG_ID)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test('skips when trusted subscriber scope is incomplete', async () => {
    const { queries, context, execute } = makeSubscriberContext()

    await handle(makePayload(), { ...context, tenantId: null })

    expect(queries).toHaveLength(0)
    expect(execute).not.toHaveBeenCalled()
    expect(mockLoggerDebug).toHaveBeenCalledWith(
      expect.stringContaining('skipped incomplete delivered payload'),
      expect.objectContaining({ hasTrustedTenantId: false }),
    )
  })

  test('matches lowercase and inner-spaced tracking numbers and dispatches received transition', async () => {
    const { queries, context, execute } = makeSubscriberContext({
      shipmentRow: { id: SHIPMENT_ID, tracking_number: '  mock mv7h cafnknqo  ' },
    })

    await handle(makePayload(), context)

    expect(queries[1].sql).toContain('upper(regexp_replace("return_tracking_number", \'\\s+\', \'\', \'g\')) = $')
    expect(queries[1].sql).toContain('"return_tracking_number" is not null')
    expect(queries[1].parameters).toEqual([
      TENANT_ID,
      ORG_ID,
      ...COMPETING_RETURN_CLAIM_STATUSES,
      'MOCKMV7HCAFNKNQO',
      MAX_RETURN_TRACKING_MATCHES + 1,
    ])
    expect(execute).toHaveBeenCalledWith('warranty_claims.claim.transition', {
      input: {
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'MOCKMV7HCAFNKNQO',
      },
      ctx: expect.objectContaining({
        auth: null,
        organizationScope: {
          selectedId: ORG_ID,
          filterIds: null,
          allowedIds: null,
          tenantId: TENANT_ID,
        },
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        systemActor: true,
      }),
    })
  })

  test('warns, skips, and records deduplicated ambiguous timeline events when multiple claims match', async () => {
    const claims = [
      { id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', updated_at: new Date() },
      { id: CLAIM_TWO_ID, claim_number: 'WTY-000002', status: 'awaiting_return', updated_at: new Date() },
    ]
    const { context, execute, persistedEvents } = makeSubscriberContext({ claims })

    await handle(makePayload(), context)
    await handle(makePayload(), context)

    expect(execute).not.toHaveBeenCalled()
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('multiple claims matched'),
      expect.objectContaining({ claimNumbers: ['WTY-000001', 'WTY-000002'] }),
    )
    expect(persistedEvents).toHaveLength(2)
    expect(persistedEvents[0]).toMatchObject({
      kind: 'system',
      visibility: 'internal',
      actorUserId: null,
      payload: {
        action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
        shipmentId: SHIPMENT_ID,
        trackingNumber: TRACKING_NUMBER,
        claimNumbers: ['WTY-000001', 'WTY-000002'],
      },
    })
    expect(persistedEvents[1]).toMatchObject({
      kind: 'system',
      visibility: 'internal',
      actorUserId: null,
      payload: {
        action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
        shipmentId: SHIPMENT_ID,
        trackingNumber: TRACKING_NUMBER,
        claimNumbers: ['WTY-000001', 'WTY-000002'],
      },
    })
  })

  test('warns, skips, and records ambiguous timeline event when one awaiting_return and one already received claim share the tracking number', async () => {
    const claims = [
      { id: CLAIM_TWO_ID, claim_number: 'WTY-000002', status: 'received', updated_at: new Date() },
      { id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', updated_at: new Date() },
    ]
    const { context, execute, persistedEvents } = makeSubscriberContext({ claims })

    await handle(makePayload(), context)

    expect(execute).not.toHaveBeenCalled()
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('multiple claims matched'),
      expect.objectContaining({
        claimNumbers: ['WTY-000002', 'WTY-000001'],
        otherStatuses: ['received'],
        matchLimitReached: false,
      }),
    )
    expect(persistedEvents).toHaveLength(1)
    expect(persistedEvents[0]).toMatchObject({
      kind: 'system',
      visibility: 'internal',
      actorUserId: null,
      payload: {
        action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
        shipmentId: SHIPMENT_ID,
        trackingNumber: TRACKING_NUMBER,
        claimNumbers: ['WTY-000002', 'WTY-000001'],
      },
    })
  })

  test('skips recording a 1-claim ambiguous note if competing claim disappeared before refresh after 409', async () => {
    const { context, execute, persistedEvents } = makeSubscriberContext()
    execute.mockRejectedValueOnce(new CrudHttpError(409, {
      error: 'warranty_claims.errors.invalidTransition',
      code: RETURN_TRACKING_AMBIGUOUS_ERROR_CODE,
    }))

    await handle(makePayload(), context)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(persistedEvents).toHaveLength(0)
  })

  test('records ambiguous timeline event if auto-receive hits a lock-time ambiguity conflict and refresh finds competing claim', async () => {
    const { context: raceCtx, execute: raceExecute, persistedEvents: raceEvents } = makeSubscriberContext({
      claimsSequence: [
        [{ id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', updated_at: new Date() }],
        [
          { id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', updated_at: new Date() },
          { id: CLAIM_TWO_ID, claim_number: 'WTY-000002', status: 'received', updated_at: new Date() },
        ],
      ],
    })
    raceExecute.mockRejectedValueOnce(new CrudHttpError(409, {
      error: 'warranty_claims.errors.invalidTransition',
      code: RETURN_TRACKING_AMBIGUOUS_ERROR_CODE,
    }))

    await handle(makePayload(), raceCtx)

    expect(raceExecute).toHaveBeenCalledTimes(1)
    expect(raceEvents).toHaveLength(1)
    expect(raceEvents[0]).toMatchObject({
      kind: 'system',
      visibility: 'internal',
      payload: {
        action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
        shipmentId: SHIPMENT_ID,
        trackingNumber: TRACKING_NUMBER,
        claimNumbers: ['WTY-000001', 'WTY-000002'],
      },
    })
  })

  test('records a deduplicated internal note on pre-awaiting claims when delivered too early', async () => {
    const preAwaitingClaims = [
      { id: CLAIM_ID, claim_number: 'WTY-000001', status: 'approved', updated_at: new Date() },
    ]
    const { context, execute, persistedEvents } = makeSubscriberContext({
      claims: [],
      preAwaitingClaims,
    })

    await handle(makePayload(), context)
    await handle(makePayload(), context)

    expect(execute).not.toHaveBeenCalled()
    expect(persistedEvents).toHaveLength(1)
    expect(persistedEvents[0]).toMatchObject({
      kind: 'system',
      visibility: 'internal',
      actorUserId: null,
      payload: {
        action: RETURN_DELIVERY_NOT_APPLIED_ACTION,
        shipmentId: SHIPMENT_ID,
        trackingNumber: TRACKING_NUMBER,
        claimStatus: 'approved',
      },
    })
  })

  test('skips when no claim matches the tracking number', async () => {
    const { context, execute, persistedEvents } = makeSubscriberContext({ claims: [], preAwaitingClaims: [] })

    await handle(makePayload(), context)

    expect(execute).not.toHaveBeenCalled()
    expect(persistedEvents).toHaveLength(0)
  })

  test('skips when the shipment row is missing', async () => {
    const { context, execute } = makeSubscriberContext({ shipmentRow: null })

    await handle(makePayload(), context)

    expect(execute).not.toHaveBeenCalled()
  })

  test('skips without throwing when the carrier shipment table is missing', async () => {
    const missingTable = Object.assign(new Error('relation "carrier_shipments" does not exist'), { code: '42P01' })
    const { context, execute } = makeSubscriberContext({ shipmentError: missingTable })

    await expect(handle(makePayload(), context)).resolves.toBeUndefined()

    expect(execute).not.toHaveBeenCalled()
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  test('rethrows claim lookup database errors for persistent delivery retry', async () => {
    const databaseError = new Error('database connection interrupted')
    const { context, execute } = makeSubscriberContext({ claimError: databaseError })

    await expect(handle(makePayload(), context)).rejects.toBe(databaseError)

    expect(execute).not.toHaveBeenCalled()
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.stringContaining('failed to find matching warranty claims'),
      expect.objectContaining({ err: databaseError }),
    )
  })

  test('swallows an invalid-transition command rejection', async () => {
    const { context, execute } = makeSubscriberContext()
    execute.mockRejectedValueOnce(new CrudHttpError(400, {
      error: 'warranty_claims.errors.invalidTransition',
    }))

    await expect(handle(makePayload(), context)).resolves.toBeUndefined()

    expect(mockLoggerError).not.toHaveBeenCalled()
  })
})

describe('warranty claim return-awaiting reconciliation subscriber', () => {
  test('declares the persistent status-changed subscription', () => {
    expect(awaitingMetadata).toEqual({
      event: 'warranty_claims.claim.status_changed',
      persistent: true,
      id: 'warranty_claims:return-awaiting-reconciliation',
    })
  })

  test('ignores status transitions other than awaiting_return', async () => {
    const { queries, context, execute } = makeSubscriberContext()

    await handleAwaiting(makeStatusChangedPayload({ toStatus: 'approved' }), context)

    expect(queries).toHaveLength(0)
    expect(execute).not.toHaveBeenCalled()
  })

  test('fails closed when trusted scope is missing and ignores hostile payload scope', async () => {
    const { queries, context, execute } = makeSubscriberContext()

    await handleAwaiting(
      makeStatusChangedPayload({ tenantId: OTHER_TENANT_ID, organizationId: OTHER_ORG_ID }),
      { ...context, tenantId: null },
    )

    expect(queries).toHaveLength(0)
    expect(execute).not.toHaveBeenCalled()
  })

  test('auto-receives a claim moved to awaiting_return after a matching normalized shipment was delivered', async () => {
    const { queries, context, execute } = makeSubscriberContext({
      singleClaimRow: {
        id: CLAIM_ID,
        claim_number: 'WTY-000001',
        status: 'awaiting_return',
        return_tracking_number: ' mock mv7h cafnknqo ',
        updated_at: new Date(),
      },
      shipmentRow: {
        id: SHIPMENT_ID,
        tracking_number: 'MOCKMV7HCAFNKNQO',
        unified_status: 'delivered',
      },
      competingClaims: [
        {
          id: CLAIM_ID,
          claim_number: 'WTY-000001',
          status: 'awaiting_return',
          return_tracking_number: ' mock mv7h cafnknqo ',
          updated_at: new Date(),
        },
      ],
    })

    await handleAwaiting(
      makeStatusChangedPayload({ tenantId: OTHER_TENANT_ID, organizationId: OTHER_ORG_ID }),
      context,
    )

    expect(queries[0].parameters).toEqual([CLAIM_ID, TENANT_ID, ORG_ID])
    expect(queries[1].sql).toContain('"unified_status" = $')
    expect(queries[1].sql).toContain('upper(regexp_replace("tracking_number", \'\\s+\', \'\', \'g\')) = $')
    expect(queries[1].sql).toContain('desc nulls last')
    expect(queries[1].parameters).toEqual([TENANT_ID, ORG_ID, 'delivered', 'MOCKMV7HCAFNKNQO', 1])
    expect(execute).toHaveBeenCalledWith('warranty_claims.claim.transition', {
      input: {
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'MOCKMV7HCAFNKNQO',
      },
      ctx: expect.objectContaining({
        auth: null,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        systemActor: true,
      }),
    })
  })

  test('skips without error when no delivered shipment matches', async () => {
    const { context, execute, persistedEvents } = makeSubscriberContext({ shipmentRow: null })

    await handleAwaiting(makeStatusChangedPayload(), context)

    expect(execute).not.toHaveBeenCalled()
    expect(persistedEvents).toHaveLength(0)
  })

  test('skips without throwing when carrier_shipments table is missing', async () => {
    const missingTable = Object.assign(new Error('relation "carrier_shipments" does not exist'), { code: '42P01' })
    const { context, execute } = makeSubscriberContext({ shipmentError: missingTable })

    await expect(handleAwaiting(makeStatusChangedPayload(), context)).resolves.toBeUndefined()

    expect(execute).not.toHaveBeenCalled()
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  test('warns, skips, and records ambiguous event when another claim already holds or received the tracking number', async () => {
    const { context, execute, persistedEvents } = makeSubscriberContext({
      singleClaimRow: {
        id: CLAIM_ID,
        claim_number: 'WTY-000001',
        status: 'awaiting_return',
        return_tracking_number: TRACKING_NUMBER,
        updated_at: new Date(),
      },
      competingClaims: [
        { id: CLAIM_TWO_ID, claim_number: 'WTY-000002', status: 'received', updated_at: new Date() },
        { id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', updated_at: new Date() },
      ],
    })

    await handleAwaiting(makeStatusChangedPayload(), context)

    expect(execute).not.toHaveBeenCalled()
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('matched multiple warranty claims'),
      expect.objectContaining({
        claimNumbers: ['WTY-000001', 'WTY-000002'],
        otherStatuses: ['received'],
      }),
    )
    expect(persistedEvents).toHaveLength(1)
    expect(persistedEvents[0]).toMatchObject({
      kind: 'system',
      visibility: 'internal',
      actorUserId: null,
      payload: {
        action: RETURN_DELIVERY_AMBIGUOUS_ACTION,
        shipmentId: SHIPMENT_ID,
        trackingNumber: TRACKING_NUMBER,
        claimNumbers: ['WTY-000001', 'WTY-000002'],
      },
    })
  })

  test('swallows an invalid-transition race cleanly', async () => {
    const { context, execute } = makeSubscriberContext()
    execute.mockRejectedValueOnce(new CrudHttpError(400, {
      error: 'warranty_claims.errors.invalidTransition',
    }))

    await expect(handleAwaiting(makeStatusChangedPayload(), context)).resolves.toBeUndefined()
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  test('rethrows database errors during competing-claim check for persistent retry', async () => {
    const dbError = new Error('transient db failure')
    const { context, execute } = makeSubscriberContext({ competingClaimError: dbError })

    await expect(handleAwaiting(makeStatusChangedPayload(), context)).rejects.toBe(dbError)
    expect(execute).not.toHaveBeenCalled()
  })

  test('skips recording a 1-claim ambiguous note if late auto-receive loses a race and competing claim disappeared', async () => {
    const { context, execute, persistedEvents } = makeSubscriberContext()
    execute.mockRejectedValueOnce(new CrudHttpError(409, {
      error: 'warranty_claims.errors.invalidTransition',
      code: RETURN_TRACKING_AMBIGUOUS_ERROR_CODE,
    }))

    await handleAwaiting(makeStatusChangedPayload(), context)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(persistedEvents).toHaveLength(0)
  })

  test('sets matchLimitReached accurately only when rows exceed MAX_RETURN_TRACKING_MATCHES', async () => {
    const exactLimitClaims = Array.from({ length: MAX_RETURN_TRACKING_MATCHES }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      claim_number: `WTY-${String(index + 1).padStart(6, '0')}`,
      status: index === 0 ? 'awaiting_return' : 'received',
      return_tracking_number: TRACKING_NUMBER,
      updated_at: new Date(),
    }))
    const exactCtx = makeSubscriberContext({
      singleClaimRow: exactLimitClaims[0],
      competingClaims: exactLimitClaims,
    })
    await handleAwaiting(makeStatusChangedPayload({ id: exactLimitClaims[0].id, claimId: exactLimitClaims[0].id }), exactCtx.context)
    expect(mockLoggerWarn).toHaveBeenLastCalledWith(
      expect.stringContaining('matched multiple warranty claims'),
      expect.objectContaining({ matchLimitReached: false }),
    )

    const overLimitClaims = [
      ...exactLimitClaims,
      {
        id: `00000000-0000-4000-8000-${String(MAX_RETURN_TRACKING_MATCHES + 1).padStart(12, '0')}`,
        claim_number: `WTY-${String(MAX_RETURN_TRACKING_MATCHES + 1).padStart(6, '0')}`,
        status: 'received',
        return_tracking_number: TRACKING_NUMBER,
        updated_at: new Date(),
      },
    ]
    const overCtx = makeSubscriberContext({
      singleClaimRow: overLimitClaims[0],
      competingClaims: overLimitClaims,
    })
    await handleAwaiting(makeStatusChangedPayload({ id: overLimitClaims[0].id, claimId: overLimitClaims[0].id }), overCtx.context)
    expect(mockLoggerWarn).toHaveBeenLastCalledWith(
      expect.stringContaining('matched multiple warranty claims'),
      expect.objectContaining({ matchLimitReached: true }),
    )
  })
})

describe('warranty claim transition system note', () => {
  test('locks claim row before a single advisory lock and refuses auto-receive with 409 when a competing claim exists', async () => {
    const executedSql: Array<{ sql: string; params: unknown[] }> = []
    mockTransitionClaim = {
      id: CLAIM_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      claimNumber: 'WTY-000001',
      claimType: 'return',
      status: 'awaiting_return',
      returnTrackingNumber: ' mock mv7h ',
      customerId: null,
      externalRef: null,
      awaitingStaffReply: false,
      slaPausedAt: null,
      updatedAt: new Date(),
      deletedAt: null,
    } as WarrantyClaim

    const db = createCapturingKysely(() => ({ rows: [{ id: CLAIM_TWO_ID }] }))
    const fork = {
      execute: async (sqlText: string, params: unknown[]) => {
        mockLockEvents.push('advisory_lock')
        executedSql.push({ sql: sqlText, params })
        return []
      },
      create: (_entity: unknown, data: Record<string, unknown>) => data,
      persist: jest.fn(),
      getKysely: () => db,
    }
    const em = { fork: () => fork } as unknown as EntityManager
    const ctx: CommandRuntimeContext = {
      container: {
        resolve: <T = unknown>(name: string): T => {
          if (name === 'em') return em as T
          if (name === 'dataEngine') return { markOrmEntityChange: jest.fn() } as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      } as CommandRuntimeContext['container'],
      auth: null,
      organizationScope: { selectedId: ORG_ID, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
      systemActor: true,
    }

    await expect(
      transitionClaimCommand.execute({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'MOCKMV7H',
      }, ctx),
    ).rejects.toMatchObject({
      status: 409,
      body: {
        error: 'warranty_claims.errors.invalidTransition',
        code: RETURN_TRACKING_AMBIGUOUS_ERROR_CODE,
      },
    })

    expect(mockLockEvents).toEqual([`row_lock:${String(LockMode.PESSIMISTIC_WRITE)}`, 'advisory_lock'])
    expect(executedSql).toEqual([
      {
        sql: 'select pg_advisory_xact_lock(hashtextextended(?, 0))',
        params: [buildReturnTrackingLockKey({ tenantId: TENANT_ID, organizationId: ORG_ID }, 'MOCKMV7H')],
      },
    ])
  })

  test('refuses auto-receive with 400 if status changed, tracking was cleared, or tracking changed under row lock', async () => {
    const baseClaim = {
      id: CLAIM_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      claimNumber: 'WTY-000001',
      claimType: 'return',
      status: 'awaiting_return',
      returnTrackingNumber: 'MOCK-1',
      customerId: null,
      externalRef: null,
      awaitingStaffReply: false,
      slaPausedAt: null,
      updatedAt: new Date(),
      deletedAt: null,
    } as WarrantyClaim
    const executedSql: string[] = []
    const fork = {
      execute: async (sqlText: string) => {
        executedSql.push(sqlText)
        return []
      },
      create: (_entity: unknown, data: Record<string, unknown>) => data,
      persist: jest.fn(),
      getKysely: () => createCapturingKysely(() => ({ rows: [] })),
    }
    const em = { fork: () => fork } as unknown as EntityManager
    const ctx: CommandRuntimeContext = {
      container: {
        resolve: <T = unknown>(name: string): T => {
          if (name === 'em') return em as T
          if (name === 'dataEngine') return { markOrmEntityChange: jest.fn() } as T
          throw new Error(`Unexpected dependency: ${name}`)
        },
      } as CommandRuntimeContext['container'],
      auth: null,
      organizationScope: { selectedId: ORG_ID, filterIds: null, allowedIds: null, tenantId: TENANT_ID },
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
      systemActor: true,
    }

    // 1. status changed under lock
    mockTransitionClaimQueue = [
      { ...baseClaim },
      { ...baseClaim, status: 'cancelled' },
    ]
    await expect(
      transitionClaimCommand.execute({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'MOCK-1',
      }, ctx),
    ).rejects.toMatchObject({ status: 400, body: { error: 'warranty_claims.errors.invalidTransition' } })

    // 2. tracking cleared under lock
    mockTransitionClaimQueue = [
      { ...baseClaim },
      { ...baseClaim, returnTrackingNumber: null },
    ]
    await expect(
      transitionClaimCommand.execute({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'MOCK-1',
      }, ctx),
    ).rejects.toMatchObject({ status: 400, body: { error: 'warranty_claims.errors.invalidTransition' } })

    // 3. tracking changed under lock
    mockTransitionClaimQueue = [
      { ...baseClaim },
      { ...baseClaim, returnTrackingNumber: 'OTHER-2' },
    ]
    await expect(
      transitionClaimCommand.execute({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'MOCK-1',
      }, ctx),
    ).rejects.toMatchObject({ status: 400, body: { error: 'warranty_claims.errors.invalidTransition' } })

    // 4. tracking changed before command entry (both initial and locked reads have OTHER-2 while expected is MOCK-1)
    mockTransitionClaimQueue = [
      { ...baseClaim, returnTrackingNumber: 'OTHER-2' },
      { ...baseClaim, returnTrackingNumber: 'OTHER-2' },
    ]
    await expect(
      transitionClaimCommand.execute({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'MOCK-1',
      }, ctx),
    ).rejects.toMatchObject({ status: 400, body: { error: 'warranty_claims.errors.invalidTransition' } })

    // 5. missing expectedReturnTrackingNumber fails closed without locking
    mockTransitionClaimQueue = [{ ...baseClaim }]
    await expect(
      transitionClaimCommand.execute({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
      }, ctx),
    ).rejects.toMatchObject({ status: 400, body: { error: 'warranty_claims.errors.invalidTransition' } })

    expect(executedSql).toHaveLength(0)
  })

  test('rejects auto-receive when a staff return-label update changes tracking between subscriber lookup and command entry', async () => {
    const claimWithNewTracking: WarrantyClaim = {
      id: CLAIM_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      claimNumber: 'WTY-000001',
      claimType: 'return',
      status: 'awaiting_return',
      returnTrackingNumber: 'TRACKING-B',
      customerId: null,
      externalRef: null,
      awaitingStaffReply: false,
      slaPausedAt: null,
      updatedAt: new Date(),
      deletedAt: null,
    } as WarrantyClaim

    // 1. return-shipment-tracking subscriber matched TRACKING-A, then staff updated claim to TRACKING-B before command entry
    const deliveredCtx = makeSubscriberContext({
      shipmentRow: { id: SHIPMENT_ID, tracking_number: 'tracking a', unified_status: 'delivered' },
      claims: [{ id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', return_tracking_number: 'TRACKING-A', updated_at: new Date() }],
    })
    const deliveredMutatedClaim = { ...claimWithNewTracking }
    deliveredCtx.execute.mockImplementationOnce(async (_commandId, command) => {
      mockLoadedClaimsById[CLAIM_ID] = deliveredMutatedClaim
      const result = await transitionClaimCommand.execute(command.input, makeSystemActorTransitionContext())
      return { result, logEntry: null }
    })

    await expect(handle(makePayload(), deliveredCtx.context)).resolves.toBeUndefined()
    expect(deliveredCtx.execute).toHaveBeenCalledTimes(1)
    expect(deliveredCtx.execute).toHaveBeenCalledWith('warranty_claims.claim.transition', expect.objectContaining({
      input: expect.objectContaining({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'TRACKINGA',
      }),
    }))
    expect(deliveredMutatedClaim.status).toBe('awaiting_return')
    expect(mockTimelineEvents).toHaveLength(0)
    expect(mockLoggerDebug).toHaveBeenCalledWith(
      expect.stringContaining('claim no longer accepts received transition'),
      expect.objectContaining({ claimId: CLAIM_ID, shipmentId: SHIPMENT_ID }),
    )
    expect(mockLoggerError).not.toHaveBeenCalled()

    // 2. return-awaiting-reconciliation subscriber matched TRACKING-A, then staff updated claim to TRACKING-B before command entry
    const awaitingCtx = makeSubscriberContext({
      singleClaimRow: { id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', return_tracking_number: 'TRACKING A', updated_at: new Date() },
      shipmentRow: { id: SHIPMENT_ID, tracking_number: 'TRACKINGA', unified_status: 'delivered' },
      competingClaims: [{ id: CLAIM_ID, claim_number: 'WTY-000001', status: 'awaiting_return', return_tracking_number: 'TRACKING A', updated_at: new Date() }],
    })
    const awaitingMutatedClaim = { ...claimWithNewTracking }
    awaitingCtx.execute.mockImplementationOnce(async (_commandId, command) => {
      mockLoadedClaimsById[CLAIM_ID] = awaitingMutatedClaim
      const result = await transitionClaimCommand.execute(command.input, makeSystemActorTransitionContext())
      return { result, logEntry: null }
    })

    await expect(handleAwaiting(makeStatusChangedPayload(), awaitingCtx.context)).resolves.toBeUndefined()
    expect(awaitingCtx.execute).toHaveBeenCalledTimes(1)
    expect(awaitingCtx.execute).toHaveBeenCalledWith('warranty_claims.claim.transition', expect.objectContaining({
      input: expect.objectContaining({
        id: CLAIM_ID,
        toStatus: 'received',
        systemNote: SYSTEM_NOTE,
        expectedReturnTrackingNumber: 'TRACKINGA',
      }),
    }))
    expect(awaitingMutatedClaim.status).toBe('awaiting_return')
    expect(mockTimelineEvents).toHaveLength(0)
    expect(mockLoggerDebug).toHaveBeenCalledWith(
      expect.stringContaining('claim no longer accepts received transition'),
      expect.objectContaining({ claimId: CLAIM_ID, shipmentId: SHIPMENT_ID }),
    )
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  test('accepts only warranty-claim translation keys', () => {
    expect(transitionClaimInputSchema.parse({
      id: CLAIM_ID,
      toStatus: 'received',
      systemNote: SYSTEM_NOTE,
    }).systemNote).toBe(SYSTEM_NOTE)
    expect(() => transitionClaimInputSchema.parse({
      id: CLAIM_ID,
      toStatus: 'received',
      systemNote: 'Return shipment delivered',
    })).toThrow()
  })

  test('stores the system note in the customer-visible status-change timeline payload', async () => {
    mockTransitionClaim = {
      id: CLAIM_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      claimNumber: 'WTY-000001',
      claimType: 'warranty',
      status: 'awaiting_return',
      returnTrackingNumber: TRACKING_NUMBER,
      customerId: null,
      externalRef: null,
      awaitingStaffReply: false,
      slaPausedAt: null,
      updatedAt: new Date(),
      deletedAt: null,
    } as WarrantyClaim

    await transitionClaimCommand.execute({
      id: CLAIM_ID,
      toStatus: 'received',
      systemNote: SYSTEM_NOTE,
      expectedReturnTrackingNumber: TRACKING_NUMBER,
    }, makeTransitionCommandContext())

    expect(mockTimelineEvents).toHaveLength(1)
    expect(mockTimelineEvents[0]).toMatchObject({
      kind: 'status_changed',
      visibility: 'customer',
      payload: {
        from: 'awaiting_return',
        to: 'received',
        systemNote: SYSTEM_NOTE,
      },
    })
  })

  test('attributes a system-actor transition to no user instead of a non-existent actor id', async () => {
    mockTransitionClaim = {
      id: CLAIM_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      claimNumber: 'WTY-000001',
      claimType: 'warranty',
      status: 'awaiting_return',
      returnTrackingNumber: TRACKING_NUMBER,
      customerId: null,
      externalRef: null,
      awaitingStaffReply: false,
      slaPausedAt: null,
      updatedAt: new Date(),
      deletedAt: null,
    } as WarrantyClaim

    await transitionClaimCommand.execute({
      id: CLAIM_ID,
      toStatus: 'received',
      systemNote: SYSTEM_NOTE,
      expectedReturnTrackingNumber: TRACKING_NUMBER,
    }, makeSystemActorTransitionContext())

    expect(mockTimelineEvents).toHaveLength(1)
    expect(mockTimelineEvents[0]).toMatchObject({
      kind: 'status_changed',
      actorUserId: null,
    })
  })
})
