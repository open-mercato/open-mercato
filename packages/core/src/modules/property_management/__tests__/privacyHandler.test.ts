import type { EntityManager } from '@mikro-orm/postgresql'
import type { PrivacyRequest } from '@open-mercato/shared/modules/privacy'
import { Booking, Lease, LeaseProposal, LeaseVersion, SalesOperation } from '../data/entities'
import { createPropertyManagementPrivacyHandler } from '../lib/privacy'
import { FakeEm } from './support/fakeEm'

jest.mock('@open-mercato/shared/lib/encryption/find', () => jest.requireActual('./support/fakeEm').encryptionFindMock())

const scope = { tenantId: 'tenant', organizationId: 'organization' }
const person: PrivacyRequest = { scope, subject: { kind: 'customers:person', id: 'person' }, lookup: {} }
const portalUser: PrivacyRequest = { scope, subject: { kind: 'customer_accounts:user', id: 'user' }, lookup: {} }
const emptyErase = { deleted: 0, anonymized: 0, touched: [], retained: [], filesToDelete: [] }

function setup() {
  const em = Object.assign(new FakeEm(), { assign: jest.fn((row: object, changes: object) => Object.assign(row, changes)) })
  const find = em.find.bind(em)
  jest.spyOn(em, 'find').mockImplementation(async (entity, where, options) => {
    const rows = await find(entity, where, options)
    if (entity !== SalesOperation) return rows
    const clauses = where.$or as { payload: { $contains: Record<string, string> } }[]
    return rows.filter((row) => clauses.some(({ payload }) =>
      Object.entries(payload.$contains).every(([key, value]) => (row.payload as Record<string, unknown>)[key] === value),
    ))
  })
  jest.spyOn(em, 'count').mockImplementation(async (entity, where) => (await em.find(entity, where)).length)
  const handler = createPropertyManagementPrivacyHandler(em as unknown as EntityManager)
  const booking = em.seed(Booking, {
    id: 'booking', ...scope, bookedByPersonId: 'person', customerUserId: 'user', customerCompanyId: 'company',
    buildingId: 'building', unitId: 'unit', startsAt: '2026-03-17 09:00:00', endsAt: '2026-03-17 10:00:00',
    status: 'cancelled', productName: 'Meeting room', unitPrice: '50.0000', currencyCode: 'PLN',
    notes: 'Booking note', holdToken: 'booking-token', deletedAt: new Date('2026-03-16T12:00:00Z'),
  })
  const lease = em.seed(Lease, {
    id: 'lease', ...scope, primaryContactPersonId: 'person', customerCompanyId: 'company', status: 'active',
    currentVersionId: 'current', buildingId: 'building', unitId: 'office', holdToken: 'lease-token',
  })
  em.seed(LeaseVersion, { id: 'initial', ...scope, leaseId: 'lease', versionNo: 1, monthlyRate: '75.0000' })
  em.seed(LeaseVersion, {
    id: 'current', ...scope, leaseId: 'lease', versionNo: 2, productName: 'Office', monthlyRate: '85.0000', currencyCode: 'PLN',
  })
  const proposal = em.seed(LeaseProposal, {
    id: 'proposal', ...scope, leaseId: 'lease', answeredByCustomerUserId: 'user', message: 'Renewal terms',
    status: 'approved', holdToken: 'proposal-token', answeredAt: new Date('2026-03-15T12:00:00Z'),
  })
  const individualOrder = em.seed(SalesOperation, {
    id: 'individual-order', ...scope, kind: 'booking_order', targetType: 'booking', targetId: 'booking',
    status: 'pending', payload: { customerEntityId: 'person', channelId: 'channel' }, payloadHash: 'original-request-digest',
  })
  const companyOrder = em.seed(SalesOperation, {
    id: 'company-order', ...scope, kind: 'lease_order', targetType: 'lease_version', targetId: 'current',
    status: 'done', payload: { customerContactId: 'person', customerEntityId: 'company' }, token: 'operation-token',
  })
  return { em, handler, booking, lease, proposal, individualOrder, companyOrder }
}

