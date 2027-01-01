import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CustomerAddress,
  CustomerContactPoint,
  CustomerDeal,
  CustomerDealCompanyLink,
  CustomerDealLineCreateReceipt,
  CustomerDealLineItem,
  CustomerDealPersonLink,
  CustomerEntity,
  CustomerPersonProfile,
} from '../../data/entities'
import { createCustomersPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/find')>('@open-mercato/shared/lib/encryption/find')
  return { ...actual, findWithDecryption: jest.fn(actual.findWithDecryption) }
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const PROFILE_ID = '55555555-5555-4555-8555-555555555555'
const DEAL_SOLE_ID = '66666666-6666-4666-8666-666666666666'
const DEAL_SHARED_ID = '77777777-7777-4777-8777-777777777777'
const DEAL_LINE_ID = '88888888-8888-4888-8888-888888888888'

function makeCustomersEm(options: {
  hasSharedDeal?: boolean
  hasSoleDeal?: boolean
  hasDealLine?: boolean
} = {}) {
  const person = {
    id: PERSON_ID,
    kind: 'person',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    displayName: 'Jane Doe',
    primaryEmail: 'jane@example.com',
    primaryEmailHash: 'hash',
    primaryPhone: '+48500111222',
    primaryPhoneDigitsHash: 'phash',
    relationshipHealth: 'at_risk',
    relationshipHealthHash: 'health-hash',
    description: 'VIP lead',
    isActive: true,
    anonymizedAt: null as Date | null,
  }
  const profile = {
    id: PROFILE_ID,
    firstName: 'Jane',
    lastName: 'Doe',
    jobTitle: 'CEO',
  }
  const soleDeal = {
    id: DEAL_SOLE_ID,
    title: 'Jane Deal',
    description: 'Private note',
    lossNotes: 'Too pricey',
  }
  const dealLine = { id: DEAL_LINE_ID, name: 'Workshop for Jane', sku: 'JANE-1' }
  const nativeDelete = jest.fn(async () => 1)
  const count = jest.fn(async (entity: unknown) => entity === CustomerDealLineCreateReceipt && options.hasDealLine ? 1 : 0)
  const flush = jest.fn(async () => undefined)

  const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === CustomerPersonProfile) return [profile]
    if (entity === CustomerContactPoint) return [{ id: 'point-1' }, { id: 'point-2' }]
    if (entity === CustomerAddress) return [{ id: 'addr-1' }]
    if (entity === CustomerDealCompanyLink && options.hasSharedDeal) return [{ deal: DEAL_SHARED_ID }]
    if (entity === CustomerDealPersonLink) {
      if (typeof where.deal === 'object') return []
      const links: Array<{ deal: string }> = []
      if (options.hasSoleDeal) links.push({ deal: DEAL_SOLE_ID })
      if (options.hasSharedDeal) links.push({ deal: DEAL_SHARED_ID })
      return links
    }
    if (entity === CustomerDeal) {
      const deals: Array<Record<string, unknown>> = []
      if (options.hasSoleDeal) deals.push(soleDeal)
      if (options.hasSharedDeal) deals.push({ id: DEAL_SHARED_ID, title: 'Shared Co Deal' })
      return deals
    }
    if (entity === CustomerDealLineItem && options.hasDealLine) return [dealLine]
    return []
  })

  const findOne = jest.fn(async (entity: unknown) => {
    if (entity === CustomerEntity) return person
    return null
  })

  const tx = { find, findOne, count, nativeDelete, flush }
  const em = {
    find,
    findOne,
    count,
    nativeDelete,
    flush,
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  }
  em.fork.mockReturnValue(em)
  return { em: em as unknown as EntityManager, tx, person, profile, soleDeal, dealLine, find, nativeDelete, flush }
}

