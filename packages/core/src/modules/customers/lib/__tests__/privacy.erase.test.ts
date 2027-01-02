import type { EntityManager } from '@mikro-orm/postgresql'
import type { AttachmentService } from '../../../attachments/lib/attachment-service'
import {
  CustomerActivity,
  CustomerAddress,
  CustomerDeal,
  CustomerDealCompanyLink,
  CustomerDealLineCreateReceipt,
  CustomerDealLineItem,
  CustomerDealPersonLink,
  CustomerEntity,
  CustomerInteraction,
  CustomerPersonProfile,
} from '../../data/entities'
import { createCustomersPrivacyHandler } from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const PROFILE_ID = '55555555-5555-4555-8555-555555555555'
const DEAL_SOLE_ID = '66666666-6666-4666-8666-666666666666'
const DEAL_SHARED_ID = '77777777-7777-4777-8777-777777777777'
const DEAL_LINE_ID = '88888888-8888-4888-8888-888888888888'
const ACTIVITY_ID = '99999999-9999-4999-8999-999999999999'
const INTERACTION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DEAL_ACTIVITY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function makeCustomersEm(options: {
  hasSharedDeal?: boolean
  hasSoleDeal?: boolean
  hasDealLine?: boolean
  hasTimeline?: boolean
  movedActivityIds?: string[]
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
  const count = jest.fn(async (entity: unknown) => {
    if (entity === CustomerDealLineCreateReceipt) return options.hasDealLine ? 1 : 0
    if (entity === CustomerActivity || entity === CustomerInteraction) return options.hasTimeline ? 1 : 0
    return 0
  })
  const flush = jest.fn(async () => undefined)

  const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === CustomerPersonProfile) return [profile]
    if (entity === CustomerAddress) return [{ id: 'addr-1' }]
    if (entity === CustomerActivity && where.deal) return [{ id: DEAL_ACTIVITY_ID }]
    if (entity === CustomerInteraction && where.id) {
      const requestedIds = (where.id as { $in: string[] }).$in
      return (options.movedActivityIds ?? []).filter((id) => requestedIds.includes(id)).map((id) => ({ id }))
    }
    if (entity === CustomerActivity && options.hasTimeline) return [{ id: ACTIVITY_ID }]
    if (entity === CustomerInteraction && options.hasTimeline) return [{ id: INTERACTION_ID }]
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
  return { em: em as unknown as EntityManager, person, profile, soleDeal, dealLine, find, nativeDelete, flush }
}

describe('customersPrivacyHandler.eraseSubject', () => {
  it('anonymizes person, profile, and sole deal in place while hard-deleting addresses', async () => {
    const { em, person, profile, soleDeal, nativeDelete, flush } = makeCustomersEm({ hasSoleDeal: true })
    const handler = createCustomersPrivacyHandler(em)

    const dryRun = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: true, mode: 'anonymize' },
    )
    expect(dryRun.blockers).toEqual([])
    expect(dryRun.deleted).toBe(1) // address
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
    expect(applied.deleted).toBe(1)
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

  it('covers the files of activities and interactions in the count, the export and the erasure', async () => {
    const { em } = makeCustomersEm({ hasTimeline: true })
    const listByRecordRefs = jest.fn(async (_scope: unknown, refs: ReadonlyArray<{ entityType: string; recordId: string }>) =>
      refs.map(({ entityType, recordId }) => ({
        attachmentId: `${entityType}/${recordId}`, fileName: 'call.mp3', mimeType: 'audio/mpeg', fileSize: 1,
        entityId: entityType, recordId, partitionCode: 'privateAttachments', createdAt: null,
      })))
    const handler = createCustomersPrivacyHandler(em, { listByRecordRefs } as unknown as AttachmentService)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {},
    }
    const timelineFiles = [
      `customers:customer_activity/${ACTIVITY_ID}`,
      `customers:customer_activity/${INTERACTION_ID}`,
      `customers:customer_interaction/${INTERACTION_ID}`,
    ]

    await expect(handler.countSubject!(request)).resolves.toMatchObject({ files: 1 + timelineFiles.length })
    const exported = await handler.exportSubject(request)
    expect(exported.files?.map((file) => file.attachmentId)).toEqual(expect.arrayContaining(timelineFiles))
    const erased = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(erased.filesToDelete).toEqual(expect.arrayContaining(timelineFiles))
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

  it.each([
    { mode: 'hard_delete' as const, hasSharedDeal: false, included: true },
    { mode: 'hard_delete' as const, hasSharedDeal: true, included: false },
    { mode: 'anonymize' as const, hasSharedDeal: false, included: false },
  ])('covers the files of the other activities on a sole deal only when they are deleted: %j', async ({ mode, hasSharedDeal, included }) => {
    const { em } = makeCustomersEm({ hasSoleDeal: true, hasSharedDeal })
    const listByRecordRefs = jest.fn(async (_scope: unknown, refs: ReadonlyArray<{ recordId: string }>) =>
      refs.map(({ recordId }) => ({ attachmentId: recordId })))
    const handler = createCustomersPrivacyHandler(em, { listByRecordRefs } as unknown as AttachmentService)

    const erased = await handler.eraseSubject!(
      { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {} },
      { dryRun: true, mode, fallbackToAnonymize: hasSharedDeal },
    )

    expect(erased.filesToDelete?.includes(DEAL_ACTIVITY_ID)).toBe(included)
  })

  it('leaves the files of an activity whose interaction is logged on another contact', async () => {
    const { em, find } = makeCustomersEm({
      hasTimeline: true, hasSoleDeal: true, movedActivityIds: [ACTIVITY_ID, DEAL_ACTIVITY_ID],
    })
    const listByRecordRefs = jest.fn(async (_scope: unknown, refs: ReadonlyArray<{ recordId: string }>) =>
      refs.map(({ recordId }) => ({ attachmentId: recordId, fileName: 'call.mp3', fileSize: 1 })))
    const handler = createCustomersPrivacyHandler(em, { listByRecordRefs } as unknown as AttachmentService)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, subject: { kind: 'customers:person', id: PERSON_ID }, lookup: {},
    }

    await handler.countSubject!(request)
    const exported = await handler.exportSubject(request)
    const anonymized = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    const deleted = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })

    const coveredByCount = listByRecordRefs.mock.calls[0][1].map(({ recordId }) => recordId)
    const coveredByExport = exported.files!.map(({ attachmentId }) => attachmentId)
    for (const covered of [coveredByCount, coveredByExport, anonymized.filesToDelete, deleted.filesToDelete]) {
      expect(covered).toContain(INTERACTION_ID)
      expect(covered).not.toContain(ACTIVITY_ID)
      expect(covered).not.toContain(DEAL_ACTIVITY_ID)
    }
    expect(find).toHaveBeenCalledWith(CustomerInteraction, {
      tenantId: TENANT_ID,
      id: { $in: [ACTIVITY_ID, DEAL_ACTIVITY_ID] },
      $or: [{ entity: null }, { entity: { $ne: PERSON_ID } }],
    }, { fields: ['id'] })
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
