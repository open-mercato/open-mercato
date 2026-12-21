import type { AccessSubject, FieldUse } from '@open-mercato/shared/lib/access/types'
import {
  RECORD_ACCESS_FIXTURE_ENTITY_ID,
  RECORD_ACCESS_FIXTURE_ENV,
  RECORD_ACCESS_FIXTURE_MASK,
  createRecordAccessFixtureEnrichers,
  createRecordAccessFixtureHooks,
  isRecordAccessFixturePrincipal,
} from '../recordAccessFixture'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'

const mockExecute = jest.fn()

jest.mock('kysely', () => {
  const actual = jest.requireActual('kysely')
  return {
    ...actual,
    sql: Object.assign((_strings: TemplateStringsArray, ...bindings: unknown[]) => ({
      execute: () => mockExecute(...bindings),
    }), actual.sql),
  }
})

const fakeEm = { getKysely: () => ({}) }

function principal(): AccessSubject {
  return { kind: 'principal', userId: USER_ID, tenantId: TENANT_ID, requiredFeatures: [], effectiveOrganizationId: null }
}

function emptyUse(overrides: Partial<FieldUse> = {}): FieldUse {
  return { filter: [], sort: [], group: [], aggregate: [], search: [], ...overrides }
}

describe('customers record access fixture provider', () => {
  const originalEnv = process.env[RECORD_ACCESS_FIXTURE_ENV]

  beforeEach(() => {
    mockExecute.mockReset()
  })

  afterAll(() => {
    if (originalEnv === undefined) delete process.env[RECORD_ACCESS_FIXTURE_ENV]
    else process.env[RECORD_ACCESS_FIXTURE_ENV] = originalEnv
  })

  it('registers no enricher unless the env flag is on', () => {
    delete process.env[RECORD_ACCESS_FIXTURE_ENV]
    expect(createRecordAccessFixtureEnrichers()).toEqual([])
    process.env[RECORD_ACCESS_FIXTURE_ENV] = '1'
    expect(createRecordAccessFixtureEnrichers()).toHaveLength(1)
  })

  it('treats non-uuid users and missing kysely as ungoverned without querying', async () => {
    expect(await isRecordAccessFixturePrincipal(fakeEm, 'api-key', TENANT_ID)).toBe(false)
    expect(await isRecordAccessFixturePrincipal({}, USER_ID, TENANT_ID)).toBe(false)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('leaves ungoverned principals and system subjects unrestricted', async () => {
    mockExecute.mockResolvedValue({ rows: [] })
    const { queryHook, fieldHook } = createRecordAccessFixtureHooks(() => fakeEm)
    expect(queryHook.governs(RECORD_ACCESS_FIXTURE_ENTITY_ID)).toBe(true)
    expect(queryHook.governs('customers:customer_entity')).toBe(false)
    expect(await queryHook.decide(RECORD_ACCESS_FIXTURE_ENTITY_ID, principal())).toEqual({ kind: 'unrestricted' })
    expect(await queryHook.decide(RECORD_ACCESS_FIXTURE_ENTITY_ID, { kind: 'system', tenantId: TENANT_ID, reason: 'test' }))
      .toEqual({ kind: 'unrestricted' })
    const rows = [{ id: 'deal', value_amount: '10.00' }]
    expect(await fieldHook.projectRows(RECORD_ACCESS_FIXTURE_ENTITY_ID, principal(), rows)).toBe(rows)
    await expect(fieldHook.validateQuery(RECORD_ACCESS_FIXTURE_ENTITY_ID, principal(), emptyUse({ sort: ['value_amount'] })))
      .resolves.toBeUndefined()
  })

  it.each([
    ['RAF-INTERACTIONS-viewer', 'RAF-INTERACTIONS-%', 'customers:customer_interaction', RECORD_ACCESS_FIXTURE_ENTITY_ID, 'author_user_id'],
    ['RAF-GOVERNED-viewer', 'RAF-GOVERNED-%', RECORD_ACCESS_FIXTURE_ENTITY_ID, 'customers:customer_interaction', 'owner_user_id'],
  ])('applies only the matching policy to %s', async (role, pattern, governed, other, column) => {
    mockExecute.mockImplementation(async (_userId: string, _tenantId: string, like: string) => ({
      rows: role.startsWith(like.slice(0, -1)) ? [{ found: 1 }] : [],
    }))
    const { queryHook, fieldHook } = createRecordAccessFixtureHooks(() => fakeEm)
    expect(queryHook.governs(governed)).toBe(true)
    expect(await queryHook.decide(governed, principal())).toMatchObject({
      kind: 'terms',
      terms: [{
        op: 'or',
        terms: [{ op: 'isNull', column }, { op: 'eq', column, value: USER_ID }],
      }],
    })
    expect(mockExecute).toHaveBeenCalledWith(USER_ID, TENANT_ID, pattern)
    expect(await queryHook.decide(other, principal())).toEqual({ kind: 'unrestricted' })
    const rows = [{ value_amount: '10.00' }]
    expect(await fieldHook.projectRows(other, principal(), rows)).toBe(rows)
    await expect(fieldHook.validateQuery(other, principal(), emptyUse({ filter: ['value_amount'] }))).resolves.toBeUndefined()
  })

  it('scopes rows, masks and rejects the value field for governed principals', async () => {
    mockExecute.mockResolvedValue({ rows: [{ found: 1 }] })
    const { queryHook, fieldHook } = createRecordAccessFixtureHooks(() => fakeEm)
    const decision = await queryHook.decide(RECORD_ACCESS_FIXTURE_ENTITY_ID, principal())
    expect(decision).toEqual({
      kind: 'terms',
      terms: [{
        op: 'or',
        terms: [
          { op: 'isNull', column: 'owner_user_id' },
          { op: 'eq', column: 'owner_user_id', value: USER_ID },
        ],
      }],
      fingerprint: `customers-record-access-fixture:${USER_ID}`,
    })
    const projected = await fieldHook.projectRows(RECORD_ACCESS_FIXTURE_ENTITY_ID, principal(), [
      { id: 'deal', value_amount: '10.00', title: 'Deal' },
    ])
    expect(projected).toEqual([{ id: 'deal', value_amount: RECORD_ACCESS_FIXTURE_MASK, title: 'Deal' }])
    await expect(fieldHook.validateQuery(RECORD_ACCESS_FIXTURE_ENTITY_ID, principal(), emptyUse({ filter: ['value_amount'] })))
      .rejects.toMatchObject({ code: 'ACCESS_FIELD_QUERY_DENIED', fields: ['value_amount'] })
    expect(fieldHook.maskValue?.(RECORD_ACCESS_FIXTURE_ENTITY_ID, 'valueAmount')).toBe(RECORD_ACCESS_FIXTURE_MASK)
    expect(fieldHook.maskValue?.(RECORD_ACCESS_FIXTURE_ENTITY_ID, 'title')).toBeUndefined()
  })
})
