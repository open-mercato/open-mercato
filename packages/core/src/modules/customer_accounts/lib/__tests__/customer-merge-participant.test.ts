import { preflightCustomerPortalUsers, mergeCustomerPortalUsers } from '../customer-merge-participant'
import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'

function setup(counts: number[]) {
  const em = { count: jest.fn(), execute: jest.fn().mockResolvedValue([{ id: 'moved' }]) }
  counts.forEach((count) => em.count.mockResolvedValueOnce(count))
  const input = { em, entityId: 'customers:customer_entity', sourceId: 'source', survivorId: 'survivor', tenantId: 'tenant', organizationId: 'org' } as unknown as EntityMergeParticipantInput
  return { em, input }
}

describe('portal customer merge', () => {
  it('blocks accounts and pending invitations on both sides without exposing account details', async () => {
    const { input, em } = setup([1, 0, 0, 1])
    const result = await preflightCustomerPortalUsers(input)
    expect(result.blockers).toEqual([{ participantId: 'customer_accounts.portal-users', code: 'customer_accounts.both_linked', label: 'customer_accounts.customerMerge.bothLinked' }])
    expect(em.count.mock.calls.every(([, where]) => where.tenantId === 'tenant' && where.organizationId === 'org')).toBe(true)
    expect(em.count.mock.calls[1][1]).toMatchObject({ acceptedAt: null, cancelledAt: null, expiresAt: { $gt: expect.any(Date) } })
  })

  it('requires explicit consent before transferring source-only access', async () => {
    const { input, em } = setup([1, 0, 0, 0])
    await expect(mergeCustomerPortalUsers(input)).rejects.toMatchObject({ status: 422 })
    expect(em.execute).not.toHaveBeenCalled()
  })

  it('retargets both CRM references in each own table after consent', async () => {
    const { input, em } = setup([1, 0, 0, 0])
    input.decisionContext = { leftId: 'survivor', rightId: 'source', choices: {}, confirmations: ['customer_accounts.portal_transfer'] }
    await expect(mergeCustomerPortalUsers(input)).resolves.toEqual({ moved: 2, deduplicated: 0 })
    expect(em.execute).toHaveBeenCalledTimes(2)
    expect(em.execute.mock.calls[0][0]).toContain('person_entity_id = case')
    expect(em.execute.mock.calls[1][0]).not.toContain('updated_at')
  })

  it('moves only the rows the preview counts: live users and pending invitations', async () => {
    const { input, em } = setup([1, 0, 0, 0])
    input.decisionContext = { leftId: 'survivor', rightId: 'source', choices: {}, confirmations: ['customer_accounts.portal_transfer'] }
    await mergeCustomerPortalUsers(input)
    expect(em.execute.mock.calls[0][0]).toContain('deleted_at is null')
    expect(em.execute.mock.calls[1][0]).toContain('accepted_at is null and cancelled_at is null and expires_at > now()')
  })
})
