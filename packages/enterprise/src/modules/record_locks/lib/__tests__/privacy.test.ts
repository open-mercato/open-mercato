import type { EntityManager } from '@mikro-orm/postgresql'
import { createRecordLocksPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const mockedFind = findWithDecryption as jest.Mock

function createMockEm() {
  const nativeDelete = jest.fn(async () => 1)
  const tx = { nativeDelete } as unknown as EntityManager
  const em = {
    nativeDelete,
    fork: jest.fn(() => ({
      transactional: jest.fn(async (fn: (txEm: EntityManager) => Promise<unknown>) => fn(tx)),
    })),
  } as unknown as EntityManager
  return { em, nativeDelete }
}

describe('record_locks privacy handler', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('deletes own locks and retains multi-user conflicts as other_party', async () => {
    const { em, nativeDelete } = createMockEm()
    mockedFind
      .mockResolvedValueOnce([{ id: 'lock-1', organizationId: 'org-1', resourceKind: 'customers.person', resourceId: 'p1', strategy: 'optimistic', status: 'active', lockedByIp: '127.0.0.1', lockedAt: new Date(), expiresAt: new Date(), releasedAt: null }])
      .mockResolvedValueOnce([
        { id: 'c-other', organizationId: 'org-1', conflictActorUserId: 'u1', incomingActorUserId: 'u2', resourceKind: 'customers.person', resourceId: 'p1', status: 'pending', resolution: null, createdAt: new Date(), resolvedAt: null },
      ])

    const handler = createRecordLocksPrivacyHandler(em)
    const strictPreview = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'auth:user', id: 'u1' }, lookup: {} },
      { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: false },
    )
    expect(strictPreview.blockers).toEqual([
      expect.objectContaining({ table: 'record_lock_conflicts', reason: 'other_party', canFallbackAnonymize: true }),
    ])

    mockedFind
      .mockResolvedValueOnce([{ id: 'lock-1', organizationId: 'org-1' }])
      .mockResolvedValueOnce([{ id: 'c-other', organizationId: 'org-1', conflictActorUserId: 'u1', incomingActorUserId: 'u2' }])
    const anonymized = await handler.eraseSubject!(
      { scope: { tenantId: 't1' }, subject: { kind: 'auth:user', id: 'u1' }, lookup: {} },
      { dryRun: false, mode: 'anonymize' },
    )
    expect(anonymized.deleted).toBe(1)
    expect(anonymized.retained).toEqual([
      expect.objectContaining({ table: 'record_lock_conflicts', reason: 'other_party', count: 1 }),
    ])
    expect(nativeDelete).toHaveBeenCalledTimes(1)
  })
})
