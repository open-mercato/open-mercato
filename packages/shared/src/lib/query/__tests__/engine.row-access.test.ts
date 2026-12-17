import { BasicQueryEngine, clearColumnExistsCache } from '../engine'
import type { QueryOptions } from '../types'
import { createRecordAccessFixture, type RecordAccessFixture } from '../../access/__fixtures__/recordAccessFixture'
import { AccessSubjectRequiredError } from '../../access/errors'
import { systemAccessSubject } from '../../access/subject'
import type { AccessScopeQueryHook, PrincipalAccessSubject, RowAccessDecision } from '../../access/types'
import { AccessScopeOptOutError } from '../row-access'
import { createCaptureDb, type CaptureDb } from '../../testing/captureKysely'

const WIDGET = 'test:widget'
const GADGET = 'test:gadget'
const TENANT = '00000000-0000-4000-8000-000000000001'
const ORG = '00000000-0000-4000-8000-000000000002'

const COLUMNS: Record<string, string[]> = {
  widgets: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'name', 'owner_id', 'team_id'],
  gadgets: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'label', 'team_id'],
}

const subject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: TENANT,
  apiKeyId: null,
  requiredFeatures: ['test.widgets.view'],
  effectiveOrganizationId: ORG,
}

const ownerTerms: RowAccessDecision = {
  kind: 'terms',
  terms: [{ op: 'eq', column: 'owner_id', value: 'user-1' }],
  fingerprint: 'owner:user-1',
}

const teamTerms: RowAccessDecision = {
  kind: 'terms',
  terms: [{ op: 'in', column: 'team_id', values: ['team-a'] }],
  fingerprint: 'team:a',
}

const membershipTerms: RowAccessDecision = {
  kind: 'terms',
  terms: [{ op: 'exists', table: 'widget_members', joinColumn: 'widget_id', where: [{ op: 'eq', column: 'user_id', value: 'user-1' }] }],
  fingerprint: 'member:user-1',
}

function baseOptions(overrides: Partial<QueryOptions> = {}): QueryOptions {
  return {
    tenantId: TENANT,
    organizationId: ORG,
    fields: ['id', 'name'],
    ...overrides,
  }
}

function engineFor(capture: CaptureDb, hook?: AccessScopeQueryHook | null, withResolver = true): BasicQueryEngine {
  return new BasicQueryEngine(
    {} as never,
    () => capture.db as never,
    undefined,
    withResolver ? () => hook ?? null : undefined,
  )
}

async function runStatements(engine: BasicQueryEngine, capture: CaptureDb, opts: QueryOptions): Promise<string[]> {
  capture.reset()
  await engine.query(WIDGET, opts)
  return capture.statements()
}

const representativeQueries: Array<[string, QueryOptions]> = [
  ['base', baseOptions()],
  ['filtered', baseOptions({ filters: { name: { $eq: 'alpha' } } })],
  ['alias join', baseOptions({
    joins: [{ alias: 'gadget', entityId: GADGET, from: { field: 'id' }, to: { field: 'team_id' } }],
    filters: { 'gadget.label': { $eq: 'blue' } },
  })],
  ['custom-field filter', baseOptions({ filters: { 'cf:priority': { $eq: 'high' } } })],
  ['or group', baseOptions({ filters: { $or: [{ name: { $eq: 'alpha' } }, { name: { $eq: 'beta' } }] } })],
]

