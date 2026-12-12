import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine, clearColumnExistsCache } from '@open-mercato/shared/lib/query/engine'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { isAccessFieldQueryDeniedError } from '@open-mercato/shared/lib/access/errors'
import type { AccessScopeFieldHook, PrincipalAccessSubject } from '@open-mercato/shared/lib/access/types'
import { createCaptureDb, type CaptureDb } from '@open-mercato/shared/lib/testing/captureKysely'
import { HybridQueryEngine } from '../lib/engine'

const WIDGET = 'test_field_access:widget'
const TENANT = '00000000-0000-4000-8000-000000000021'
const ORG = '00000000-0000-4000-8000-000000000022'

const COLUMNS: Record<string, string[]> = {
  widgets: ['id', 'tenant_id', 'organization_id', 'deleted_at', 'name', 'secret'],
}

const subject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: TENANT,
  apiKeyId: null,
  requiredFeatures: [],
  effectiveOrganizationId: ORG,
}

describe('HybridQueryEngine field access hook', () => {
  let capture: CaptureDb
  let fixture: RecordAccessFixture

  const buildEngine = (hook: AccessScopeFieldHook | null) => {
    const em = { getKysely: () => capture.db } as unknown as EntityManager
    const basic = new BasicQueryEngine(em, () => capture.db as never)
    return new HybridQueryEngine(em, basic, undefined, undefined, undefined, undefined, undefined, () => hook)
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
    fixture = createRecordAccessFixture({ fieldLevels: { [WIDGET]: { secret: 'hidden' } } })
  })

  test('rejects a filter on a hidden field before any SQL runs', async () => {
    let caught: unknown = null
    try {
      await buildEngine(fixture.fieldHook).query(WIDGET, baseOptions({ filters: { secret: { $eq: 'x' } }, accessSubject: subject }))
    } catch (error) {
      caught = error
    }
    expect(isAccessFieldQueryDeniedError(caught)).toBe(true)
    expect(capture.statements()).toHaveLength(0)
  })

  test('validates once when the query is delegated to the basic engine', async () => {
    await buildEngine(fixture.fieldHook).query(WIDGET, baseOptions({
      filters: { name: { $eq: 'a' } },
      omitAutomaticTenantOrgScope: true,
      accessSubject: { kind: 'system', tenantId: TENANT, reason: 'test' },
    }))
    expect(fixture.validateCalls).toHaveLength(1)
  })

  test('inert without a field hook', async () => {
    await buildEngine(null).query(WIDGET, baseOptions({ filters: { secret: { $eq: 'x' } }, accessSubject: subject }))
    expect(fixture.validateCalls).toHaveLength(0)
  })
})
