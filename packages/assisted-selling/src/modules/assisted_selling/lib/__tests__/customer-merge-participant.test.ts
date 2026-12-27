import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { AssistedSellingThread } from '../../data/entities'
import { mergeAssistedSellingThreads, previewAssistedSellingThreads } from '../customer-merge-participant'

const scope = { tenantId: 'tenant', organizationId: 'org' }

it('counts and moves only threads of the source customer in scope', async () => {
  const em = { count: jest.fn(async (_entity: unknown, where: { customerId: string }) => (where.customerId === 'source' ? 2 : 1)), nativeUpdate: jest.fn(async () => 2) }
  const input = { em, entityId: 'customers:customer_entity', sourceId: 'source', survivorId: 'target', ...scope } as unknown as EntityMergeParticipantInput
  await expect(previewAssistedSellingThreads(input)).resolves.toMatchObject({ sourceCount: 2, survivorCount: 1, overlapCount: 0 })
  await expect(mergeAssistedSellingThreads(input)).resolves.toEqual({ moved: 2, deduplicated: 0 })
  expect(em.nativeUpdate).toHaveBeenCalledWith(AssistedSellingThread, { ...scope, customerId: 'source' }, { customerId: 'target', updatedAt: expect.any(Date) })
})
