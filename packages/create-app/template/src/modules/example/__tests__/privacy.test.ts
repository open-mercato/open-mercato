import type { EntityManager } from '@mikro-orm/postgresql'
import { createExamplePrivacyHandler } from '../lib/privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const mockedFind = findWithDecryption as jest.Mock

describe('example module privacy handler', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('exports and erases customer priority rows for customers:person', async () => {
    const nativeDelete = jest.fn(async () => 1)
    const tx = { nativeDelete } as unknown as EntityManager
    const em = {
      fork: jest.fn(() => ({
        transactional: jest.fn(async (fn: (txEm: EntityManager) => Promise<unknown>) => fn(tx)),
      })),
    } as unknown as EntityManager

    const row = {
      id: 'prio-1',
      customerId: 'person-1',
      priority: 'high',
      organizationId: 'org-1',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-02T00:00:00Z'),
    }
    mockedFind.mockResolvedValue([row])

    const handler = createExamplePrivacyHandler(em)
    const exported = await handler.exportSubject({
      scope: { tenantId: 't1', organizationId: 'org-1' },
      subject: { kind: 'customers:person', id: 'person-1' },
      lookup: {},
    })
    expect(exported.sections).toHaveLength(1)
    expect(exported.sections[0]?.key).toBe('example_customer_priorities')

    const preview = await handler.eraseSubject!(
      { scope: { tenantId: 't1', organizationId: 'org-1' }, subject: { kind: 'customers:person', id: 'person-1' }, lookup: {} },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(preview.deleted).toBe(1)
    expect(nativeDelete).not.toHaveBeenCalled()

    const applied = await handler.eraseSubject!(
      { scope: { tenantId: 't1', organizationId: 'org-1' }, subject: { kind: 'customers:person', id: 'person-1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(applied.deleted).toBe(1)
    expect(nativeDelete).toHaveBeenCalledTimes(1)
  })
})
