/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { fetchLocatedContactIds, fetchLocatedDealIds } from '../dealsMapLocatedDeals'

const tenantId = '11111111-1111-4111-8111-111111111111'
const firstOrgId = '22222222-2222-4222-8222-222222222222'
const secondOrgId = '33333333-3333-4333-8333-333333333333'
const companyId = '44444444-4444-4444-8444-444444444444'
const personId = '55555555-5555-4555-8555-555555555555'
const dealId = '66666666-6666-4666-8666-666666666666'

const executeMock = jest.fn()
const em = { getConnection: () => ({ execute: executeMock }) } as unknown as EntityManager
const scope = { tenantId, organizationIds: [firstOrgId, secondOrgId] }

describe('deals map located-record queries', () => {
  beforeEach(() => {
    executeMock.mockReset()
    executeMock.mockResolvedValue([])
  })

  it('scopes both link branches by tenant, organizations and coordinates', async () => {
    await fetchLocatedDealIds(em, scope)

    const [sql, values] = executeMock.mock.calls[0] as [string, string[]]
    expect(sql.match(/address\.latitude IS NOT NULL AND address\.longitude IS NOT NULL/g)).toHaveLength(2)
    expect(sql.match(/address\.tenant_id = \?/g)).toHaveLength(2)
    expect(sql.match(/address\.organization_id IN \(\?, \?\)/g)).toHaveLength(2)
    expect(values).toEqual([tenantId, firstOrgId, secondOrgId, tenantId, firstOrgId, secondOrgId])
  })

  it.each([
    { contactIds: { company: [companyId], person: [] }, table: 'customer_deal_companies', id: companyId },
    { contactIds: { company: [], person: [personId] }, table: 'customer_deal_people', id: personId },
  ])('queries only $table for its contacts and returns each deal once', async ({ contactIds, table, id }) => {
    executeMock.mockResolvedValue([{ deal_id: dealId }, { deal_id: dealId }])

    await expect(fetchLocatedDealIds(em, scope, contactIds)).resolves.toEqual([dealId])

    const [sql, values] = executeMock.mock.calls[0] as [string, string[]]
    expect(sql).toContain(`FROM ${table} AS link`)
    expect(sql).not.toContain(' UNION ')
    expect(values).toEqual([tenantId, firstOrgId, secondOrgId, id])
  })

  it('scopes the located-contact lookup', async () => {
    executeMock.mockResolvedValue([{ entity_id: companyId }])

    await expect(fetchLocatedContactIds(em, scope, [companyId, personId])).resolves.toEqual([companyId])

    const [sql, values] = executeMock.mock.calls[0] as [string, string[]]
    expect(sql).toContain('address.tenant_id = ?')
    expect(sql).toContain('address.organization_id IN (?, ?)')
    expect(values).toEqual([tenantId, firstOrgId, secondOrgId, companyId, personId])
  })

  it('omits the organization predicate only for unrestricted access', async () => {
    await fetchLocatedDealIds(em, { tenantId, organizationIds: null })

    const [sql, values] = executeMock.mock.calls[0] as [string, string[]]
    expect(sql).not.toContain('organization_id')
    expect(values).toEqual([tenantId, tenantId])
  })

  it('reads nothing without contacts or visible organizations', async () => {
    const noOrganizations = { tenantId, organizationIds: [] }

    await expect(fetchLocatedContactIds(em, scope, [])).resolves.toEqual([])
    await expect(fetchLocatedDealIds(em, scope, { company: [], person: [] })).resolves.toEqual([])
    await expect(fetchLocatedContactIds(em, noOrganizations, [companyId])).resolves.toEqual([])
    await expect(fetchLocatedDealIds(em, noOrganizations)).resolves.toEqual([])
    expect(executeMock).not.toHaveBeenCalled()
  })
})
