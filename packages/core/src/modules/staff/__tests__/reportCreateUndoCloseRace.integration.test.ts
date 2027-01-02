/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { LockMode, MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import {
  StaffTeamMember,
  StaffTimeEntry,
  StaffTimeProject,
  StaffTimeReport,
  StaffTimeReportEntry,
  StaffTimeReportEvent,
  StaffTimeReportProject,
  StaffTimeTask,
} from '../data/entities'
import '../commands/timesheets-reports'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args.slice(0, 3))),
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args.slice(0, 3))),
}))

jest.mock('../events', () => ({
  emitStaffEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../lib/time-tracking/listProjectAccess', () => ({
  resolveStaffProjectAccess: jest.fn(async () => ({ canManageAll: true, projectIds: [], staffMemberId: null })),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'staff_report_undo_race_test'
const DATABASE_USER = 'staff_report_undo_race'
const DATABASE_PASSWORD = 'staff_report_undo_race'
const CASE_TIMEOUT_MS = 30_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Deferred = { promise: Promise<void>; resolve: () => void }

type Gate = { lockMode: LockMode | null; fired: boolean; reached: Deferred; release: Deferred }

type CommandError = { status?: number; body?: { code?: string } }

type Outcome<T> = { ok: true; value: T } | { ok: false; error: CommandError }

type Handler = {
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
  undo?: (args: { logEntry: unknown; ctx: unknown }) => Promise<void>
}

type Seed = { tenantId: string; organizationId: string; userId: string; reportId: string; entryId: string }

function createDeferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((resolveDeferred) => {
    resolve = resolveDeferred
  })
  return { promise, resolve }
}

function createGate(lockMode: LockMode | null): Gate {
  return { lockMode, fired: false, reached: createDeferred(), release: createDeferred() }
}

function gateMatches(gate: Gate, args: unknown[]): boolean {
  if (gate.fired || args[0] !== StaffTimeReport) return false
  const options = args[2] as { lockMode?: LockMode } | undefined
  return (options?.lockMode ?? null) === gate.lockMode
}

function gatedFork(root: EntityManager, gate: Gate | null): EntityManager {
  const target = root.fork()
  return new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object)
      if (typeof value !== 'function') return value
      const bound = (value as (...args: unknown[]) => unknown).bind(object)
      if (!gate || property !== 'findOne') return bound
      return async (...args: unknown[]) => {
        const matched = gateMatches(gate, args)
        const result = await bound(...args)
        if (matched) {
          gate.fired = true
          gate.reached.resolve()
          await gate.release.promise
        }
        return result
      }
    },
  })
}

async function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, error: error as CommandError }
  }
}

function handler(id: string): Handler {
  const registered = commandRegistry.get(id) as unknown as Handler | undefined
  if (!registered) throw new Error(`[internal] command ${id} is not registered`)
  return registered
}

