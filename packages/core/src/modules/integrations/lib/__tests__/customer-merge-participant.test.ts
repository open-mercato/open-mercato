import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { preflightCustomerExternalMappings, mergeCustomerExternalMappings } from '../customer-merge-participant'
import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
const em = { nativeUpdate: jest.fn().mockResolvedValue(2) }
const input = { em, entityId: 'customers:customer_entity', sourceId: 'source', survivorId: 'target', tenantId: 'tenant', organizationId: 'org' } as unknown as EntityMergeParticipantInput
beforeEach(() => jest.clearAllMocks())
it('blocks overlapping integration mappings regardless of importer entity aliases', async () => {
  jest.mocked(findWithDecryption).mockResolvedValue([{ internalEntityId: 'source', integrationId: 'sync' }, { internalEntityId: 'target', integrationId: 'sync' }] as never)
  const preflight = await preflightCustomerExternalMappings(input)
  expect(preflight.blockers).toEqual([{ participantId: 'integrations.external-mappings', code: 'integrations.both_mapped', label: 'integrations.customerMerge.bothMapped', params: { integration: 'sync' } }])
  await expect(mergeCustomerExternalMappings(input)).rejects.toMatchObject({ status: 409 })
  expect(em.nativeUpdate).not.toHaveBeenCalled()
})
it('moves independent mappings using tenant/org and supported CRM aliases', async () => {
  jest.mocked(findWithDecryption).mockResolvedValue([])
  await expect(mergeCustomerExternalMappings(input)).resolves.toEqual({ moved: 2, deduplicated: 0 })
  expect(em.nativeUpdate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tenantId: 'tenant', organizationId: 'org', internalEntityId: 'source', internalEntityType: { $in: expect.arrayContaining(['customers.person', 'customer_person']) } }), { internalEntityId: 'target', updatedAt: expect.any(Date) })
})
