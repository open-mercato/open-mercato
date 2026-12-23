import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine, clearColumnExistsCache } from '@open-mercato/shared/lib/query/engine'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { AccessSubjectRequiredError } from '@open-mercato/shared/lib/access/errors'
import { systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import type { AccessScopeQueryHook, PrincipalAccessSubject, RowAccessDecision } from '@open-mercato/shared/lib/access/types'
import { createCaptureDb, type CaptureDb } from '@open-mercato/shared/lib/testing/captureKysely'
import { HybridQueryEngine } from '../lib/engine'

const WIDGET = 'test_row_access:widget'
const TENANT = '00000000-0000-4000-8000-000000000011'
const ORG = '00000000-0000-4000-8000-000000000012'

const COLUMNS: Record<string, string[]> = {
  widgets: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'name', 'owner_id'],
}

const subject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: TENANT,
  apiKeyId: null,
  requiredFeatures: [],
  effectiveOrganizationId: ORG,
}

const ownerTerms: RowAccessDecision = {
  kind: 'terms',
  terms: [{ op: 'eq', column: 'owner_id', value: 'user-1' }],
  fingerprint: 'owner:user-1',
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

describe('HybridQueryEngine row access hook', () => {
  let capture: CaptureDb
  let fixture: RecordAccessFixture

  const buildEngine = (hook: AccessScopeQueryHook | null) => {
    const em = { getKysely: () => capture.db } as unknown as EntityManager
    const resolver = () => hook
    const basic = new BasicQueryEngine(em, () => capture.db as never, undefined, resolver)
    return new HybridQueryEngine(em, basic, undefined, undefined, undefined, undefined, resolver)
  }

  const run = async (hook: AccessScopeQueryHook | null, opts: QueryOptions): Promise<string[]> => {
    capture.reset()
    await buildEngine(hook).query(WIDGET, opts)
    return capture.statements()
  }

  const baseOptions = (overrides: Partial<QueryOptions> = {}): QueryOptions => ({
    tenantId: TENANT,
    organizationId: ORG,
    fields: ['id', 'name'],
    ...overrides,
  })

  beforeEach(() => {
    clearColumnExistsCache()
    capture = createCaptureDb({ columns: COLUMNS })
    fixture = createRecordAccessFixture()
  })

  test('inert: no hook and an ungoverning hook produce the same SQL', async () => {
    const plain = await run(null, baseOptions())
    const ungoverned = await run(fixture.queryHook, baseOptions({ accessSubject: subject }))
    expect(ungoverned).toEqual(plain)
    expect(plain.join('\n')).not.toContain('owner_id')
  })

  test('applies the term in the base scope of the data and count queries', async () => {
    fixture.setDecision(WIDGET, ownerTerms)
    const statements = await run(fixture.queryHook, baseOptions({ accessSubject: subject }))
    const widgetQueries = statements.filter((statement) => statement.includes('"widgets" as "b"'))
    expect(widgetQueries.length).toBeGreaterThanOrEqual(2)
    widgetQueries.forEach((statement) => expect(countOccurrences(statement, '"b"."owner_id" = $')).toBe(1))
    expect(widgetQueries.some((statement) => /count\(\*\)/.test(statement))).toBe(true)
    expect(fixture.decideCalls).toHaveLength(1)
  })

  describe.each(['hybrid', 'basic'])('%s inline list totals', (mode) => {
    const engine = () => mode === 'hybrid'
      ? buildEngine(fixture.queryHook)
      : new BasicQueryEngine({} as never, () => capture.db as never, undefined, () => fixture.queryHook)
    const options = () => baseOptions({
      inlineListCount: true, accessSubject: subject, filters: { name: 'visible' },
      page: { page: 2, pageSize: 10 },
    })

    test.each([['2', 2, 1], ['0', 3, 0]] as const)('returns a scoped total with cap %s in one statement', async (cap, total, warnings) => {
      const environment = jest.replaceProperty(process, 'env', { ...process.env, OM_LIST_COUNT_CAP: cap })
      try {
        fixture.setDecision(WIDGET, ownerTerms)
        capture = createCaptureDb({
          columns: COLUMNS,
          rows: ({ sql }) => sql.includes('__om_list_count')
            ? [{ id: 'one', __om_list_count: '3' }, { id: 'two', __om_list_count: '3' }]
            : undefined,
        })
        const result = await engine().query(WIDGET, options())
        expect(result.items).toEqual([{ id: 'one' }, { id: 'two' }])
        expect(result.total).toBe(total)
        expect(result.meta?.listCountCapWarning).toEqual(warnings ? { entity: WIDGET, cap: 2 } : undefined)
        const statements = capture.statements().filter((sql) => sql.includes('from "widgets"'))
        expect(statements).toHaveLength(1)
        expect(statements[0]).toContain('count(*)')
        expect(statements[0].includes('om_count_probe')).toBe(Boolean(warnings))
        expect(countOccurrences(statements[0], '"organization_id" in ($')).toBe(2)
        for (const column of ['owner_id', 'tenant_id', 'name']) {
          expect(countOccurrences(statements[0], `"${column}" = $`)).toBe(2)
        }
      } finally {
        environment.restore()
      }
    })

    test('executes the original scoped count when the requested page is empty', async () => {
      fixture.setDecision(WIDGET, ownerTerms)
      capture = createCaptureDb({
        columns: COLUMNS,
        rows: ({ sql }) => sql.includes('__om_list_count') ? [] : sql.includes('count(*)') ? [{ count: '9' }] : undefined,
      })
      const result = await engine().query(WIDGET, options())
      expect(result.items).toEqual([])
      expect(result.total).toBe(9)
      const statements = capture.statements().filter((sql) => sql.includes('from "widgets"'))
      expect(statements).toHaveLength(2)
      expect(statements[1]).toContain('"owner_id" = $')
    })
  })

  test('deny returns an empty page without touching the base table', async () => {
    fixture.setDecision(WIDGET, { kind: 'deny', reason: 'test' })
    const statements = await run(fixture.queryHook, baseOptions({ accessSubject: subject }))
    expect(statements.filter((statement) => statement.includes('"widgets"'))).toHaveLength(0)
  })

  test('a governed entity without a subject raises', async () => {
    fixture.setDecision(WIDGET, ownerTerms)
    await expect(buildEngine(fixture.queryHook).query(WIDGET, baseOptions())).rejects.toBeInstanceOf(AccessSubjectRequiredError)
  })

  test('delegation to the basic engine applies the term exactly once', async () => {
    fixture.setDecision(WIDGET, ownerTerms)
    const statements = await run(fixture.queryHook, baseOptions({
      accessSubject: subject,
      fields: ['id', 'name', 'cf:priority'],
    }))
    const widgetQueries = statements.filter((statement) => statement.includes('from "widgets"'))
    expect(widgetQueries.length).toBeGreaterThan(0)
    expect(statements.some((statement) => statement.includes('"widgets" as "b"'))).toBe(false)
    widgetQueries.forEach((statement) => expect(countOccurrences(statement, '"owner_id" = $')).toBe(1))
    expect(fixture.decideCalls).toHaveLength(1)
  })

  test('omitAutomaticTenantOrgScope delegation passes the subject through unchanged', async () => {
    fixture.setDecision(WIDGET, ownerTerms)
    const system = systemAccessSubject(TENANT, 'test')
    const statements = await run(fixture.queryHook, baseOptions({ accessSubject: system, omitAutomaticTenantOrgScope: true }))
    const widgetQueries = statements.filter((statement) => statement.includes('from "widgets"'))
    expect(widgetQueries.length).toBeGreaterThan(0)
    widgetQueries.forEach((statement) => expect(countOccurrences(statement, '"owner_id" = $')).toBe(1))
    expect(fixture.decideCalls).toEqual([{ entityId: WIDGET, subject: system }])
  })

  test('custom-entity storage applies the term on the storage alias', async () => {
    fixture.setDecision(WIDGET, { kind: 'terms', terms: [{ op: 'eq', column: 'organization_id', value: ORG }], fingerprint: 'org' })
    const statements = await run(fixture.queryHook, baseOptions({
      accessSubject: subject,
      fields: undefined,
      forceCustomEntityStorage: true,
    }))
    const storageQueries = statements.filter((statement) => statement.includes('"custom_entities_storage" as "ce"'))
    expect(storageQueries.length).toBeGreaterThanOrEqual(2)
    storageQueries.forEach((statement) => expect(statement).toContain('"ce"."organization_id" = $'))
  })

  test('contributed accessTerms apply without a hook, AND with the decision, and once on delegation', async () => {
    const nameTerm = { op: 'eq' as const, column: 'name', value: 'alpha' }
    const alone = (await run(null, baseOptions({ accessTerms: [nameTerm] })))
      .filter((statement) => statement.includes('"widgets" as "b"'))
    expect(alone.length).toBeGreaterThanOrEqual(2)
    alone.forEach((statement) => expect(countOccurrences(statement, '"b"."name" = $')).toBe(1))

    fixture.setDecision(WIDGET, ownerTerms)
    const combined = (await run(fixture.queryHook, baseOptions({ accessSubject: subject, accessTerms: [nameTerm] })))
      .filter((statement) => statement.includes('"widgets" as "b"'))
    combined.forEach((statement) => {
      expect(countOccurrences(statement, '"b"."owner_id" = $')).toBe(1)
      expect(countOccurrences(statement, '"b"."name" = $')).toBe(1)
    })

    const delegated = (await run(fixture.queryHook, baseOptions({
      accessSubject: subject,
      accessTerms: [nameTerm],
      fields: ['id', 'name', 'cf:priority'],
    }))).filter((statement) => statement.includes('from "widgets"'))
    expect(delegated.length).toBeGreaterThan(0)
    delegated.forEach((statement) => expect(countOccurrences(statement, '"name" = $')).toBe(1))
  })

  test('an empty accessTerms array changes nothing', async () => {
    expect(await run(null, baseOptions({ accessTerms: [] }))).toEqual(await run(null, baseOptions()))
  })
})