describe('BasicQueryEngine row access hook', () => {
  let capture: CaptureDb
  let fixture: RecordAccessFixture

  beforeEach(() => {
    clearColumnExistsCache()
    capture = createCaptureDb({ columns: COLUMNS })
    fixture = createRecordAccessFixture()
  })

  describe('inert path', () => {
    test.each(representativeQueries)('%s: SQL is identical with no resolver, a null hook and an ungoverning hook', async (_label, opts) => {
      const withoutResolver = await runStatements(engineFor(capture, null, false), capture, opts)
      const withNullHook = await runStatements(engineFor(capture, null), capture, opts)
      const withUngoverningHook = await runStatements(engineFor(capture, fixture.queryHook), capture, { ...opts, accessSubject: subject })
      expect(withNullHook).toEqual(withoutResolver)
      expect(withUngoverningHook).toEqual(withoutResolver)
      expect(withoutResolver.join('\n')).not.toContain('owner_id')
      expect(fixture.decideCalls).toHaveLength(0)
    })

    test('unrestricted decision leaves SQL unchanged', async () => {
      const opts = baseOptions()
      const plain = await runStatements(engineFor(capture, null), capture, opts)
      fixture.setDecision(WIDGET, { kind: 'unrestricted' })
      const unrestricted = await runStatements(engineFor(capture, fixture.queryHook), capture, { ...opts, accessSubject: subject })
      expect(unrestricted).toEqual(plain)
    })
  })

  describe('with the fixture provider', () => {
    test('applies the term to the data and count queries and decides once', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      const statements = await runStatements(engineFor(capture, fixture.queryHook), capture, baseOptions({ accessSubject: subject }))
      const widgetQueries = statements.filter((statement) => statement.includes('from "widgets"'))
      expect(widgetQueries.length).toBeGreaterThanOrEqual(2)
      for (const statement of widgetQueries) {
        expect(statement).toContain('"widgets"."owner_id" = $')
      }
      expect(widgetQueries.some((statement) => /count\(\*\)/.test(statement))).toBe(true)
      expect(fixture.decideCalls).toHaveLength(1)
      expect(fixture.decideCalls[0]).toEqual({ entityId: WIDGET, subject })
      const params = capture.queries.flatMap((query) => query.parameters)
      expect(params).toContain('user-1')
    })

    test('the term is AND-ed outside an $or group and an empty $or still fails closed', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      const engine = engineFor(capture, fixture.queryHook)
      const statements = await runStatements(engine, capture, baseOptions({
        accessSubject: subject,
        filters: { $or: [{ name: { $eq: 'alpha' } }, { name: { $eq: 'beta' } }] },
      }))
      const widgetQueries = statements.filter((statement) => statement.includes('from "widgets"'))
      expect(widgetQueries.length).toBeGreaterThan(0)
      widgetQueries.forEach((statement) => {
        expect(statement).toMatch(/"widgets"\."owner_id" = \$\d+ and \(/)
      })
      await expect(engine.query(WIDGET, baseOptions({ accessSubject: subject, filters: { $or: [] } }))).rejects.toThrow('$or requires')
    })

    test('scopes a governed joined alias with its own decision and alias', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      fixture.setDecision(GADGET, teamTerms)
      const statements = await runStatements(engineFor(capture, fixture.queryHook), capture, baseOptions({
        accessSubject: subject,
        joins: [{ alias: 'gadget', entityId: GADGET, from: { field: 'id' }, to: { field: 'team_id' } }],
        filters: { 'gadget.label': { $eq: 'blue' } },
      }))
      const dataQuery = statements.find((statement) => statement.includes('from "widgets"') && !/count\(\*\)/.test(statement))
      expect(dataQuery).toBeDefined()
      expect(dataQuery).toContain('"gadget"."team_id" in ($')
      expect(dataQuery).toContain('"widgets"."owner_id" = $')
      expect(fixture.decideCalls.map((call) => call.entityId).sort()).toEqual([GADGET, WIDGET])
    })

    test('custom-field EXISTS filters stay inside the scoped root query', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      const statements = await runStatements(
        engineFor(capture, fixture.queryHook),
        capture,
        baseOptions({ accessSubject: subject, filters: { 'cf:priority': { $eq: 'high' } } }),
      )
      const rootQueries = statements.filter((statement) => statement.includes('from "widgets"'))
      expect(rootQueries.length).toBeGreaterThan(0)
      rootQueries.forEach((statement) => expect(statement).toContain('"widgets"."owner_id" = $'))
    })

    test('compiles correlated exists terms against the base table', async () => {
      fixture.setDecision(WIDGET, membershipTerms)
      const statements = await runStatements(engineFor(capture, fixture.queryHook), capture, baseOptions({ accessSubject: subject }))
      const dataQuery = statements.find((statement) => statement.includes('from "widgets"'))
      expect(dataQuery).toContain('exists (select 1 from "widget_members" as "__ra_0" where "__ra_0"."widget_id" = "widgets"."id"')
    })

    test('a governed entity without a subject raises', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      await expect(engineFor(capture, fixture.queryHook).query(WIDGET, baseOptions())).rejects.toBeInstanceOf(AccessSubjectRequiredError)
    })

    test('a governed joined entity without a subject raises', async () => {
      fixture.setDecision(GADGET, teamTerms)
      await expect(engineFor(capture, fixture.queryHook).query(WIDGET, baseOptions({
        joins: [{ alias: 'gadget', entityId: GADGET, from: { field: 'id' }, to: { field: 'team_id' } }],
        filters: { 'gadget.label': { $eq: 'blue' } },
      }))).rejects.toBeInstanceOf(AccessSubjectRequiredError)
    })

    test('omitAutomaticTenantOrgScope with a principal subject raises; a system subject is allowed', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      const engine = engineFor(capture, fixture.queryHook)
      await expect(engine.query(WIDGET, baseOptions({ accessSubject: subject, omitAutomaticTenantOrgScope: true })))
        .rejects.toBeInstanceOf(AccessScopeOptOutError)
      await expect(engine.query(WIDGET, baseOptions({
        accessSubject: systemAccessSubject(TENANT, 'test'),
        omitAutomaticTenantOrgScope: true,
      }))).resolves.toEqual(expect.objectContaining({ total: 0 }))
    })

    test('deny returns an empty page without running the root query', async () => {
      fixture.setDecision(WIDGET, { kind: 'deny', reason: 'test' })
      capture.reset()
      const result = await engineFor(capture, fixture.queryHook).query(WIDGET, baseOptions({
        accessSubject: subject,
        page: { page: 2, pageSize: 10 },
      }))
      expect(result).toEqual({ items: [], total: 0, page: 2, pageSize: 10 })
      expect(capture.statements().filter((statement) => statement.includes('from "widgets"'))).toHaveLength(0)
    })

    test('an empty term list matches no row', async () => {
      fixture.setDecision(WIDGET, { kind: 'terms', terms: [], fingerprint: 'none' })
      const statements = await runStatements(engineFor(capture, fixture.queryHook), capture, baseOptions({ accessSubject: subject }))
      const dataQuery = statements.find((statement) => statement.includes('from "widgets"'))
      expect(dataQuery).toContain('and false')
    })
  })

  describe('contributed accessTerms', () => {
    const titleTerm = { op: 'eq' as const, column: 'name', value: 'alpha' }

    test('apply without a resolver or hook and without a subject', async () => {
      const statements = await runStatements(engineFor(capture, null, false), capture, baseOptions({ accessTerms: [titleTerm] }))
      const widgetQueries = statements.filter((statement) => statement.includes('from "widgets"'))
      expect(widgetQueries.length).toBeGreaterThanOrEqual(2)
      widgetQueries.forEach((statement) => expect(statement).toContain('"widgets"."name" = $'))
    })

    test('are ANDed with the hook decision', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      const statements = await runStatements(engineFor(capture, fixture.queryHook), capture, baseOptions({ accessSubject: subject, accessTerms: [titleTerm] }))
      const dataQuery = statements.find((statement) => statement.includes('from "widgets"'))
      expect(dataQuery).toContain('"widgets"."owner_id" = $')
      expect(dataQuery).toContain('"widgets"."name" = $')
    })

    test('never widen a deny decision', async () => {
      fixture.setDecision(WIDGET, { kind: 'deny', reason: 'test' })
      capture.reset()
      const result = await engineFor(capture, fixture.queryHook).query(WIDGET, baseOptions({ accessSubject: subject, accessTerms: [titleTerm] }))
      expect(result.total).toBe(0)
      expect(capture.statements().filter((statement) => statement.includes('from "widgets"'))).toHaveLength(0)
    })

    test('an empty array changes nothing', async () => {
      const plain = await runStatements(engineFor(capture, null), capture, baseOptions())
      const empty = await runStatements(engineFor(capture, null), capture, baseOptions({ accessTerms: [] }))
      expect(empty).toEqual(plain)
    })
  })

  test('inert path overhead stays small', async () => {
    const iterations = 2000
    const opts = baseOptions()
    const plain = engineFor(capture, null, false)
    const resolved = engineFor(capture, null)
    await plain.query(WIDGET, opts)
    await resolved.query(WIDGET, opts)
    const measure = async (engine: BasicQueryEngine) => {
      const started = process.hrtime.bigint()
      for (let index = 0; index < iterations; index += 1) {
        await engine.query(WIDGET, opts)
      }
      return Number(process.hrtime.bigint() - started) / 1e6
    }
    const plainMs = await measure(plain)
    const resolvedMs = await measure(resolved)
    expect(Number.isFinite(plainMs)).toBe(true)
    expect(resolvedMs).toBeLessThan(plainMs * 3 + 500)
  })
})
