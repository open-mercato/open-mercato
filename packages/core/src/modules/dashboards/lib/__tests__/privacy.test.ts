import type { EntityManager } from '@mikro-orm/postgresql'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { DashboardAttentionState, DashboardViewShare } from '../../data/entities'
import { createDashboardsPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'
const userId = '00000000-0000-4000-8000-000000000010'
const otherUserId = '00000000-0000-4000-8000-000000000011'

function createEntityManager(counts: { viewShares: number; attentionStates: number }) {
  const count = jest.fn(async (entity: unknown) =>
    entity === DashboardViewShare ? counts.viewShares : counts.attentionStates,
  )
  return { em: { count } as unknown as EntityManager, count }
}

describe('dashboardsPrivacyHandler', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('ignores subjects that are not staff users', async () => {
    const { em, count } = createEntityManager({ viewShares: 3, attentionStates: 2 })
    const handler = createDashboardsPrivacyHandler(em)
    const request = { scope: { tenantId }, subject: { kind: 'customers:person', id: userId }, lookup: {} }

    expect(await handler.countSubject!(request)).toEqual({ sections: [], files: 0 })
    expect(await handler.exportSubject(request)).toEqual({ sections: [] })
    expect(count).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('counts the shares a user owns or receives and their attention states inside the tenant', async () => {
    const { em, count } = createEntityManager({ viewShares: 2, attentionStates: 0 })
    const handler = createDashboardsPrivacyHandler(em)

    const result = await handler.countSubject!({
      scope: { tenantId, organizationId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    })

    expect(result).toEqual({ sections: [{ key: 'dashboard_view_shares', records: 2 }], files: 0 })
    expect(count).toHaveBeenCalledWith(DashboardViewShare, {
      tenantId,
      $and: [
        { $or: [{ ownerUserId: userId }, { recipientUserId: userId }] },
        { $or: [{ organizationId }, { organizationId: null }] },
      ],
    })
    expect(count).toHaveBeenCalledWith(DashboardAttentionState, {
      tenantId,
      userId,
      $and: [{ $or: [{ organizationId }, { organizationId: null }] }],
    })
  })

  it('exports both sections through the decryption helper with the tenant scope', async () => {
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === DashboardViewShare) {
        return [
          {
            id: 'share-1',
            organizationId,
            presetId: 'view-sales',
            ownerUserId: otherUserId,
            recipientUserId: userId,
            recipientRoleId: null,
            isDefault: true,
            hiddenAt: null,
            createdAt: new Date('2026-12-01T10:00:00.000Z'),
            updatedAt: null,
            deletedAt: null,
          },
        ]
      }
      return [
        {
          id: 'state-1',
          organizationId,
          ruleId: 'sales.orders.stalled',
          state: 'snoozed',
          snoozedUntil: new Date('2026-12-12T08:00:00.000Z'),
          countAtState: 4,
          createdAt: new Date('2026-12-02T10:00:00.000Z'),
          updatedAt: new Date('2026-12-03T10:00:00.000Z'),
        },
      ]
    })
    const { em } = createEntityManager({ viewShares: 0, attentionStates: 0 })
    const handler = createDashboardsPrivacyHandler(em)

    const result = await handler.exportSubject({
      scope: { tenantId },
      subject: { kind: 'auth:user', id: userId },
      lookup: {},
    })

    expect(result.sections).toEqual([
      {
        key: 'dashboard_view_shares',
        records: [
          {
            id: 'share-1',
            organizationId,
            presetId: 'view-sales',
            ownerUserId: otherUserId,
            recipientUserId: userId,
            recipientRoleId: null,
            isDefault: true,
            hiddenAt: null,
            createdAt: '2026-12-01T10:00:00.000Z',
            updatedAt: null,
            deletedAt: null,
          },
        ],
      },
      {
        key: 'dashboard_attention_states',
        records: [
          {
            id: 'state-1',
            organizationId,
            ruleId: 'sales.orders.stalled',
            state: 'snoozed',
            snoozedUntil: '2026-12-12T08:00:00.000Z',
            countAtState: 4,
            createdAt: '2026-12-02T10:00:00.000Z',
            updatedAt: '2026-12-03T10:00:00.000Z',
          },
        ],
      },
    ])
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      em,
      DashboardViewShare,
      { tenantId, $and: [{ $or: [{ ownerUserId: userId }, { recipientUserId: userId }] }] },
      undefined,
      { tenantId, organizationId: undefined },
    )
  })
})
