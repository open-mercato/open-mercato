/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  StaffTeamMember,
  StaffTimeEntry,
  StaffTimeEntrySegment,
  StaffTimeProject,
  StaffTimeProjectMember,
  StaffTimeReport,
  StaffTimeReportEntry,
  StaffTimeReportEvent,
  StaffTimeReportProject,
  StaffTimeTask,
  StaffTimeTaskStatus,
} from '../data/entities'
import '../commands/timesheets-entries'
import '../commands/timesheets-projects'
import '../commands/timesheets-reports'
import { POST as saveGrid } from '../api/timesheets/time-entries/bulk/route'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const database = 'staff_report_contention'
let mockContext: CommandRuntimeContext

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContext.container,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockContext.auth,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => mockContext.organizationScope,
}))
jest.mock('@open-mercato/shared/lib/currencyPrecision', () => ({
  resolveCurrencyDecimalPlaces: async (_container: unknown, { code }: { code: string }) => code === 'JPY' ? 0 : 2,
}))
jest.mock('../events', () => ({ emitStaffEvent: jest.fn().mockResolvedValue(undefined) }))

type Outcome = { status: number; body: unknown }
type Writer = () => Promise<unknown>

async function run(write: Writer): Promise<Outcome> {
  try {
    const value = await write()
    if (value instanceof Response) return { status: value.status, body: await value.json() }
    return { status: 200, body: value }
  } catch (error) {
    const failure = error as { status?: number; body?: unknown }
    return { status: failure.status ?? 500, body: failure.body ?? String(error) }
  }
}

async function execute(commandId: string, input: Record<string, unknown>) {
  const command = commandRegistry.get(commandId)
  if (!command) throw new Error('Unregistered command ' + commandId)
  return command.execute(input, mockContext)
}

