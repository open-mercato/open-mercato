import type { EntityManager } from '@mikro-orm/postgresql'
import { countPersonMembersWithoutCompany } from '../personBuyerApprovalWarning'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const GROUP_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'

describe('countPersonMembersWithoutCompany', () => {
  it('counts current person memberships without a live primary company inside visible organizations', async () => {
    const execute = jest.fn()
      .mockResolvedValueOnce([{
        customer_entities_present: true,
        customer_people_present: true,
      }])
      .mockResolvedValueOnce([{ total: '3' }])

    const em = { execute } as unknown as EntityManager

    await expect(countPersonMembersWithoutCompany({
      em,
      tenantId: TENANT_ID,
      groupId: GROUP_ID,
      organizationIds: [ORG_ID],
    })).resolves.toBe(3)

    expect(execute).toHaveBeenCalledTimes(2)

    const [tableCheck, tableParams] = execute.mock.calls[0]
    expect(tableCheck).toContain("to_regclass('customer_entities')")
    expect(tableCheck).toContain("to_regclass('customer_people')")
    expect(tableParams).toEqual([])

    const [sql, params] = execute.mock.calls[1]
    const normalizedSql = String(sql).toLowerCase()

    expect(normalizedSql).toContain('from customer_group_memberships membership')
    expect(normalizedSql).toContain("person.kind = 'person'")
    expect(normalizedSql).toContain('person.deleted_at is null')
    expect(normalizedSql).toContain('membership.deleted_at is null')
    expect(normalizedSql).toContain('membership.valid_from <= current_timestamp')
    expect(normalizedSql).toContain('membership.valid_until >= current_timestamp')
    expect(normalizedSql).toContain('profile.company_entity_id')
    expect(normalizedSql).toContain("company.kind = 'company'")
    expect(normalizedSql).toContain('company.deleted_at is null')
    expect(normalizedSql).toContain('company.id is null')
    expect(normalizedSql).toContain('person.organization_id in (?)')
    expect(params).toEqual([TENANT_ID, GROUP_ID, ORG_ID])
  })

  it('does not query when the caller has no visible organizations', async () => {
    const execute = jest.fn()
    const em = { execute } as unknown as EntityManager

    await expect(countPersonMembersWithoutCompany({
      em,
      tenantId: TENANT_ID,
      groupId: GROUP_ID,
      organizationIds: [],
    })).resolves.toBe(0)

    expect(execute).not.toHaveBeenCalled()
  })

  it('returns zero when the optional customers tables are not installed', async () => {
    const execute = jest.fn().mockResolvedValueOnce([{
      customer_entities_present: false,
      customer_people_present: false,
    }])

    const em = { execute } as unknown as EntityManager

    await expect(countPersonMembersWithoutCompany({
      em,
      tenantId: TENANT_ID,
      groupId: GROUP_ID,
      organizationIds: null,
    })).resolves.toBe(0)

    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('does not narrow an unrestricted caller to one organization', async () => {
    const execute = jest.fn()
      .mockResolvedValueOnce([{
        customer_entities_present: true,
        customer_people_present: true,
      }])
      .mockResolvedValueOnce([{ total: 2 }])

    const em = { execute } as unknown as EntityManager

    await expect(countPersonMembersWithoutCompany({
      em,
      tenantId: TENANT_ID,
      groupId: GROUP_ID,
      organizationIds: null,
    })).resolves.toBe(2)

    const [sql, params] = execute.mock.calls[1]

    expect(String(sql).toLowerCase()).not.toContain('person.organization_id in')
    expect(params).toEqual([TENANT_ID, GROUP_ID])
  })
})
