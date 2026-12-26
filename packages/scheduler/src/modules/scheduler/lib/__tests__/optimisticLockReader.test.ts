import { readScheduledJobOptimisticLockUpdatedAt as readVersion } from '../optimisticLockReader'

const input = { resourceKind: 'scheduler.job', resourceId: 'schedule', tenantId: 'tenant', organizationId: 'selected' }

describe('scheduler optimistic locking', () => {
  it('includes system, tenant and selected organization rows in the version query', async () => {
    const updatedAt = new Date('2026-01-02T03:04:05.000Z')
    const findOne = jest.fn().mockResolvedValue({ updatedAt })
    await expect(readVersion({ findOne } as never, input)).resolves.toBe(updatedAt.toISOString())
    expect(findOne.mock.calls[0][1]).toEqual({
      id: 'schedule', deletedAt: null,
      $or: [
        { scopeType: 'system', tenantId: null, organizationId: null },
        { scopeType: 'tenant', tenantId: 'tenant', organizationId: null },
        { scopeType: 'organization', tenantId: 'tenant', organizationId: 'selected' },
      ],
    })
  })

  it('keeps the tenant filter when reading without an organization selection', async () => {
    const findOne = jest.fn().mockResolvedValue(null)
    await expect(readVersion({ findOne } as never, { ...input, organizationId: null })).resolves.toBeNull()
    expect(findOne.mock.calls[0][1].$or[2]).toEqual({
      scopeType: 'organization', tenantId: 'tenant', organizationId: { $ne: null },
    })
  })
})
