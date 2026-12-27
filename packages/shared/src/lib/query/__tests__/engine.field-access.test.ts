import { BasicQueryEngine, clearColumnExistsCache } from '../engine'
import type { QueryOptions } from '../types'
import { collectQueryFieldUse } from '../field-access'
import { createRecordAccessFixture, type RecordAccessFixture } from '../../access/__fixtures__/recordAccessFixture'
import { ACCESS_FIELD_QUERY_DENIED_CODE, isAccessFieldQueryDeniedError, isAccessSubjectRequiredError } from '../../access/errors'
import type { AccessScopeFieldHook, PrincipalAccessSubject } from '../../access/types'
import { createCaptureDb, type CaptureDb } from '../../testing/captureKysely'

const WIDGET = 'test:widget'
const TENANT = '00000000-0000-4000-8000-000000000001'
const ORG = '00000000-0000-4000-8000-000000000002'

const COLUMNS: Record<string, string[]> = {
  widgets: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'name', 'salary', 'secret'],
  others: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'name', 'salary', 'secret'],
}

const subject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: TENANT,
  apiKeyId: null,
  requiredFeatures: [],
  effectiveOrganizationId: ORG,
}

function baseOptions(overrides: Partial<QueryOptions> = {}): QueryOptions {
  return { tenantId: TENANT, organizationId: ORG, fields: ['id', 'name'], ...overrides }
}

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  return null
}

describe('collectQueryFieldUse', () => {
  test('collects filter, search and sort fields including fallbacks', () => {
    const use = collectQueryFieldUse({
      filters: { $or: [{ name: { $ilike: '%a%' } }, { secret: { $eq: 'x' } }], salary: { $gt: 5 } },
      sort: [{ field: 'name', fallbackFields: ['salary'] }],
    })
    expect(use.filter.sort()).toEqual(['name', 'salary', 'secret'])
    expect(use.search).toEqual(['name'])
    expect(use.sort).toEqual(['name', 'salary'])
    expect(use.group).toEqual([])
    expect(use.aggregate).toEqual([])
  })

  test('collects $accentSearch columns in filter and search, and preferredSearchOrder columns in sort', () => {
    const use = collectQueryFieldUse({
      filters: { $accentSearch: { columns: ['name', 'secret'], term: 'x' } },
      preferredSearchOrder: { columns: ['name', 'salary'], term: 'x', tiebreakColumn: 'name' },
    })
    expect(use.filter.sort()).toEqual(['name', 'secret'])
    expect(use.search.sort()).toEqual(['name', 'secret'])
    expect(use.sort.sort()).toEqual(['name', 'salary'])
  })
})

