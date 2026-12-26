/** @jest-environment node */

/**
 * Rule and rule-set writes accept any non-empty `timezone` (#7034). Narrowing
 * the exported schemas would break `BACKWARD_COMPATIBILITY.md`, so — like the
 * replace endpoints in #5868 — an unresolvable zone is still persisted but
 * flagged with a `[deprecated]` warning ahead of the 400 in a future minor.
 */

import { createContainer, asValue, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import {
  plannerAvailabilityRuleCreateSchema,
  plannerAvailabilityRuleSetCreateSchema,
  plannerAvailabilityRuleSetUpdateSchema,
  plannerAvailabilityRuleUpdateSchema,
} from '../../data/validators'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string) => key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  setCustomFieldsIfAny: jest.fn(async () => undefined),
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: () => Promise<unknown> }) => em.findOne()),
  findWithDecryption: jest.fn(async () => []),
}))

const mockLogger = jest.requireMock('@open-mercato/shared/lib/logger').createLogger('test') as {
  warn: jest.Mock
}

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SUBJECT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const RECORD_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const UNRESOLVABLE = 'Europe/Warszawa'
const RESOLVABLE = ['Europe/Warsaw', 'UTC', 'Etc/GMT+2']

function makeEm(existing: Record<string, unknown> | null = null) {
  const created: Record<string, unknown>[] = []
  const em: Record<string, unknown> = {
    transactional: jest.fn(async (run) => run(em)),
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => existing),
    create: jest.fn((_cls: unknown, data: Record<string, unknown>) => {
      const row = { id: RECORD_ID, ...data }
      created.push(row)
      return row
    }),
    persist: jest.fn(() => undefined),
    flush: jest.fn(async () => undefined),
    fork() {
      return this
    },
  }
  return { em, created }
}

function makeCtx(em: unknown) {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({ em: asValue(em), dataEngine: asValue({}) })
  return {
    container,
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: new Request('https://example.test/api/planner/availability', { method: 'POST' }),
  }
}

function existingRecord(timezone: string) {
  return {
    id: RECORD_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    subjectType: 'member',
    subjectId: SUBJECT_ID,
    name: 'Office hours',
    timezone,
    rrule: 'DTSTART:20260615T090000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO',
    exdates: [],
    kind: 'availability',
    deletedAt: null,
  }
}

const ruleCreateInput = (timezone: string) => ({
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  subjectType: 'member',
  subjectId: SUBJECT_ID,
  timezone,
  rrule: 'DTSTART:20260615T090000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO',
})

const ruleSetCreateInput = (timezone: string) => ({
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  name: 'Office hours',
  timezone,
})

type Case = {
  commandId: string
  input: (timezone: string) => Record<string, unknown>
  existing: boolean
}

const CASES: Case[] = [
  { commandId: 'planner.availability.create', input: ruleCreateInput, existing: false },
  { commandId: 'planner.availability.update', input: (timezone) => ({ id: RECORD_ID, timezone }), existing: true },
  { commandId: 'planner.availability-rule-sets.create', input: ruleSetCreateInput, existing: false },
  { commandId: 'planner.availability-rule-sets.update', input: (timezone) => ({ id: RECORD_ID, timezone }), existing: true },
]

async function run(testCase: Case, timezone: string) {
  const record = testCase.existing ? existingRecord('UTC') : null
  const { em, created } = makeEm(record)
  const handler = commandRegistry.get(testCase.commandId)
  expect(handler).toBeTruthy()
  await handler!.execute(testCase.input(timezone) as never, makeCtx(em) as never)
  return record ?? created[0]
}

describe('planner rule and rule-set writes flag an unresolvable timezone (#7034)', () => {
  beforeAll(async () => {
    await import('../availability')
    await import('../availability-rule-sets')
  })

  beforeEach(() => {
    mockLogger.warn.mockClear()
  })

  describe.each(CASES)('$commandId', (testCase) => {
    it('persists the value as given and warns once with the command id', async () => {
      const row = await run(testCase, UNRESOLVABLE)
      expect(row?.timezone).toBe(UNRESOLVABLE)
      expect(mockLogger.warn).toHaveBeenCalledTimes(1)
      const [message, meta] = mockLogger.warn.mock.calls[0]
      expect(message).toMatch(/^\[deprecated\]/)
      expect(meta).toEqual({ commandId: testCase.commandId, timezone: UNRESOLVABLE, fallback: 'UTC' })
    })

    it.each(RESOLVABLE)('stays silent for %s', async (zone) => {
      const row = await run(testCase, zone)
      expect(row?.timezone).toBe(zone)
      expect(mockLogger.warn).not.toHaveBeenCalled()
    })
  })

  it.each(['planner.availability.update', 'planner.availability-rule-sets.update'])(
    '%s does not warn when timezone is omitted, even if the stored value is unresolvable',
    async (commandId) => {
      const record = existingRecord(UNRESOLVABLE)
      const { em } = makeEm(record)
      await commandRegistry.get(commandId)!.execute({ id: RECORD_ID, name: 'Renamed', note: 'x' } as never, makeCtx(em) as never)
      expect(record.timezone).toBe(UNRESOLVABLE)
      expect(mockLogger.warn).not.toHaveBeenCalled()
    },
  )

  it('keeps accepting an unresolvable zone in all four schemas (no narrowing before the deprecation window ends)', () => {
    expect(plannerAvailabilityRuleCreateSchema.safeParse(ruleCreateInput(UNRESOLVABLE)).success).toBe(true)
    expect(plannerAvailabilityRuleUpdateSchema.safeParse({ id: RECORD_ID, timezone: UNRESOLVABLE }).success).toBe(true)
    expect(plannerAvailabilityRuleSetCreateSchema.safeParse(ruleSetCreateInput(UNRESOLVABLE)).success).toBe(true)
    expect(plannerAvailabilityRuleSetUpdateSchema.safeParse({ id: RECORD_ID, timezone: UNRESOLVABLE }).success).toBe(true)
  })
})
