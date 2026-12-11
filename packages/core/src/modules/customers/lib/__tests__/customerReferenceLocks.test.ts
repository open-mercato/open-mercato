/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { customerReferenceIds, lockCustomerReferences, lockCustomerReferenceRecord, lockPersonCompanyReferences } from '../customerReferenceLocks'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const source = '33333333-3333-4333-8333-333333333333'
const target = '44444444-4444-4444-8444-444444444444'
const record = { id: source, entity: { id: source }, tenantId, organizationId, updatedAt: new Date('2026-12-01T10:00:00Z') }
function harness(options: { live?: boolean; currentEntity?: string; version?: string; transaction?: boolean } = {}) {
  const execute = jest.fn(async (sql: string) => {
    if (sql.includes('pg_advisory_xact_lock')) return []
    if (sql.includes('customer_entities')) return options.live === false ? [] : [{ exists: 1 }]
    return [{ entity_id: options.currentEntity ?? source, updated_at: options.version ?? record.updatedAt }]
  })
  const em = { execute, isInTransaction: () => options.transaction !== false } as unknown as EntityManager
  return { em, execute }
}
describe('customer writer reference locks', () => {
  it('holds sorted distinct old/new locks before scoped liveness and version reads', async () => {
    const { em, execute } = harness()
    await lockCustomerReferenceRecord(em, 'customer_comments', record, [target, source])
    const calls = execute.mock.calls as unknown as Array<[string, string[]]>
    expect(calls.slice(0, 2).every(([sql]) => sql.includes('pg_advisory_xact_lock'))).toBe(true)
    expect(calls.slice(0, 2).map(([, params]) => params[0])).toEqual([
      `entity-reference:customers:customer_entity:${tenantId}:${organizationId}:${source}`,
      `entity-reference:customers:customer_entity:${tenantId}:${organizationId}:${target}`,
    ])
    expect(calls.at(-1)?.[0]).toContain('tenant_id = ? and organization_id = ?')
  })
  it('rejects a merged/deleted parent before any child mutation', async () => {
    const { em, execute } = harness({ live: false })
    await expect(lockCustomerReferenceRecord(em, 'customer_comments', record)).rejects.toMatchObject({ status: 404 })
    expect(execute.mock.calls.some(([sql]) => sql.includes('customer_comments'))).toBe(false)
  })
  it.each([{ currentEntity: target }, { version: '2026-12-01T10:00:01Z' }])('rejects stale pre-lock state %j', async (options) => {
    const { em } = harness(options)
    await expect(lockCustomerReferenceRecord(em, 'customer_addresses', record)).rejects.toMatchObject({ status: 409 })
  })
  it('rejects a row whose stored entity_id is NULL', async () => {
    const { em, execute } = harness()
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_advisory_xact_lock')) return []
      if (sql.includes('customer_entities')) return [{ exists: 1 }]
      return [{ entity_id: null, updated_at: record.updatedAt }]
    })
    await expect(lockCustomerReferenceRecord(em, 'customer_interactions', record)).rejects.toMatchObject({ status: 409 })
  })
  it('refuses autocommit advisory locks', async () => {
    const { em, execute } = harness({ transaction: false })
    await expect(lockCustomerReferences(em, record, [source])).rejects.toThrow('active transaction')
    expect(execute).not.toHaveBeenCalled()
  })
  it('extracts only customer chips, tolerating malformed optional values', () => {
    expect(customerReferenceIds([null, {}, { type: 'person', id: source }, { type: 'company', id: target }, { type: 'deal', id: source }])).toEqual([source, target])
  })
})


describe('person company graph locks', () => {
  it('locks primary and secondary companies with the person before rechecking the graph', async () => {
    const graph = [{ id: source, company_entity_id: target, updated_at: record.updatedAt }]
    const { em, execute } = harness()
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('union all')) return graph as never
      if (sql.includes('customer_entities')) return [{ exists: 1 }] as never
      return []
    })
    await lockPersonCompanyReferences(em, record, source)
    const calls = execute.mock.calls as unknown as Array<[string, string[]]>
    expect(calls[0][0]).toContain('union all')
    expect(calls.filter(([sql]) => sql.includes('pg_advisory_xact_lock')).map(([, args]) => args[0].split(':').at(-1))).toEqual([source, target])
    expect(calls.at(-1)?.[0]).toContain('union all')
  })
  it('rejects graph additions while waiting rather than acquiring out-of-order locks', async () => {
    let graphReads = 0
    const { em, execute } = harness()
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('union all')) return (++graphReads === 1 ? [] : [{ id: source, company_entity_id: target, updated_at: record.updatedAt }]) as never
      if (sql.includes('customer_entities')) return [{ exists: 1 }] as never
      return []
    })
    await expect(lockPersonCompanyReferences(em, record, source)).rejects.toMatchObject({ status: 409 })
  })
  it('accepts a concurrent version bump on the same companies, since the lock set still covers every reference', async () => {
    let graphReads = 0
    const { em, execute } = harness()
    execute.mockImplementation(async (sql: string) => {
      if (sql.includes('union all')) return [{ id: source, company_entity_id: target, updated_at: new Date(++graphReads * 1000) }] as never
      if (sql.includes('customer_entities')) return [{ exists: 1 }] as never
      return []
    })
    await expect(lockPersonCompanyReferences(em, record, source)).resolves.toBeUndefined()
  })
})