describe('customersPrivacyHandler.eraseSubject', () => {
  it('anonymizes person, profile, and sole deal in place while hard-deleting addresses', async () => {
    const { em, tx, person, profile, soleDeal, nativeDelete, flush } = makeCustomersEm({ hasSoleDeal: true })
    const handler = createCustomersPrivacyHandler(em)

    const dryRun = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: true, mode: 'anonymize' },
    )
    expect(dryRun.blockers).toEqual([])
    expect(dryRun.deleted).toBe(3)
    expect(dryRun.tableBreakdown).toContainEqual({ table: 'customer_contact_points', action: 'delete', count: 2 })
    expect(dryRun.anonymized).toBe(3) // person + profile + sole deal
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(person.relationshipHealth).toBe('at_risk')
    expect(person.relationshipHealthHash).toBe('health-hash')

    const applied = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(applied.blockers).toEqual([])
    expect(applied.anonymized).toBe(3)
    expect(applied.deleted).toBe(3)
    expect(applied.deletedRefs).toEqual(dryRun.deletedRefs)
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    for (const owner of [em, tx]) {
      expect(findWithDecryption).toHaveBeenCalledWith(
        owner, CustomerContactPoint, { entity: PERSON_ID, ...scope },
        { fields: ['id'], orderBy: { id: 'asc' } }, scope,
      )
    }
    expect(applied.touched).toEqual(expect.arrayContaining(['point-1', 'point-2'].map((recordId) => ({
      entityType: 'customers:customer_contact_point', recordId, organizationId: ORG_ID,
    }))))
    expect(nativeDelete).toHaveBeenCalledWith(CustomerContactPoint, { entity: PERSON_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(applied.anonymizedRefs).toEqual(
      expect.arrayContaining([
        { entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID },
        { entityType: 'customers:customer_person_profile', recordId: PROFILE_ID, organizationId: ORG_ID },
        { entityType: 'customers:customer_deal', recordId: DEAL_SOLE_ID, organizationId: ORG_ID },
      ]),
    )
    expect(person.displayName).toBe('Anonymized person')
    expect(person.primaryEmail).toBeNull()
    expect(person.primaryPhone).toBeNull()
    expect(person.relationshipHealth).toBeNull()
    expect(person.relationshipHealthHash).toBeNull()
    expect(person.anonymizedAt).toBeInstanceOf(Date)
    expect(profile.firstName).toBeNull()
    expect(soleDeal.title).toBe('Anonymized deal')
    expect(flush).toHaveBeenCalled()
  })

  it('refuses strict hard_delete when a shared deal exists with zero writes', async () => {
    const { em, find, nativeDelete, flush } = makeCustomersEm({ hasSoleDeal: true, hasSharedDeal: true })
    const handler = createCustomersPrivacyHandler(em)

    const result = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: false },
    )
    expect(result.blockers).toEqual([
      expect.objectContaining({
        table: 'customer_deals',
        count: 1,
        reason: 'other_party',
        canFallbackAnonymize: true,
      }),
    ])
    const dealFilter = { $in: [DEAL_SOLE_ID, DEAL_SHARED_ID] }
    const participantLookups = find.mock.calls.filter(([entity]) =>
      entity === CustomerDealPersonLink || entity === CustomerDealCompanyLink,
    )
    expect(participantLookups).toEqual([
      [CustomerDealPersonLink, { person: PERSON_ID }],
      [CustomerDealPersonLink, { deal: dealFilter, person: { $ne: PERSON_ID } }, { fields: ['deal'] }],
      [CustomerDealCompanyLink, { deal: dealFilter }, { fields: ['deal'] }],
    ])
    expect(nativeDelete).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('hard-deletes a clean-slate person including sole deals and profile rows', async () => {
    const { em, nativeDelete } = makeCustomersEm({ hasSoleDeal: true })
    const handler = createCustomersPrivacyHandler(em)

    const result = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: false },
    )
    expect(result.blockers).toEqual([])
    expect(result.anonymized).toBe(0)
    expect(result.deletedRefs).toEqual(
      expect.arrayContaining([
        { entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID },
        { entityType: 'customers:customer_person_profile', recordId: PROFILE_ID, organizationId: ORG_ID },
        { entityType: 'customers:customer_deal', recordId: DEAL_SOLE_ID, organizationId: ORG_ID },
      ]),
    )
    expect(nativeDelete).toHaveBeenCalledWith(CustomerEntity, expect.objectContaining({ id: PERSON_ID, kind: 'person' }))
  })

  it.each(['anonymize', 'hard_delete'] as const)('clears the lines and create receipts of a sole deal on %s', async (mode) => {
    const { em, dealLine, nativeDelete } = makeCustomersEm({ hasSoleDeal: true, hasDealLine: true })
    const result = await createCustomersPrivacyHandler(em).eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: false, mode, fallbackToAnonymize: false },
    )
    const children = { dealId: { $in: [DEAL_SOLE_ID] }, tenantId: TENANT_ID, organizationId: ORG_ID }
    const lineRef = { entityType: 'customers:customer_deal_line_item', recordId: DEAL_LINE_ID, organizationId: ORG_ID }
    expect(nativeDelete).toHaveBeenCalledWith(CustomerDealLineCreateReceipt, expect.objectContaining(children))
    expect(result.tableBreakdown).toEqual(expect.arrayContaining([
      { table: 'customer_deal_line_create_receipts', action: 'delete', count: 1 },
      { table: 'customer_deal_line_items', action: mode === 'anonymize' ? 'anonymize' : 'delete', count: 1 },
    ]))
    if (mode === 'anonymize') {
      expect(result.anonymizedRefs).toContainEqual(lineRef)
      expect(dealLine).toEqual({ id: DEAL_LINE_ID, name: 'Anonymized line', sku: null })
      expect(nativeDelete).not.toHaveBeenCalledWith(CustomerDealLineItem, expect.anything())
    } else {
      expect(result.deletedRefs).toContainEqual(lineRef)
      expect(nativeDelete).toHaveBeenCalledWith(CustomerDealLineItem, expect.objectContaining(children))
    }
  })
})