describeWithPostgres('staff report create undo racing a close on real PostgreSQL (#14975)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null
  const dataEngine = { markOrmEntityChange: () => undefined }

  function rootEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not started')
    return orm.em.fork()
  }

  function staffCtx(seed: Seed, gate: Gate | null = null) {
    const root = rootEm()
    return {
      auth: { sub: seed.userId, tenantId: seed.tenantId, orgId: seed.organizationId, roles: [], isSuperAdmin: false },
      selectedOrganizationId: seed.organizationId,
      organizationScope: null,
      organizationIds: [seed.organizationId],
      container: {
        resolve: (name: string) => {
          if (name === 'em') {
            return new Proxy(root, {
              get(object, property) {
                if (property === 'fork') return () => gatedFork(root, gate)
                const value = Reflect.get(object, property, object)
                return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value
              },
            })
          }
          if (name === 'dataEngine') return dataEngine
          throw new Error(`[internal] unexpected resolve ${name}`)
        },
      } as unknown as AwilixContainer,
    }
  }

  async function seedDraftReport(): Promise<Seed> {
    const seed: Seed = {
      tenantId: randomUUID(),
      organizationId: randomUUID(),
      userId: randomUUID(),
      reportId: randomUUID(),
      entryId: randomUUID(),
    }
    const scope = { tenantId: seed.tenantId, organizationId: seed.organizationId }
    const projectId = randomUUID()
    const customerId = randomUUID()
    const em = rootEm()
    em.create(StaffTimeProject, {
      ...scope,
      id: projectId,
      name: 'Nordvik migration',
      code: 'NRD',
      customerId,
      hourlyRate: '320.0000',
      currencyCode: 'PLN',
    })
    em.create(StaffTimeEntry, {
      ...scope,
      id: seed.entryId,
      staffMemberId: randomUUID(),
      date: new Date('2026-06-10T00:00:00.000Z'),
      durationMinutes: 90,
      timeProjectId: projectId,
    })
    em.create(StaffTimeReport, {
      ...scope,
      id: seed.reportId,
      customerId,
      reference: `RAP-2026-${seed.reportId.slice(0, 4)}`,
      title: 'Nordvik · June',
      periodFrom: new Date('2026-06-01T00:00:00.000Z'),
      periodTo: new Date('2026-06-30T00:00:00.000Z'),
      currencyCode: 'PLN',
      status: 'draft',
    })
    em.create(StaffTimeReportProject, { ...scope, reportId: seed.reportId, timeProjectId: projectId })
    await em.flush()
    return seed
  }

  function createUndoEntry(seed: Seed) {
    return {
      commandPayload: {
        undo: { after: { id: seed.reportId, tenantId: seed.tenantId, organizationId: seed.organizationId } },
      },
    }
  }

  async function readState(seed: Seed) {
    const em = rootEm()
    const [report] = await em.execute<Array<{ status: string; deleted_at: Date | null }>>(
      'select status, deleted_at from staff_time_reports where id = ?',
      [seed.reportId],
    )
    const [entry] = await em.execute<Array<{ locked_report_id: string | null }>>(
      'select locked_report_id from staff_time_entries where id = ?',
      [seed.entryId],
    )
    return {
      status: report.status,
      deleted: report.deleted_at !== null,
      entryLockedByReport: entry.locked_report_id === seed.reportId,
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [
        StaffTimeReport,
        StaffTimeReportProject,
        StaffTimeReportEntry,
        StaffTimeReportEvent,
        StaffTimeEntry,
        StaffTimeProject,
        StaffTimeTask,
        StaffTeamMember,
      ],
      debug: false,
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await Promise.allSettled([orm?.close(true)])
    await Promise.allSettled([postgres?.stop()])
  }, 30_000)

  it('an undo that read the draft before a close committed declines once it holds the row lock', async () => {
    const seed = await seedDraftReport()
    const gate = createGate(null)

    const undoing = settle(handler('staff.timesheets.reports.create').undo!({ logEntry: createUndoEntry(seed), ctx: staffCtx(seed, gate) }))
    await gate.reached.promise
    const closed = await settle(handler('staff.timesheets.reports.close').execute({ id: seed.reportId }, staffCtx(seed)))
    gate.release.resolve()
    const undone = await undoing

    expect(closed.ok).toBe(true)
    expect(undone.ok).toBe(true)
    expect(await readState(seed)).toEqual({ status: 'closed', deleted: false, entryLockedByReport: true })

    const unlocked = await settle(
      handler('staff.timesheets.reports.unlock').execute({ id: seed.reportId, reason: 'Correction' }, staffCtx(seed)),
    )
    expect(unlocked.ok).toBe(true)
    expect(await readState(seed)).toEqual({ status: 'draft', deleted: false, entryLockedByReport: false })
  }, CASE_TIMEOUT_MS)

  it('an undo holding the row lock deletes the draft and the waiting close finds no report', async () => {
    const seed = await seedDraftReport()
    const gate = createGate(LockMode.PESSIMISTIC_WRITE)

    const undoing = settle(handler('staff.timesheets.reports.create').undo!({ logEntry: createUndoEntry(seed), ctx: staffCtx(seed, gate) }))
    await gate.reached.promise
    const closing = settle(handler('staff.timesheets.reports.close').execute({ id: seed.reportId }, staffCtx(seed)))
    await new Promise((resolve) => setTimeout(resolve, 100))
    gate.release.resolve()
    const [undone, closed] = await Promise.all([undoing, closing])

    expect(undone.ok).toBe(true)
    expect(closed.ok).toBe(false)
    if (!closed.ok) expect(closed.error.status).toBe(404)
    expect(await readState(seed)).toEqual({ status: 'draft', deleted: true, entryLockedByReport: false })
  }, CASE_TIMEOUT_MS)

  it('never leaves a report closed and deleted when close and undo start together', async () => {
    for (let run = 0; run < 10; run += 1) {
      const seed = await seedDraftReport()
      await Promise.all([
        settle(handler('staff.timesheets.reports.close').execute({ id: seed.reportId }, staffCtx(seed))),
        settle(handler('staff.timesheets.reports.create').undo!({ logEntry: createUndoEntry(seed), ctx: staffCtx(seed) })),
      ])
      const state = await readState(seed)
      expect(state.status === 'closed' && state.deleted).toBe(false)
    }
  }, CASE_TIMEOUT_MS * 2)

  it('unlock frees entries a report left closed and deleted by older builds', async () => {
    const seed = await seedDraftReport()
    const closed = await settle(handler('staff.timesheets.reports.close').execute({ id: seed.reportId }, staffCtx(seed)))
    expect(closed.ok).toBe(true)
    await rootEm().execute('update staff_time_reports set deleted_at = now() where id = ?', [seed.reportId])
    expect(await readState(seed)).toEqual({ status: 'closed', deleted: true, entryLockedByReport: true })

    const unlocked = await settle(
      handler('staff.timesheets.reports.unlock').execute({ id: seed.reportId, reason: 'Stranded lock' }, staffCtx(seed)),
    )

    expect(unlocked.ok).toBe(true)
    expect(await readState(seed)).toEqual({ status: 'draft', deleted: true, entryLockedByReport: false })
  }, CASE_TIMEOUT_MS)
})