describe('BasicQueryEngine field access hook', () => {
  let capture: CaptureDb
  let fixture: RecordAccessFixture

  const engineFor = (hook: AccessScopeFieldHook | null) => new BasicQueryEngine(
    {} as never,
    () => capture.db as never,
    undefined,
    undefined,
    () => hook,
  )

  beforeEach(() => {
    clearColumnExistsCache()
    capture = createCaptureDb({ columns: COLUMNS })
    fixture = createRecordAccessFixture({ fieldLevels: { [WIDGET]: { salary: 'masked', secret: 'hidden' } } })
  })

  test('rejects a filter on a hidden field before any SQL runs', async () => {
    const error = await captureError(() => engineFor(fixture.fieldHook).query(WIDGET, baseOptions({
      filters: { secret: { $eq: 'x' } },
      accessSubject: subject,
    })))
    expect(isAccessFieldQueryDeniedError(error)).toBe(true)
    expect((error as { code?: string }).code).toBe(ACCESS_FIELD_QUERY_DENIED_CODE)
    expect(capture.statements()).toHaveLength(0)
  })

  test('rejects an $ilike search on a hidden field instead of falling back to a column scan', async () => {
    const error = await captureError(() => engineFor(fixture.fieldHook).query(WIDGET, baseOptions({
      filters: { secret: { $ilike: '%x%' } },
      accessSubject: subject,
    })))
    expect(isAccessFieldQueryDeniedError(error)).toBe(true)
    expect(fixture.validateCalls[0]?.use.search).toEqual(['secret'])
    expect(capture.statements()).toHaveLength(0)
  })

  test('rejects an $accentSearch referencing a hidden field before any SQL runs', async () => {
    const error = await captureError(() => engineFor(fixture.fieldHook).query(WIDGET, baseOptions({
      filters: { $accentSearch: { columns: ['name', 'secret'], term: 'needle' } },
      accessSubject: subject,
    })))
    expect(isAccessFieldQueryDeniedError(error)).toBe(true)
    expect(fixture.validateCalls[0]?.use.search.sort()).toEqual(['name', 'secret'])
    expect(capture.statements()).toHaveLength(0)
  })

  test('rejects a sort on a masked field', async () => {
    const error = await captureError(() => engineFor(fixture.fieldHook).query(WIDGET, baseOptions({
      sort: [{ field: 'salary', dir: 'asc' as never }],
      accessSubject: subject,
    })))
    expect(isAccessFieldQueryDeniedError(error)).toBe(true)
  })

  test('allowed fields pass validation and run unchanged', async () => {
    const opts = baseOptions({ filters: { name: { $eq: 'a' } } })
    await engineFor(null).query(WIDGET, opts)
    const plain = capture.statements()
    capture.reset()
    await engineFor(fixture.fieldHook).query(WIDGET, { ...opts, accessSubject: subject })
    expect(capture.statements()).toEqual(plain)
    expect(fixture.validateCalls).toHaveLength(1)
    expect(fixture.validateCalls[0].use.filter).toEqual(['name'])
  })

  test('without an access subject a governed entity raises before any SQL runs', async () => {
    const error = await captureError(() => engineFor(fixture.fieldHook).query(WIDGET, baseOptions({ filters: { secret: { $eq: 'x' } } })))
    expect(isAccessSubjectRequiredError(error)).toBe(true)
    expect(fixture.validateCalls).toHaveLength(0)
    expect(capture.statements()).toHaveLength(0)
  })

  test('without an access subject an ungoverned entity runs unvalidated', async () => {
    await engineFor(fixture.fieldHook).query('test:other', baseOptions({ filters: { secret: { $eq: 'x' } } }))
    expect(fixture.validateCalls).toHaveLength(0)
  })

  test('with a subject an ungoverned entity is not validated', async () => {
    await engineFor(fixture.fieldHook).query('test:other', baseOptions({ filters: { secret: { $eq: 'x' } }, accessSubject: subject }))
    expect(fixture.validateCalls).toHaveLength(0)
  })

  test('a field hook without governs validates every entity that has a subject', async () => {
    const fieldHookWithoutGoverns: AccessScopeFieldHook = {
      validateQuery: fixture.fieldHook.validateQuery,
      projectRows: fixture.fieldHook.projectRows,
    }
    await engineFor(fieldHookWithoutGoverns).query('test:other', baseOptions({ filters: { secret: { $eq: 'x' } }, accessSubject: subject }))
    expect(fixture.validateCalls).toHaveLength(1)
    expect(fixture.validateCalls[0].entityId).toBe('test:other')
  })

  test('a field hook without governs defers to the query hook', async () => {
    const fieldHookWithoutGoverns: AccessScopeFieldHook = {
      validateQuery: fixture.fieldHook.validateQuery,
      projectRows: fixture.fieldHook.projectRows,
    }
    const governedByQueryHook = createRecordAccessFixture({ decisions: { [WIDGET]: { kind: 'unrestricted' } } })
    const engine = new BasicQueryEngine(
      {} as never,
      () => capture.db as never,
      undefined,
      () => governedByQueryHook.queryHook,
      () => fieldHookWithoutGoverns,
    )
    const error = await captureError(() => engine.query(WIDGET, baseOptions()))
    expect(isAccessSubjectRequiredError(error)).toBe(true)
    const ungoverned = await captureError(() => engineFor(fieldHookWithoutGoverns).query(WIDGET, baseOptions()))
    expect(ungoverned).toBeNull()
  })
})
