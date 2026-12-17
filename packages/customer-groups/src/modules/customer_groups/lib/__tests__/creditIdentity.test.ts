import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CUSTOMER_TABLE,
  CUSTOMER_USERS_TABLE,
  isCustomerIdShape,
  resolveCompanyCustomerId,
  resolveCompanyFirstCustomerId,
  resolveCustomerUserCompanyId,
} from '../creditIdentity'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const COMPANY_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_PERSON_ID = '55555555-5555-4555-8555-555555555555'

type CustomerRow = { id: string; kind: string }

function emReturning(rows: CustomerRow[]) {
  const execute = jest.fn(async (_sql: string, _params: unknown[]) => rows)
  const getConnection = jest.fn(() => {
    throw new Error('[internal] getConnection must not be used')
  })
  return { em: { execute, getConnection } as unknown as EntityManager, execute, getConnection }
}

describe('resolveCompanyFirstCustomerId', () => {
  test('picks the company when the buyer is a person and a company', async () => {
    const { em, execute } = emReturning([
      { id: PERSON_ID, kind: 'person' },
      { id: COMPANY_ID, kind: 'company' },
    ])

    await expect(resolveCompanyFirstCustomerId(em, [PERSON_ID, COMPANY_ID], SCOPE)).resolves.toBe(COMPANY_ID)

    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain(`from ${CUSTOMER_TABLE}`)
    expect(sql).toContain('tenant_id = ?')
    expect(sql).toContain('organization_id = ?')
    expect(sql).toContain('deleted_at is null')
    expect(params).toEqual([TENANT_ID, ORG_ID, PERSON_ID, COMPANY_ID])
  })

  test('falls back to the first live id when no id is a company', async () => {
    const { em } = emReturning([
      { id: OTHER_PERSON_ID, kind: 'person' },
      { id: PERSON_ID, kind: 'person' },
    ])

    await expect(resolveCompanyFirstCustomerId(em, [PERSON_ID, OTHER_PERSON_ID], SCOPE)).resolves.toBe(PERSON_ID)
  })

  test('skips ids that are not live customers of the scope', async () => {
    const { em } = emReturning([{ id: OTHER_PERSON_ID, kind: 'person' }])

    await expect(resolveCompanyFirstCustomerId(em, [PERSON_ID, OTHER_PERSON_ID], SCOPE)).resolves.toBe(OTHER_PERSON_ID)
  })

  test('returns null when none of the ids is a live customer of the scope', async () => {
    const { em } = emReturning([])

    await expect(resolveCompanyFirstCustomerId(em, [PERSON_ID, COMPANY_ID], SCOPE)).resolves.toBeNull()
  })

  test('verifies a single id instead of trusting it', async () => {
    const { em, execute } = emReturning([])

    await expect(resolveCompanyFirstCustomerId(em, [PERSON_ID], SCOPE)).resolves.toBeNull()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test('returns null without a query for an empty list or ids that are not uuids', async () => {
    const { em, execute } = emReturning([])

    await expect(resolveCompanyFirstCustomerId(em, [], SCOPE)).resolves.toBeNull()
    await expect(resolveCompanyFirstCustomerId(em, ['', 'not-a-uuid'], SCOPE)).resolves.toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  test('deduplicates repeated ids in the query', async () => {
    const { em, execute } = emReturning([{ id: COMPANY_ID, kind: 'company' }])

    await expect(resolveCompanyFirstCustomerId(em, [COMPANY_ID, COMPANY_ID], SCOPE)).resolves.toBe(COMPANY_ID)
    expect(execute.mock.calls[0][1]).toEqual([TENANT_ID, ORG_ID, COMPANY_ID])
  })

  test('isCustomerIdShape accepts uuids only', () => {
    expect(isCustomerIdShape(COMPANY_ID)).toBe(true)
    expect(isCustomerIdShape(COMPANY_ID.toUpperCase())).toBe(true)
    expect(isCustomerIdShape('customer-1')).toBe(false)
    expect(isCustomerIdShape(42)).toBe(false)
  })
})

describe('resolveCompanyCustomerId', () => {
  test('picks the company and never falls back to a person', async () => {
    const { em } = emReturning([
      { id: PERSON_ID, kind: 'person' },
      { id: COMPANY_ID, kind: 'company' },
    ])
    await expect(resolveCompanyCustomerId(em, [PERSON_ID, COMPANY_ID], SCOPE)).resolves.toBe(COMPANY_ID)

    const { em: personOnly } = emReturning([{ id: PERSON_ID, kind: 'person' }])
    await expect(resolveCompanyCustomerId(personOnly, [PERSON_ID], SCOPE)).resolves.toBeNull()
  })

  test('scopes the lookup and returns null without a query for no valid ids', async () => {
    const { em, execute } = emReturning([])
    await expect(resolveCompanyCustomerId(em, ['not-a-uuid'], SCOPE)).resolves.toBeNull()
    expect(execute).not.toHaveBeenCalled()
    await expect(resolveCompanyCustomerId(em, [COMPANY_ID], SCOPE)).resolves.toBeNull()
    expect(execute.mock.calls[0][1]).toEqual([TENANT_ID, ORG_ID, COMPANY_ID])
  })
})

describe('resolveCustomerUserCompanyId', () => {
  function emWithUsers(rows: Array<{ customer_entity_id: string | null }>) {
    const execute = jest.fn(async (_sql: string, _params: unknown[]) => rows)
    return { em: { execute } as unknown as EntityManager, execute }
  }

  test('reads the company of a live customer user in the scope', async () => {
    const { em, execute } = emWithUsers([{ customer_entity_id: COMPANY_ID }])

    await expect(resolveCustomerUserCompanyId(em, OTHER_PERSON_ID, SCOPE)).resolves.toBe(COMPANY_ID)

    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain(`from ${CUSTOMER_USERS_TABLE}`)
    expect(sql).toContain('tenant_id = ?')
    expect(sql).toContain('organization_id = ?')
    expect(sql).toContain('deleted_at is null')
    expect(params).toEqual([OTHER_PERSON_ID, TENANT_ID, ORG_ID])
  })

  test('returns null for an unknown user, a user without a company, or a malformed id', async () => {
    await expect(resolveCustomerUserCompanyId(emWithUsers([]).em, OTHER_PERSON_ID, SCOPE)).resolves.toBeNull()
    await expect(resolveCustomerUserCompanyId(emWithUsers([{ customer_entity_id: null }]).em, OTHER_PERSON_ID, SCOPE)).resolves.toBeNull()
    const { em, execute } = emWithUsers([{ customer_entity_id: COMPANY_ID }])
    await expect(resolveCustomerUserCompanyId(em, 'not-a-uuid', SCOPE)).resolves.toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })
})
