/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const administration = {
  invalidateGrantCaches: jest.fn(async (_container: unknown, _input: { tenantId: string | null; userId: string | null }) => undefined),
}

jest.mock('../services/grantAdministration', () => administration)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.find(entity, where, options),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.findOne(entity, where, options),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (em: { flush: () => Promise<void> }, phases: Array<() => unknown>) => {
    for (const phase of phases) {
      await phase()
      await em.flush()
    }
  },
}))

import { User } from '@open-mercato/core/modules/auth/data/entities'
import { AccessScopeReportingClosure, AccessScopeReportingLine } from '../data/entities'
import { clearReportingLineCommand, setReportingLineCommand } from '../commands/reportingLines'
import { compareCodeUnits } from '../lib/resolution'

const TENANT = '10000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '10000000-0000-4000-8000-000000000002'

function uid(index: number): string {
  return `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

const [ALICE, BOB, CAROL, DAVE, ERIN, FRANK] = [1, 2, 3, 4, 5, 6].map(uid)

type Row = Record<string, unknown>

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key]
    if (expected === null) return actual === null || actual === undefined
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      const condition = expected as { $in?: unknown[]; $lte?: number }
      if (condition.$in) return condition.$in.includes(actual)
      if (condition.$lte !== undefined) return typeof actual === 'number' && actual <= condition.$lte
    }
    return actual === expected
  })
}

function createStore(options: { users?: string[]; caps?: { depth?: number; reach?: number }; tenantWide?: boolean } = {}) {
  const users: Row[] = (options.users ?? [ALICE, BOB, CAROL, DAVE, ERIN, FRANK]).map((id) => ({ id, tenantId: TENANT, deletedAt: null }))
  const lines: Row[] = []
  let closure: Row[] = []
  let sequence = 0
  const tableOf = (entity: unknown): Row[] => {
    if (entity === AccessScopeReportingClosure) return closure
    if (entity === AccessScopeReportingLine) return lines
    if (entity === User) return users
    throw new Error('[internal] unexpected entity')
  }
  const em = {
    find: jest.fn(async (entity: unknown, where: Row) => tableOf(entity).filter((row) => matches(row, where))),
    findOne: jest.fn(async (entity: unknown, where: Row) => tableOf(entity).find((row) => matches(row, where)) ?? null),
    count: jest.fn(async (entity: unknown, where: Row) => tableOf(entity).filter((row) => matches(row, where)).length),
    nativeDelete: jest.fn(async (_entity: unknown, where: Row) => {
      const before = closure.length
      closure = closure.filter((row) => !matches(row, where))
      return before - closure.length
    }),
    insertMany: jest.fn(async (_entity: unknown, rows: Row[]) => { closure.push(...rows) }),
    execute: jest.fn(async () => []),
    create: jest.fn((_entity: unknown, data: Row) => {
      sequence += 1
      return { id: uid(900 + sequence), createdAt: new Date(), updatedAt: new Date('2026-12-11T00:00:00.000Z'), deletedAt: null, ...data }
    }),
    persist: jest.fn((row: Row) => { lines.push(row) }),
    flush: jest.fn(async () => undefined),
    fork: () => em,
  }
  const configService = {
    getValue: jest.fn(async (_module: string, name: string, opts?: { defaultValue?: unknown }) => {
      if (name === 'reporting_depth_cap' && options.caps?.depth !== undefined) return options.caps.depth
      if (name === 'reporting_reach_cap' && options.caps?.reach !== undefined) return options.caps.reach
      return opts?.defaultValue ?? null
    }),
  }
  const dataEngine = { markOrmEntityChange: jest.fn() }
  const rbacService = {
    resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: options.tenantWide !== false, filterOrganizationIds: () => [] })),
    loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null })),
  }
  const services: Record<string, unknown> = { em, dataEngine, moduleConfigService: configService, rbacService }
  const container = {
    resolve: (name: string) => {
      if (name in services) return services[name]
      throw new Error(`[internal] missing ${name}`)
    },
    hasRegistration: (name: string) => name in services,
  }
  const ctx = {
    container,
    auth: { sub: 'admin', tenantId: TENANT, orgId: null },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
  const closureKeys = () => closure
    .map((row) => `${row.ancestorUserId}>${row.descendantUserId}@${row.depth}`)
    .sort(compareCodeUnits)
  const liveLines = () => lines.filter((row) => row.deletedAt === null)
  return { ctx, em, lines, liveLines, closureKeys, configService }
}

async function rejection(promise: Promise<unknown>): Promise<CrudHttpError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CrudHttpError) return error
    throw error
  }
  throw new Error('[internal] expected a CrudHttpError')
}

function invalidatedUsers(): string[] {
  return administration.invalidateGrantCaches.mock.calls
    .map(([, input]) => input.userId)
    .filter((userId): userId is string => typeof userId === 'string')
    .sort(compareCodeUnits)
}

function key(ancestor: string, descendant: string, depth: number): string {
  return `${ancestor}>${descendant}@${depth}`
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('reporting line commands', () => {
  it('sets a manager, maintains the closure in the transaction and invalidates the ancestors', async () => {
    const store = createStore()
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    await setReportingLineCommand.execute({ userId: CAROL, managerUserId: BOB }, store.ctx)
    expect(store.closureKeys()).toEqual([key(ALICE, BOB, 1), key(ALICE, CAROL, 2), key(BOB, CAROL, 1)].sort(compareCodeUnits))
    expect(store.em.execute).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), [`access_scopes:reporting:${TENANT}`])
    expect(invalidatedUsers()).toEqual([ALICE, ALICE, BOB].sort(compareCodeUnits))
    expect(store.liveLines()).toEqual([
      expect.objectContaining({ userId: BOB, managerUserId: ALICE, source: 'manual' }),
      expect.objectContaining({ userId: CAROL, managerUserId: BOB, source: 'manual' }),
    ])
  })

  it('moves a subtree and invalidates both the former and the new ancestors', async () => {
    const store = createStore()
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    await setReportingLineCommand.execute({ userId: CAROL, managerUserId: BOB }, store.ctx)
    await setReportingLineCommand.execute({ userId: ERIN, managerUserId: DAVE }, store.ctx)
    administration.invalidateGrantCaches.mockClear()
    const result = await setReportingLineCommand.execute({ userId: BOB, managerUserId: ERIN }, store.ctx)
    expect(result).toMatchObject({ userId: BOB, managerUserId: ERIN, changed: true, skipped: null })
    expect(store.closureKeys()).toEqual([
      key(BOB, CAROL, 1),
      key(DAVE, BOB, 2),
      key(DAVE, CAROL, 3),
      key(DAVE, ERIN, 1),
      key(ERIN, BOB, 1),
      key(ERIN, CAROL, 2),
    ].sort(compareCodeUnits))
    expect(invalidatedUsers()).toEqual([ALICE, DAVE, ERIN].sort(compareCodeUnits))
  })

  it('clears a manager, removing the subtree rows of former ancestors only', async () => {
    const store = createStore()
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    await setReportingLineCommand.execute({ userId: CAROL, managerUserId: BOB }, store.ctx)
    administration.invalidateGrantCaches.mockClear()
    const result = await clearReportingLineCommand.execute({ userId: BOB }, store.ctx)
    expect(result).toMatchObject({ managerUserId: null, changed: true })
    expect(store.closureKeys()).toEqual([key(BOB, CAROL, 1)])
    expect(store.liveLines().map((line) => line.userId)).toEqual([CAROL])
    expect(invalidatedUsers()).toEqual([ALICE])
  })

  it('rejects cycles with 422 ACCESS_SCOPE_REPORTING_CYCLE and leaves the closure untouched', async () => {
    const store = createStore()
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    await setReportingLineCommand.execute({ userId: CAROL, managerUserId: BOB }, store.ctx)
    const before = store.closureKeys()
    const error = await rejection(setReportingLineCommand.execute({ userId: ALICE, managerUserId: CAROL }, store.ctx))
    expect(error.status).toBe(422)
    expect(error.body).toMatchObject({ code: 'ACCESS_SCOPE_REPORTING_CYCLE' })
    const self = await rejection(setReportingLineCommand.execute({ userId: DAVE, managerUserId: DAVE }, store.ctx))
    expect(self.body).toMatchObject({ code: 'ACCESS_SCOPE_REPORTING_CYCLE' })
    expect(store.closureKeys()).toEqual(before)
    expect(store.em.nativeDelete).not.toHaveBeenCalled()
  })

  it('enforces the tenant depth cap read through the module config', async () => {
    const store = createStore({ caps: { depth: 2 } })
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    await setReportingLineCommand.execute({ userId: CAROL, managerUserId: BOB }, store.ctx)
    const error = await rejection(setReportingLineCommand.execute({ userId: DAVE, managerUserId: CAROL }, store.ctx))
    expect(error.status).toBe(422)
    expect(error.body).toMatchObject({ code: 'ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED', depth: 3, cap: 2 })
    expect(store.configService.getValue).toHaveBeenCalledWith('access_scopes', 'reporting_depth_cap', expect.objectContaining({ scope: { tenantId: TENANT } }))
  })

  it('enforces the tenant reach cap on every ancestor', async () => {
    const store = createStore({ caps: { reach: 2 } })
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    await setReportingLineCommand.execute({ userId: CAROL, managerUserId: BOB }, store.ctx)
    const error = await rejection(setReportingLineCommand.execute({ userId: DAVE, managerUserId: BOB }, store.ctx))
    expect(error.status).toBe(422)
    expect(error.body).toMatchObject({ code: 'ACCESS_SCOPE_REPORTING_REACH_EXCEEDED', managerUserId: ALICE, reach: 3, cap: 2 })
  })

  it('answers 409 to a stale updatedAt and 404 to a user outside the tenant', async () => {
    const store = createStore({ users: [ALICE, BOB, CAROL] })
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    const stale = await rejection(setReportingLineCommand.execute({
      userId: BOB,
      managerUserId: CAROL,
      updatedAt: '2026-01-01T00:00:00.000Z',
    }, store.ctx))
    expect(stale.status).toBe(409)
    expect(store.liveLines()[0]).toMatchObject({ managerUserId: ALICE })
    const missing = await rejection(setReportingLineCommand.execute({ userId: BOB, managerUserId: DAVE }, store.ctx))
    expect(missing.status).toBe(404)
    const crossTenant = createStore()
    const ctx = { ...crossTenant.ctx, auth: { sub: 'admin', tenantId: OTHER_TENANT, orgId: null } } as unknown as CommandRuntimeContext
    await expect(rejection(setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, ctx))).resolves.toMatchObject({ status: 404 })
  })

  it('never lets an sso change overwrite or clear a manual line, but updates sso lines', async () => {
    const store = createStore()
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    const overwrite = await setReportingLineCommand.execute({ userId: BOB, managerUserId: CAROL, source: 'sso' }, store.ctx)
    expect(overwrite).toMatchObject({ skipped: 'protected_source', changed: false })
    const clear = await clearReportingLineCommand.execute({ userId: BOB, source: 'sso' }, store.ctx)
    expect(clear).toMatchObject({ skipped: 'protected_source' })
    expect(store.liveLines()[0]).toMatchObject({ managerUserId: ALICE, source: 'manual' })

    await setReportingLineCommand.execute({ userId: DAVE, managerUserId: ALICE, source: 'sso' }, store.ctx)
    await setReportingLineCommand.execute({ userId: DAVE, managerUserId: CAROL, source: 'sso' }, store.ctx)
    expect(store.liveLines().find((line) => line.userId === DAVE)).toMatchObject({ managerUserId: CAROL, source: 'sso' })
    await clearReportingLineCommand.execute({ userId: DAVE, source: 'sso' }, store.ctx)
    expect(store.liveLines().find((line) => line.userId === DAVE)).toBeUndefined()
  })

  it('treats setting the same manager as a no-op without invalidation', async () => {
    const store = createStore()
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    administration.invalidateGrantCaches.mockClear()
    const result = await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    expect(result.changed).toBe(false)
    expect(administration.invalidateGrantCaches).not.toHaveBeenCalled()
  })

  it('undo restores the previous manager and the closure', async () => {
    const store = createStore()
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE }, store.ctx)
    const before = { id: 'line', tenantId: TENANT, userId: BOB, managerUserId: ALICE, source: 'manual', updatedAt: '2026-12-11T00:00:00.000Z' }
    await setReportingLineCommand.execute({ userId: BOB, managerUserId: CAROL }, store.ctx)
    expect(store.closureKeys()).toEqual([key(CAROL, BOB, 1)])
    await setReportingLineCommand.undo!({
      ctx: store.ctx,
      logEntry: { commandPayload: { undo: { userId: BOB, before, after: null } } },
    } as unknown as Parameters<NonNullable<typeof setReportingLineCommand.undo>>[0])
    expect(store.closureKeys()).toEqual([key(ALICE, BOB, 1)])
    await setReportingLineCommand.undo!({
      ctx: store.ctx,
      logEntry: { commandPayload: { undo: { userId: BOB, before: null, after: null } } },
    } as unknown as Parameters<NonNullable<typeof setReportingLineCommand.undo>>[0])
    expect(store.closureKeys()).toEqual([])
    expect(store.liveLines()).toEqual([])
  })
})

describe('reporting line removed since the form was opened', () => {
  it('answers 409 to a set and a clear that carry the version of the removed line', async () => {
    const store = createStore()
    const updatedAt = '2026-12-10T00:00:00.000Z'
    await expect(rejection(setReportingLineCommand.execute({ userId: BOB, managerUserId: ALICE, updatedAt }, store.ctx)))
      .resolves.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    await expect(rejection(clearReportingLineCommand.execute({ userId: BOB, updatedAt }, store.ctx))).resolves.toMatchObject({ status: 409 })
    expect(store.liveLines()).toEqual([])
  })
})
