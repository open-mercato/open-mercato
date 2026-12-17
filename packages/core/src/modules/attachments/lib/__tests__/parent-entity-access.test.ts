import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readAttachmentParentFeature as readCustomerParentFeature } from '@open-mercato/core/modules/customers/lib/attachment-parent-feature'
import { readAttachmentParentFeature as readSalesParentFeature } from '@open-mercato/core/modules/sales/lib/attachment-parent-feature'
import { classifyRecordsEntity } from '@open-mercato/core/modules/entities/lib/entityClassification'
import { deriveCustomEntityRecordFeature } from '@open-mercato/core/modules/entities/lib/recordFeatures'
import { registerAttachmentAccessResolvers } from '../access-registry'
import {
  authorizeAttachmentParentEntityRequest,
  authorizeAttachmentParents,
  evaluateAttachmentParentEntityAccess,
  type AttachmentParentEntityAccessResult,
} from '../parent-entity-access'

jest.mock('@open-mercato/core/modules/entities/lib/entityClassification', () => ({
  classifyRecordsEntity: jest.fn(async () => ({ kind: 'unknown', restricted: false })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const mockEm = {} as EntityManager

function subject(features: string[], isSuperAdmin = false) {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userFeatures: Object.freeze(features),
    isSuperAdmin,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(classifyRecordsEntity).mockResolvedValue({ kind: 'unknown', restricted: false })
  registerAttachmentAccessResolvers([])
})

afterEach(() => {
  registerAttachmentAccessResolvers([])
})

describe('evaluateAttachmentParentEntityAccess', () => {
  it('denies sync_excel:upload to a caller with only attachments.view', async () => {
    const decision = await evaluateAttachmentParentEntityAccess({
      entityId: 'sync_excel:upload',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })
    expect(decision).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })
  })

  it('allows sync_excel:upload when caller holds sync_excel.view for view and sync_excel.run for manage', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'sync_excel:upload',
      action: 'view',
      subject: subject(['attachments.view', 'sync_excel.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'sync_excel:upload',
      action: 'manage',
      subject: subject(['attachments.manage', 'sync_excel.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'sync_excel:upload',
      action: 'manage',
      subject: subject(['attachments.manage', 'sync_excel.run']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })
  })

  it('enforces entity ACL features for sales invoices and warranty claims', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'sales:sales_invoice',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'sales:sales_invoice',
      action: 'view',
      subject: subject(['attachments.view', 'sales.invoices.manage']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'warranty_claims:warranty_claim',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'warranty_claims:warranty_claim',
      action: 'view',
      subject: subject(['attachments.view', 'warranty_claims.claim.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })
  })

  it.each([
    { entityId: 'customers:customer_entity', kind: 'person', action: 'view', feature: 'customers.people.view', sibling: 'customers.companies.view' },
    { entityId: 'customers:customer_entity', kind: 'company', action: 'view', feature: 'customers.companies.view', sibling: 'customers.people.view' },
    { entityId: 'customers:customer_entity', kind: 'person', action: 'manage', feature: 'customers.people.manage', sibling: 'customers.companies.manage' },
    { entityId: 'customers:customer_entity', kind: 'company', action: 'manage', feature: 'customers.companies.manage', sibling: 'customers.people.manage' },
    { entityId: 'sales:sales_note', kind: 'order', action: 'view', feature: 'sales.orders.view', sibling: 'sales.quotes.view' },
    { entityId: 'sales:sales_note', kind: 'quote', action: 'view', feature: 'sales.quotes.view', sibling: 'sales.orders.view' },
    { entityId: 'sales:sales_note', kind: 'invoice', action: 'view', feature: 'sales.invoices.manage', sibling: 'sales.orders.view' },
    { entityId: 'sales:sales_note', kind: 'credit_memo', action: 'view', feature: 'sales.credit_memos.manage', sibling: 'sales.invoices.manage' },
    { entityId: 'sales:sales_note', kind: 'order', action: 'manage', feature: 'sales.orders.manage', sibling: 'sales.quotes.manage' },
    { entityId: 'sales:sales_note', kind: 'quote', action: 'manage', feature: 'sales.quotes.manage', sibling: 'sales.orders.manage' },
    { entityId: 'sales:sales_note', kind: 'invoice', action: 'manage', feature: 'sales.invoices.manage', sibling: 'sales.credit_memos.manage' },
    { entityId: 'sales:sales_note', kind: 'credit_memo', action: 'manage', feature: 'sales.credit_memos.manage', sibling: 'sales.invoices.manage' },
  ] as const)('checks $action on the scoped $kind parent for $entityId', async ({ entityId, kind, action, feature, sibling }) => {
    const isCustomer = entityId === 'customers:customer_entity'
    const reader = isCustomer ? readCustomerParentFeature : readSalesParentFeature
    const parent = isCustomer ? { kind } : { contextType: kind }
    const container = { resolve: jest.fn().mockReturnValue(reader) }
    const recordId = '20d5e029-71d7-46e6-8350-63e934663583'
    const input = {
      entityId, recordId, action, em: mockEm, container,
      cache: new Map<string, Promise<AttachmentParentEntityAccessResult>>(),
    }
    const lookup = jest.mocked(findOneWithDecryption)
    lookup.mockResolvedValueOnce(parent).mockResolvedValueOnce(parent).mockResolvedValueOnce(null)

    expect(await evaluateAttachmentParentEntityAccess({ ...input, subject: subject([feature]) }))
      .toEqual({ ok: true, via: 'entity_acl' })
    expect(await evaluateAttachmentParentEntityAccess({ ...input, subject: subject([sibling]) }))
      .toMatchObject({ ok: false, status: 403 })
    expect(await evaluateAttachmentParentEntityAccess({
      ...input, recordId: 'fbe1fa3f-7d52-46f2-a967-761d5de058ef', subject: subject([feature]),
    })).toMatchObject({ ok: false, status: 403 })
    expect(lookup).toHaveBeenNthCalledWith(
      1, mockEm, expect.any(Function),
      { id: recordId, tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      { fields: ['id', isCustomer ? 'kind' : 'contextType'] },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('preserves superadmin access to polymorphic owners in the all-organizations view', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'customers:customer_entity',
      recordId: '20d5e029-71d7-46e6-8350-63e934663583',
      action: 'view',
      subject: { ...subject([], true), organizationId: null },
    })).toEqual({ ok: true, via: 'superadmin' })
  })

  it('allows attachments:library with attachments.view', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'attachments:library',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })
  })

  it('fails closed for unregistered entity types for non-superadmins and allows superadmins', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'unregistered_module:secret_record',
      action: 'view',
      subject: subject(['attachments.view', 'attachments.manage']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'unregistered_parent_entity' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'unregistered_module:secret_record',
      action: 'view',
      subject: subject([], true),
      em: mockEm,
    })).toEqual({ ok: true, via: 'superadmin' })
  })

  it('defers resolver-owned entities like messages:message when their dedicated resolver is registered, and falls back to message features when absent', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'messages:message',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'messages:message',
      action: 'view',
      subject: subject(['attachments.view', 'messages.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'messages:message',
      action: 'manage',
      subject: subject(['attachments.manage', 'messages.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'messages:message',
      action: 'manage',
      subject: subject(['attachments.manage', 'messages.compose']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })

    registerAttachmentAccessResolvers([{
      moduleId: 'messages',
      resolvers: [{
        id: 'messages.message-attachments',
        targetPartition: '*',
        targetEntity: 'messages:message',
        resolve: async () => ({ ok: true }),
      }],
    }])

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'messages:message',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'resolver' })
  })

  it('authorizes unrestricted and restricted custom entities according to entities.records features', async () => {
    jest.mocked(classifyRecordsEntity).mockResolvedValueOnce({ kind: 'custom', restricted: false })
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'custom_mod:widget',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })

    jest.mocked(classifyRecordsEntity).mockResolvedValueOnce({ kind: 'custom', restricted: false })
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'custom_mod:widget',
      action: 'view',
      subject: subject(['attachments.view', 'entities.records.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'custom_entity' })

    jest.mocked(classifyRecordsEntity).mockResolvedValueOnce({ kind: 'custom', restricted: true })
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'custom_mod:secret_widget',
      action: 'view',
      subject: subject(['entities.records.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })

    jest.mocked(classifyRecordsEntity).mockResolvedValueOnce({ kind: 'custom', restricted: true })
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'custom_mod:secret_widget',
      action: 'view',
      subject: subject(['entities.records.view', deriveCustomEntityRecordFeature('custom_mod:secret_widget', 'view')]),
      em: mockEm,
    })).toEqual({ ok: true, via: 'custom_entity' })
  })
})

