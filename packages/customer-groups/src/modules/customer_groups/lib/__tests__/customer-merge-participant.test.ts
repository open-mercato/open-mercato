import { CustomerCreditAccount, CustomerPurchaseApproval } from '../../data/entities'
import { mergeCustomerGroupMemberships, preflightCustomerCreditAccounts } from '../customer-merge-participant'
import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
it('retires duplicate live memberships before moving references, including tenant-only legacy rows', async () => {
  const em = { execute: jest.fn().mockResolvedValue([{ id: 'duplicate' }]), nativeUpdate: jest.fn().mockResolvedValue(3) }
  const input = { em, entityId: 'customers:customer_entity', sourceId: 'source', survivorId: 'target', tenantId: 'tenant', organizationId: 'org' } as unknown as EntityMergeParticipantInput
  await expect(mergeCustomerGroupMemberships(input)).resolves.toEqual({ moved: 2, deduplicated: 1 })
  expect(em.execute.mock.calls[0][0]).toContain('target.group_id = source.group_id')
  expect(em.execute.mock.calls[0][1]).toEqual(['tenant', 'org', 'source', 'org', 'target'])
  expect(em.nativeUpdate).toHaveBeenCalledWith(expect.anything(), { tenantId: 'tenant', $or: [{ organizationId: 'org' }, { organizationId: null }], customerId: 'source' }, { customerId: 'target', updatedAt: expect.any(Date) })
  expect(em.execute.mock.invocationCallOrder[0]).toBeLessThan(em.nativeUpdate.mock.invocationCallOrder[0])
})
it('moves purchase approvals without counting them as memberships', async () => {
  const em = { execute: jest.fn().mockResolvedValue([]), nativeUpdate: jest.fn(async (entity: unknown) => (entity === CustomerPurchaseApproval ? 5 : 1)) }
  const input = { em, entityId: 'customers:customer_entity', sourceId: 'source', survivorId: 'target', tenantId: 'tenant', organizationId: 'org' } as unknown as EntityMergeParticipantInput
  await expect(mergeCustomerGroupMemberships(input)).resolves.toEqual({ moved: 1, deduplicated: 0 })
  expect(em.nativeUpdate).toHaveBeenCalledWith(CustomerPurchaseApproval, { tenantId: 'tenant', organizationId: 'org', customerId: 'source' }, { customerId: 'target', updatedAt: expect.any(Date) })
})
it.each([[0, []], [1, ['customer_groups.credit_account']]])('with %i live credit accounts on the retired customer reports blockers %j', async (count, codes) => {
  const em = { count: jest.fn().mockResolvedValue(count) }
  const input = { em, entityId: 'customers:customer_entity', sourceId: 'source', survivorId: 'target', tenantId: 'tenant', organizationId: 'org' } as unknown as EntityMergeParticipantInput
  const preflight = await preflightCustomerCreditAccounts(input)
  expect(preflight.blockers.map((finding) => finding.code)).toEqual(codes)
  expect(em.count).toHaveBeenCalledWith(CustomerCreditAccount, { tenantId: 'tenant', organizationId: 'org', customerId: 'source', deletedAt: null })
})
