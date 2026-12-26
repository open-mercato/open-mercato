import type { EntityManager } from '@mikro-orm/postgresql'
import { lockCustomerReferences as lockAttachmentReferences, collectAttachmentCustomerReferences } from '../customerReferenceGuard'
import { lockCustomerReferences as lockMessageReferences, collectMessageCustomerReferences } from '../../../messages/lib/customerReferenceGuard'
import { lockCustomerReferences as lockTaskReferences, collectTaskCustomerReferences } from '../../../workflows/lib/customerReferenceGuard'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const customerId = '33333333-3333-4333-8333-333333333333'
const profileId = '44444444-4444-4444-8444-444444444444'

describe.each([['attachments', lockAttachmentReferences], ['messages', lockMessageReferences], ['workflows', lockTaskReferences]] as const)('%s customer reference locking', (_module, lock) => {
  it('resolves scoped profiles and locks the canonical parent before checking liveness', async () => {
    const execute = jest.fn(async (sql: string) => sql.includes('select id, entity_id') ? [{ id: profileId, entity_id: customerId }] : sql.includes('select 1') ? [{ live: 1 }] : [])
    await lock({ execute } as unknown as EntityManager, [{ entityId: 'customers:customer_person_profile', recordId: profileId }], scope)
    expect(execute.mock.calls[0][0]).toContain('tenant_id = ? and organization_id = ?')
    const calls = execute.mock.calls as unknown as Array<[string, unknown[]]>
    expect(calls.filter(([sql]) => sql.includes('pg_advisory_xact_lock')).every(([, args]) => String(args[0]).endsWith(customerId))).toBe(true)
    expect(calls.filter(([sql]) => sql.includes('select id, entity_id'))).toHaveLength(2)
    expect(calls.at(-1)?.[0]).toContain('deleted_at is null')
  })

  it('rejects a stale profile mapping after waiting for the canonical lock', async () => {
    let profileReads = 0
    const execute = jest.fn(async (sql: string) => sql.includes('select id, entity_id') ? (++profileReads === 1 ? [{ id: profileId, entity_id: customerId }] : []) : [])
    await expect(lock({ execute } as unknown as EntityManager, [{ entityId: 'customers:customer_company_profile', recordId: profileId }], scope)).rejects.toMatchObject({ status: 404 })
    expect(profileReads).toBe(2)
  })

  it('rejects a source deleted by a concurrent merge before any reference write', async () => {
    const execute = jest.fn(async () => [])
    await expect(lock({ execute } as unknown as EntityManager, [{ entityId: 'customers:customer_entity', recordId: customerId }], scope)).rejects.toMatchObject({ status: 404 })
  })

  it('rejects customer references without organization scope', async () => {
    const execute = jest.fn()
    await expect(lock({ execute } as unknown as EntityManager, [{ entityId: 'customers:customer_entity', recordId: customerId }], { ...scope, organizationId: null })).rejects.toMatchObject({ status: 404 })
    expect(execute).not.toHaveBeenCalled()
  })
})

it('collects customer owners and metadata assignments without unrelated references', () => {
  expect(collectAttachmentCustomerReferences({ entityId: 'customers:customer_entity', recordId: customerId, assignments: [{ type: 'customers:customer_person_profile', id: profileId }, { type: 'sales:sales_order', id: profileId }] })).toEqual([{ entityId: 'customers:customer_entity', recordId: customerId }, { entityId: 'customers:customer_person_profile', recordId: profileId }])
  expect(collectMessageCustomerReferences([{ entityModule: 'customers', entityType: 'company', entityId: customerId }])).toEqual([{ entityId: 'customers:customer_entity', recordId: customerId }])
  expect(collectTaskCustomerReferences([{ entityType: 'customers:person', entityId: profileId }])).toEqual([{ entityId: 'customers:customer_person_profile', recordId: profileId }])
})