describeWithPostgres('timesheet report close contention', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: database, POSTGRES_USER: database, POSTGRES_PASSWORD: database })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: database,
      user: database,
      password: database,
      entities: [
        StaffTeamMember, StaffTimeProject, StaffTimeProjectMember, StaffTimeTask, StaffTimeTaskStatus,
        StaffTimeEntry, StaffTimeEntrySegment, StaffTimeReport, StaffTimeReportProject,
        StaffTimeReportEntry, StaffTimeReportEvent,
      ],
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function seed() {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const customerId = randomUUID()
    const scope = { tenantId, organizationId }
    const em = orm.em.fork()
    const member = Object.assign(new StaffTeamMember(), { ...scope, id: randomUUID(), displayName: 'Ada', userId })
    const project = Object.assign(new StaffTimeProject(), {
      ...scope, id: randomUUID(), name: 'Time', code: 'TIME', customerId, currencyCode: 'USD', hourlyRate: '120',
    })
    const entry = Object.assign(new StaffTimeEntry(), {
      ...scope, id: randomUUID(), timeProjectId: project.id, staffMemberId: member.id,
      date: new Date('2026-05-04'), durationMinutes: 60, roundedMinutes: 60,
    })
    const report = Object.assign(new StaffTimeReport(), {
      ...scope, id: randomUUID(), customerId, reference: 'R-1', title: 'May',
      periodFrom: new Date('2026-05-01'), periodTo: new Date('2026-05-31'), currencyCode: 'USD',
    })
    const coverage = Object.assign(new StaffTimeReportProject(), {
      ...scope, id: randomUUID(), timeProjectId: project.id, reportId: report.id,
    })
    em.persist([member, project, entry, report, coverage])
    await em.flush()
    const dataEngine = { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn().mockResolvedValue(undefined) }
    const rbac = {
      userHasAllFeatures: async () => true,
      getGrantedFeatures: async () => ['staff.timesheets.*'],
    }
    mockContext = {
      auth: { sub: userId, tenantId, orgId: organizationId },
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
      organizationScope: { tenantId, selectedId: organizationId, allowedIds: [organizationId], filterIds: [organizationId] },
      container: {
        resolve(name: string) {
          if (name === 'em') return em
          if (name === 'rbacService') return rbac
          if (name === 'dataEngine') return dataEngine
          if (name === 'moduleConfigService') return { getRecords: async () => ({}), getRecord: async () => null }
          return undefined
        },
      } as unknown as CommandRuntimeContext['container'],
    }
    return {
      entry, project, report,
      close: () => execute('staff.timesheets.reports.close', { id: report.id }),
      edit: () => execute('staff.timesheets.time_entries.update', { id: entry.id, durationMinutes: 90 }),
      currency: () => execute('staff.timesheets.time_projects.change_currency', {
        id: project.id, currencyCode: 'EUR', acknowledged: true,
      }),
      bulk: () => saveGrid(new Request('http://localhost/api/staff/timesheets/time-entries/bulk', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entries: [{
          id: entry.id, timeProjectId: project.id, date: '2026-05-04', durationMinutes: 90,
        }] }),
      })),
    }
  }

  // Wait for PostgreSQL itself to confirm the second writer is queued behind
  // the first. A writer that missed its row lock cannot pass by lucky timing.
  async function waitForBlocker(blocker: number, writer: Promise<Outcome>) {
    const deadline = Date.now() + 10_000
    const em = orm.em.fork()
    while (Date.now() < deadline) {
      const [row] = await em.execute<Array<{ pid: number }>>(
        'select pid from pg_stat_activity where datname = current_database() and ? = any(pg_blocking_pids(pid))',
        [blocker],
      )
      if (row) return row.pid
      const early = await Promise.race([writer, new Promise<null>((resolve) => setTimeout(() => resolve(null), 25))])
      if (early) throw new Error('Writer finished without waiting on the expected lock ' + JSON.stringify(early))
    }
    throw new Error('Timed out waiting for a PostgreSQL lock behind connection ' + blocker)
  }

  async function contend(gate: 'close' | 'currency' | 'entry' | 'projectSelection', first: Writer, second: Writer) {
    const barrier = orm.em.fork()
    const writes: Promise<Outcome>[] = []
    let results: Outcome[]
    await barrier.begin()
    try {
      // SHARE permits SELECT FOR UPDATE but stalls flush. The currency
      // command takes its project lock, then probes the entries for locks.
      // Delay that probe until close has queued on the same project.
      if (gate === 'currency') await barrier.execute('lock table staff_time_entries in access exclusive mode')
      else if (gate === 'close') await barrier.execute('lock table staff_time_report_entries in share mode')
      else if (gate === 'projectSelection') await barrier.execute('lock table staff_time_report_projects in share mode')
      else await barrier.execute('lock table staff_time_entries in share mode')
      const [{ pid }] = await barrier.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      writes.push(run(first))
      const owner = await waitForBlocker(pid, writes[0])
      writes.push(run(second))
      await waitForBlocker(owner, writes[1])
    } finally {
      await barrier.rollback()
      results = await Promise.all(writes)
    }
    return results
  }

  it.each(['edit', 'bulk', 'currency'] as const)('freezes the original entry before a concurrent %s', async (operation) => {
    const scenario = await seed()
    const [closed, competing] = await contend('close', scenario.close, scenario[operation])
    expect(closed).toMatchObject({ status: 200, body: { lockedEntryCount: 1, totalBillableMinutes: 60, totalAmount: 120 } })
    expect(competing).toMatchObject({
      status: 409, body: { code: operation === 'currency' ? 'project_has_locked_entries' : 'time_entry_locked' },
    })
    const em = orm.em.fork()
    const { report, entry, project } = scenario
    expect(await em.findOneOrFail(StaffTimeReport, report.id)).toMatchObject({ status: 'closed', currencyCode: 'USD' })
    expect(await em.findOneOrFail(StaffTimeProject, project.id)).toMatchObject({ currencyCode: 'USD' })
    expect(await em.findOneOrFail(StaffTimeEntry, entry.id)).toMatchObject({ durationMinutes: 60, lockedReportId: report.id })
    expect(await em.find(StaffTimeReportEntry, { reportId: report.id })).toEqual([
      expect.objectContaining({ timeEntryId: entry.id, frozenRawMinutes: 60, frozenRoundedMinutes: 60, frozenCurrencyCode: 'USD' }),
    ])
  }, 30_000)

  it('uses the committed currency precision when a draft switches projects while close waits', async () => {
    const { entry, report, close } = await seed()
    const { tenantId, organizationId, customerId } = report
    const em = orm.em.fork()
    const replacement = Object.assign(new StaffTimeProject(), {
      tenantId, organizationId, customerId, id: randomUUID(), name: 'Yen', code: 'JPY', currencyCode: 'JPY', hourlyRate: '100',
    })
    const minute = Object.assign(new StaffTimeEntry(), {
      tenantId, organizationId, id: randomUUID(), timeProjectId: replacement.id, staffMemberId: entry.staffMemberId,
      date: entry.date, durationMinutes: 1, roundedMinutes: 1,
    })
    em.persist([replacement, minute])
    await em.flush()
    const edit = () => execute('staff.timesheets.reports.update', { id: report.id, timeProjectIds: [replacement.id] })
    const [updated, closed] = await contend('projectSelection', edit, close)
    expect(updated).toMatchObject({ status: 200 })
    expect(closed).toMatchObject({ status: 200, body: { lockedEntryCount: 1, totalAmount: 2 } })
    const frozen = await em.findOneOrFail(StaffTimeReportEntry, { reportId: report.id })
    expect(frozen).toMatchObject({ timeEntryId: minute.id, frozenCurrencyCode: 'JPY' })
    expect(Number(frozen.frozenAmount)).toBe(2)
    expect((await em.findOneOrFail(StaffTimeEntry, entry.id)).lockedReportId).toBeNull()
  }, 30_000)

  it('rejects a currency change that locks the project before close sees the draft', async () => {
    const scenario = await seed()
    const [changed, closed] = await contend('currency', scenario.currency, scenario.close)
    expect(changed).toMatchObject({ status: 409, body: { code: 'project_in_draft_report' } })
    expect(closed).toMatchObject({ status: 200, body: { lockedEntryCount: 1, totalAmount: 120 } })
    const em = orm.em.fork()
    const { report, entry, project } = scenario
    expect(await em.findOneOrFail(StaffTimeReport, report.id)).toMatchObject({ status: 'closed', currencyCode: 'USD' })
    expect(await em.findOneOrFail(StaffTimeProject, project.id)).toMatchObject({ currencyCode: 'USD' })
    expect(await em.findOneOrFail(StaffTimeEntry, entry.id)).toMatchObject({ lockedReportId: report.id })
    expect(await em.count(StaffTimeReportEntry, { reportId: report.id, frozenCurrencyCode: 'USD' })).toBe(1)
  }, 30_000)

  it.each(['edit', 'bulk'] as const)('freezes the committed minutes when %s wins the row lock', async (operation) => {
    const scenario = await seed()
    const [saved, closed] = await contend('entry', scenario[operation], scenario.close)
    expect(saved).toMatchObject({ status: 200 })
    expect(closed).toMatchObject({ status: 200, body: { lockedEntryCount: 1, totalBillableMinutes: 90, totalAmount: 180 } })
    const em = orm.em.fork()
    const { report, entry } = scenario
    expect(await em.findOneOrFail(StaffTimeEntry, entry.id)).toMatchObject({ durationMinutes: 90, lockedReportId: report.id })
    expect(await em.find(StaffTimeReportEntry, { reportId: report.id })).toEqual([
      expect.objectContaining({ timeEntryId: entry.id, frozenRawMinutes: 90, frozenRoundedMinutes: 90 }),
    ])
  }, 30_000)
})