describe('authorizeAttachmentParentEntityRequest', () => {
  it('fails closed when rbacService is unavailable', async () => {
    const decision = await authorizeAttachmentParentEntityRequest({
      container: { resolve: () => { throw new Error('missing') } },
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      entityId: 'sync_excel:upload',
      action: 'view',
    })
    expect(decision).toEqual({ ok: false, status: 403, reason: 'rbac_unavailable' })
  })
})

test('projects one subject and loads each concrete parent kind in one scoped query', async () => {
  const tenantId = 'tenant-1'
  const organizationId = 'org-1'
  const customerIds = Array.from({ length: 60 }, (_entry, index) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
  const salesIds = Array.from({ length: 20 }, (_entry, index) => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
  const loadAcl = jest.fn(async () => ({ isSuperAdmin: false, organizations: [organizationId] }))
  const getEffectiveFeatures = jest.fn(async () => ['customers.people.view', 'sales.orders.view'])
  const container = {
    resolve: jest.fn((key: string) => {
      if (key === 'rbacService') return { loadAcl, getEffectiveFeatures }
      if (key === 'attachmentParentFeature.customers') return readCustomerParentFeature
      if (key === 'attachmentParentFeature.sales') return readSalesParentFeature
      throw new Error('[internal] Unexpected service')
    }),
  }
  jest.mocked(findWithDecryption)
    .mockResolvedValueOnce(customerIds.slice(1).map((id, index) => ({ id, kind: index % 2 ? 'person' : 'company' })))
    .mockResolvedValueOnce(salesIds.map((id) => ({ id, contextType: 'order' })))

  const decisions = await authorizeAttachmentParents({
    container: container as unknown as Parameters<typeof authorizeAttachmentParents>[0]['container'],
    em: mockEm,
    auth: { sub: 'user-1', tenantId, orgId: organizationId },
    action: 'view',
  }, [
    ...customerIds.map((recordId) => ({ entityId: 'customers:customer_entity', recordId })),
    ...salesIds.map((recordId) => ({ entityId: 'sales:sales_note', recordId })),
    { entityId: 'customers:customer_entity', recordId: 'invalid' },
  ])

  expect(loadAcl).toHaveBeenCalledTimes(1)
  expect(getEffectiveFeatures).toHaveBeenCalledTimes(1)
  expect(findOneWithDecryption).not.toHaveBeenCalled()
  expect(findWithDecryption).toHaveBeenCalledTimes(2)
  for (const [index, ids] of [customerIds, salesIds].entries()) {
    expect(findWithDecryption).toHaveBeenNthCalledWith(index + 1, mockEm, expect.any(Function),
      { id: { $in: ids }, tenantId, organizationId, deletedAt: null },
      expect.any(Object), { tenantId, organizationId })
  }
  expect(decisions.slice(0, 3).map((decision) => decision.ok)).toEqual([false, false, true])
  expect(decisions.slice(customerIds.length, -1).every((decision) => decision.ok)).toBe(true)
  expect(decisions.at(-1)?.ok).toBe(false)
})
