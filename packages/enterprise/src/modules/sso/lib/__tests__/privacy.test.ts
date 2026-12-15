import type { EntityManager } from '@mikro-orm/postgresql'
import { createSsoPrivacyHandler } from '../privacy'
import handleSsoUserDeleted from '../../subscribers/user-deleted-cleanup'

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

describe('sso privacy handler & subscriber', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('exports and erases SSO identities, role grants, deactivations, and SCIM log entries', async () => {
    const { em, nativeDelete } = createMockEm()
    const setupRows = () => {
      mockedFind
        .mockResolvedValueOnce([
          {
            id: 'ident-1',
            ssoConfigId: 'cfg-1',
            organizationId: 'org-1',
            idpSubject: 'sub-1',
            idpEmail: 'alice@example.com',
            idpName: 'Alice',
            idpGroups: ['eng'],
            externalId: 'ext-1',
            provisioningMethod: 'scim',
            firstLoginAt: null,
            lastLoginAt: null,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ])
        .mockResolvedValueOnce([{ id: 'grant-1', ssoConfigId: 'cfg-1', roleId: 'role-1', organizationId: 'org-1', createdAt: new Date() }])
        .mockResolvedValueOnce([{ id: 'deact-1', ssoConfigId: 'cfg-1', organizationId: 'org-1', deactivatedAt: new Date(), reactivatedAt: null, createdAt: new Date() }])
        .mockResolvedValueOnce([{ id: 'scim-1', organizationId: 'org-1' }])
    }

    const handler = createSsoPrivacyHandler(em)
    setupRows()
    const exported = await handler.exportSubject({
      scope: { tenantId: 't1', organizationId: 'org-1' },
      subject: { kind: 'auth:user', id: 'u1' },
      lookup: {},
    })
    expect(exported.sections.map((s) => s.key)).toEqual(['sso_identities', 'sso_role_grants', 'sso_user_deactivations'])

    setupRows()
    const result = await handler.eraseSubject!(
      { scope: { tenantId: 't1', organizationId: 'org-1' }, subject: { kind: 'auth:user', id: 'u1' }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )
    expect(result.deleted).toBe(4)
    expect(nativeDelete).toHaveBeenCalledTimes(4)
  })

  it('handles canonical id in auth.user.deleted subscriber and ignores missing tenantId', async () => {
    const { em, nativeDelete } = createMockEm()
    await handleSsoUserDeleted({ id: 'u1' }, { resolve: () => em })
    expect(nativeDelete).not.toHaveBeenCalled()

    mockedFind
      .mockResolvedValueOnce([{ id: 'ident-1', ssoConfigId: 'cfg-1', externalId: null }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
    await handleSsoUserDeleted({ id: 'u1', tenantId: 't1', organizationId: 'org-1' }, { resolve: () => em })
    expect(nativeDelete).toHaveBeenCalledTimes(1)
  })
})