describe('property management privacy handler', () => {
  it('exports CRM bookings, lease terms and both billing payload references', async () => {
    const { handler, em } = setup()
    const { sections } = await handler.exportSubject(person)
    expect(sections.map(({ key, records }) => [key, records.length])).toEqual([
      ['bookings', 1], ['leases', 1], ['sales_operations', 2],
    ])
    const booking = sections[0].records[0]
    expect(booking).toMatchObject({
      id: 'booking', bookedByPersonId: 'person', unitId: 'unit', buildingId: 'building',
      startsAt: '2026-03-17T09:00', deletedAt: '2026-03-16T12:00:00.000Z',
      productName: 'Meeting room', unitPrice: '50.0000', currencyCode: 'PLN', notes: 'Booking note',
    })
    expect(booking).not.toHaveProperty('customerUserId')
    expect(booking).not.toHaveProperty('holdToken')
    expect(sections[1].records[0]).toMatchObject({
      id: 'lease', primaryContactPersonId: 'person', productName: 'Office', monthlyRate: '85.0000', currencyCode: 'PLN',
    })
    expect(sections[1].records[0]).not.toHaveProperty('holdToken')
    expect(sections[2].records).toEqual([
      expect.objectContaining({ id: 'individual-order', customerEntityId: 'person' }),
      expect.objectContaining({ id: 'company-order', customerContactId: 'person' }),
    ])
    expect(sections[2].records[1]).not.toHaveProperty('customerEntityId')
    for (const record of sections[2].records) {
      expect(record).not.toHaveProperty('payload')
      expect(record).not.toHaveProperty('payloadHash')
      expect(record).not.toHaveProperty('token')
    }
    expect(em.find).toHaveBeenCalledWith(Booking, { ...scope, bookedByPersonId: 'person' }, undefined)
    expect(em.find).toHaveBeenCalledWith(Lease, { ...scope, primaryContactPersonId: 'person' }, undefined)
    expect(em.find).toHaveBeenCalledWith(SalesOperation, {
      ...scope, $or: [{ payload: { $contains: { customerEntityId: 'person' } } }, { payload: { $contains: { customerContactId: 'person' } } }],
    }, undefined)
    await expect(handler.countSubject!(person)).resolves.toEqual({
      sections: sections.map(({ key, records }) => ({ key, records: records.length })), files: 0,
    })
  })

  it('exports the portal user’s bookings and answered proposals', async () => {
    const { handler, em } = setup()
    const { sections } = await handler.exportSubject(portalUser)
    expect(sections.map(({ key }) => key)).toEqual(['bookings', 'lease_proposals'])
    expect(sections[0].records[0]).toMatchObject({ customerUserId: 'user', notes: 'Booking note' })
    expect(sections[0].records[0]).not.toHaveProperty('bookedByPersonId')
    expect(sections[1].records).toEqual([expect.objectContaining({
      answeredByCustomerUserId: 'user', leaseId: 'lease', status: 'approved', message: 'Renewal terms',
      answeredAt: '2026-03-15T12:00:00.000Z',
    })])
    expect(sections[1].records[0]).not.toHaveProperty('holdToken')
    expect(em.find).toHaveBeenCalledWith(Booking, { ...scope, customerUserId: 'user' }, undefined)
    expect(em.find).toHaveBeenCalledWith(LeaseProposal, { ...scope, answeredByCustomerUserId: 'user' }, undefined)
    await expect(handler.countSubject!(portalUser)).resolves.toEqual({
      sections: [{ key: 'bookings', records: 1 }, { key: 'lease_proposals', records: 1 }], files: 0,
    })
  })

  it('anonymizes only changed CRM records and keeps billing requests idempotent', async () => {
    const { em, handler, booking, lease, proposal, individualOrder, companyOrder } = setup()
    em.seed(Booking, { id: 'already-cleared', ...scope, bookedByPersonId: 'person', notes: null, customerUserId: 'user' })
    const otherContact = em.seed(SalesOperation, {
      id: 'other-contact', ...scope, payload: { customerEntityId: 'company', customerContactId: 'other-person' },
    })
    const expected = {
      ...emptyErase, anonymized: 4, touched: [
        { entityType: 'property_management:booking', recordId: 'booking', organizationId: scope.organizationId },
        { entityType: 'property_management:lease', recordId: 'lease', organizationId: scope.organizationId },
        { entityType: 'property_management:sales_operation', recordId: 'individual-order', organizationId: scope.organizationId },
        { entityType: 'property_management:sales_operation', recordId: 'company-order', organizationId: scope.organizationId },
      ],
    }
    await expect(handler.eraseSubject!(person, { dryRun: true })).resolves.toEqual(expected)
    expect(em.assign).not.toHaveBeenCalled()
    expect(em.flushes).toBe(0)
    expect(booking.notes).toBe('Booking note')
    expect(individualOrder.payload.customerEntityId).toBe('person')
    await expect(handler.eraseSubject!(person, { dryRun: false })).resolves.toEqual(expected)
    expect(em.flushes).toBe(1)
    expect(booking).toMatchObject({ notes: null, bookedByPersonId: 'person', customerUserId: 'user' })
    expect(lease.primaryContactPersonId).toBeNull()
    expect(proposal.answeredByCustomerUserId).toBe('user')
    expect(individualOrder.payload).toEqual({ channelId: 'channel' })
    expect(individualOrder.status).toBe('pending')
    expect(individualOrder.payloadHash).toBe('original-request-digest')
    expect(companyOrder.payload).toEqual({ customerEntityId: 'company' })
    expect(otherContact.payload.customerContactId).toBe('other-person')
    await expect(handler.eraseSubject!(person, { dryRun: false })).resolves.toEqual(emptyErase)
    expect(em.flushes).toBe(1)
  })

  it('clears portal attribution and booking notes while preserving the CRM party and staff proposal', async () => {
    const { handler, em, booking, lease, proposal, companyOrder } = setup()
    const expected = {
      ...emptyErase, anonymized: 2, touched: [
        { entityType: 'property_management:booking', recordId: 'booking', organizationId: scope.organizationId },
        { entityType: 'property_management:lease_proposal', recordId: 'proposal', organizationId: scope.organizationId },
      ],
    }
    await expect(handler.eraseSubject!(portalUser, { dryRun: true })).resolves.toEqual(expected)
    expect(em.assign).not.toHaveBeenCalled()
    expect(em.flushes).toBe(0)
    await expect(handler.eraseSubject!(portalUser, { dryRun: false })).resolves.toEqual(expected)
    expect(booking).toMatchObject({ notes: null, customerUserId: null, bookedByPersonId: 'person' })
    expect(proposal).toMatchObject({ answeredByCustomerUserId: null, message: 'Renewal terms' })
    expect(lease.primaryContactPersonId).toBe('person')
    expect(companyOrder.payload.customerContactId).toBe('person')
    await expect(handler.eraseSubject!(portalUser, { dryRun: false })).resolves.toEqual(emptyErase)
  })

  it('restricts organization requests and includes other organizations only for the same tenant on a tenant-wide request', async () => {
    const { handler, em } = setup()
    const otherOrg = em.seed(Lease, { ...scope, id: 'other-org', organizationId: 'another-org', primaryContactPersonId: 'person' })
    const otherTenant = em.seed(Lease, { ...scope, id: 'other-tenant', tenantId: 'another-tenant', primaryContactPersonId: 'person' })
    const tenantWide = { ...person, scope: { tenantId: scope.tenantId } }
    const { sections } = await handler.exportSubject(tenantWide)
    expect(sections.find(({ key }) => key === 'leases')?.records.map(({ id }) => id)).toEqual(['lease', 'other-org'])
    await handler.eraseSubject!(person, { dryRun: false })
    expect(otherOrg.primaryContactPersonId).toBe('person')
    expect(otherTenant.primaryContactPersonId).toBe('person')
    await expect(handler.eraseSubject!(tenantWide, { dryRun: false })).resolves.toEqual({
      ...emptyErase, anonymized: 1, touched: [{ entityType: 'property_management:lease', recordId: 'other-org', organizationId: 'another-org' }],
    })
    expect(otherTenant.primaryContactPersonId).toBe('person')
  })

  it.each([
    { ...person, subject: { kind: 'customers:person', id: 'absent' } },
    { ...portalUser, subject: { kind: 'customer_accounts:user', id: 'absent' } },
    { ...person, subject: { kind: 'auth:user', id: 'person' } },
    { scope, lookup: { identifiers: [{ kind: 'person_id', value: 'person' }] } },
  ])('returns empty results when the subject has no matching rows', async (request) => {
    const { handler, em } = setup()
    await expect(handler.exportSubject(request)).resolves.toEqual({ sections: [] })
    await expect(handler.countSubject!(request)).resolves.toEqual({ sections: [], files: 0 })
    await expect(handler.eraseSubject!(request, { dryRun: false })).resolves.toEqual(emptyErase)
    expect(em.assign).not.toHaveBeenCalled()
  })
})
