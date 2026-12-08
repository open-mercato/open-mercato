import type { EntityManager } from '@mikro-orm/postgresql'
import { classifyRecordsEntity } from '@open-mercato/core/modules/entities/lib/entityClassification'
import { deriveCustomEntityRecordFeature } from '@open-mercato/core/modules/entities/lib/recordFeatures'
import { registerAttachmentAccessResolvers } from '../access-registry'
import {
  authorizeAttachmentParentEntityRequest,
  evaluateAttachmentParentEntityAccess,
} from '../parent-entity-access'

jest.mock('@open-mercato/core/modules/entities/lib/entityClassification', () => ({
  classifyRecordsEntity: jest.fn(async () => ({ kind: 'unknown', restricted: false })),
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

  it('allows polymorphic customers:customer_entity with either people or companies feature', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'customers:customer_entity',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'parent_entity_access_denied' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'customers:customer_entity',
      action: 'view',
      subject: subject(['customers.people.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })

    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'customers:customer_entity',
      action: 'view',
      subject: subject(['customers.companies.view']),
      em: mockEm,
    })).toEqual({ ok: true, via: 'entity_acl' })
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

  it('defers resolver-owned entities like messages:message when their dedicated resolver is registered, and fails closed when absent', async () => {
    expect(await evaluateAttachmentParentEntityAccess({
      entityId: 'messages:message',
      action: 'view',
      subject: subject(['attachments.view']),
      em: mockEm,
    })).toEqual({ ok: false, status: 403, reason: 'unregistered_parent_entity' })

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
