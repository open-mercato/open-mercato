import { IsolationLevel } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User, Session } from '@open-mercato/core/modules/auth/data/entities'
import { lockAuthorizationUserRows } from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { isUserEffectivelySuperAdmin } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { AuthSessionRejectedError, capturePasswordSessionProof } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { SsoConfig, SsoUserDeactivation } from '../../data/entities'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'
import { SsoAuthService } from '../ssoAuthService'

jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({ lockAuthorizationUserRows: jest.fn() }))
jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({ isUserEffectivelySuperAdmin: jest.fn(async () => false) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const user = { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' } as User
const expiresAt = new Date(Date.now() + 60_000)

function fixture(markerConfigId: string | null = null, userExists = true, tenantActive = true) {
  let locked = false
  const config = {
    id: 'config-2', tenantId: 'tenant-1', organizationId: 'org-1',
    updatedAt: new Date('2026-11-15T00:00:00.000Z'),
  } as SsoConfig
  const authorization = {
    assertAccountInSnapshot: jest.fn(async () => 'tenant-1'),
    assertAccount: jest.fn(async () => {
      locked = true
      return 'tenant-1'
    }),
  }
  const managedUser = { ...user } as User
  const txEm = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'session-1', ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  txEm.persist.mockReturnValue(txEm)
  const runTransaction = async (callback: (transaction: EntityManager) => Promise<unknown>) =>
    callback(txEm as unknown as EntityManager)
  const snapshot = { transactional: jest.fn(runTransaction) }
  const em = { transactional: jest.fn(runTransaction), fork: jest.fn(() => snapshot) }
  jest.mocked(lockAuthorizationUserRows).mockImplementation(async () => { locked = true })
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
    if (entity === SsoConfig) return config
    if (!locked) throw new Error('[internal] Eligibility must be read after the parent lock')
    if (entity === User) return userExists ? managedUser : null
    if (entity === Tenant) return tenantActive ? { id: user.tenantId } as Tenant : null
    if (entity === SsoUserDeactivation) {
      const filters = where as Record<string, unknown>
      return markerConfigId && filters.tenantId === user.tenantId
        && (!filters.ssoConfigId || filters.ssoConfigId === markerConfigId)
        ? { id: 'marker-1', ssoConfigId: markerConfigId } as SsoUserDeactivation : null
    }
    return null
  })
  return {
    em, txEm, managedUser, config, authorization, snapshot,
    service: new SsoAuthService(em as unknown as EntityManager, authorization as unknown as SsoAuthorizationService),
  }
}

describe('atomic SSO-aware session issuance', () => {
  beforeEach(() => {
    jest.mocked(lockAuthorizationUserRows).mockReset()
    jest.mocked(findOneWithDecryption).mockReset()
    jest.mocked(isUserEffectivelySuperAdmin).mockReset().mockResolvedValue(false)
  })

  it('holds the shared user lock while checking eligibility and inserting through the transaction manager', async () => {
    const { service, em, txEm, managedUser } = fixture()
    const result = await service.createSession(user, expiresAt)

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(lockAuthorizationUserRows).toHaveBeenCalledWith(txEm, ['user-1'])
    expect(findOneWithDecryption).toHaveBeenCalledWith(txEm, User,
      { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      { refresh: true }, { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(findOneWithDecryption).toHaveBeenCalledWith(txEm, Tenant,
      { id: 'tenant-1', isActive: true, deletedAt: null }, { fields: ['id'], refresh: true })
    expect(txEm.create).toHaveBeenCalledWith(Session, expect.objectContaining({ user: managedUser, expiresAt }))
    expect(txEm.persist).toHaveBeenCalledWith(result.session)
    expect(txEm.flush).toHaveBeenCalledTimes(1)
    expect(result.token).toBeTruthy()
  })

  it('preserves tenant denial inside the SSO session transaction', async () => {
    const { service, txEm } = fixture(null, true, false)

    await expect(service.createSession(user, expiresAt)).rejects.toThrow('[internal] Tenant is not available for authentication')
    expect(txEm.create).not.toHaveBeenCalled()
    expect(txEm.persist).not.toHaveBeenCalled()
  })

  it('denies deactivation observed at final issuance without inserting a session', async () => {
    const { service, txEm } = fixture('config-1')

    await expect(service.createSession(user, expiresAt)).rejects.toBeInstanceOf(AuthSessionRejectedError)
    expect(txEm.create).not.toHaveBeenCalled()
  })

  it('rejects changed password credentials during SSO-aware password session issuance', async () => {
    const { service, txEm, managedUser } = fixture()
    const verifiedUser = { ...user, email: 'user@example.com', passwordHash: 'verified-hash' }
    managedUser.email = verifiedUser.email
    managedUser.passwordHash = 'updated-hash'

    await expect(service.createSession(verifiedUser, expiresAt, capturePasswordSessionProof(verifiedUser)))
      .rejects.toBeInstanceOf(AuthSessionRejectedError)
    expect(lockAuthorizationUserRows).toHaveBeenCalledWith(txEm, [user.id])
    expect(txEm.create).not.toHaveBeenCalled()
  })

  it('preserves SSO configuration scope independently of the password policy', async () => {
    const { service, txEm, config } = fixture('config-1')

    await expect(service.createSession(user, expiresAt, {
      tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: 'config-2', configUpdatedAt: config.updatedAt.getTime(),
    })).resolves.toHaveProperty('session.id', 'session-1')
    expect(txEm.create).toHaveBeenCalledTimes(1)
  })

  it('does not issue a session for a user removed before the parent lock was acquired', async () => {
    const { service, txEm } = fixture(null, false)

    await expect(service.createSession(user, expiresAt)).rejects.toBeInstanceOf(AuthSessionRejectedError)
    expect(txEm.create).not.toHaveBeenCalled()
  })

  it('checks current account authority in the session transaction after locking the config', async () => {
    const { service, txEm, config, authorization } = fixture()

    const { session } = await service.createSession(user, expiresAt, {
      tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: config.id,
      configUpdatedAt: config.updatedAt.getTime(),
    })

    expect(session.ssoProvenance).toEqual({
      configId: config.id, configUpdatedAt: config.updatedAt.getTime(),
    })
    expect(authorization.assertAccount).toHaveBeenCalledWith(txEm, config, user)
    expect(jest.mocked(findOneWithDecryption).mock.invocationCallOrder[0]).toBeLessThan(
      authorization.assertAccount.mock.invocationCallOrder[0],
    )
    expect(authorization.assertAccount.mock.invocationCallOrder[0]).toBeLessThan(txEm.create.mock.invocationCallOrder[0])
    expect(lockAuthorizationUserRows).not.toHaveBeenCalled()
  })

  it.each(['target promoted after linking', 'config author demoted after linking'])(
    'refuses a fresh session when %s', async () => {
      const { service, txEm, config, authorization } = fixture()
      const denial = new Error('[internal] Authority ceiling exceeded')
      authorization.assertAccount.mockRejectedValueOnce(denial)

      await expect(service.createSession(user, expiresAt, {
        tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: config.id,
        configUpdatedAt: config.updatedAt.getTime(),
      })).rejects.toBe(denial)

      expect(txEm.create).not.toHaveBeenCalled()
      expect(txEm.persist).not.toHaveBeenCalled()
    },
  )

  it('denies a previously issued session when the configuration author loses authority', async () => {
    const { service, config, authorization, snapshot, txEm } = fixture()
    const { session } = await service.createSession(user, expiresAt, {
      tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: config.id,
      configUpdatedAt: config.updatedAt.getTime(),
    })

    await expect(service.isSessionEligible(session, user)).resolves.toBe(true)
    expect(snapshot.transactional).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true,
    })
    expect(findOneWithDecryption).toHaveBeenCalledWith(txEm, SsoConfig,
      { id: config.id, organizationId: user.organizationId, isActive: true, deletedAt: null },
      { refresh: true }, { tenantId: user.tenantId, organizationId: user.organizationId })
    expect(authorization.assertAccountInSnapshot).toHaveBeenCalledWith(txEm, config, user)
    expect(authorization.assertAccount).toHaveBeenCalledTimes(1)
    authorization.assertAccountInSnapshot.mockRejectedValue(forbidden())
    await expect(service.isSessionEligible(session, user)).resolves.toBe(false)
  })

  it('rejects a previously issued session after the issuing configuration changes', async () => {
    const { service, config } = fixture()
    const { session } = await service.createSession(user, expiresAt, {
      tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: config.id,
      configUpdatedAt: config.updatedAt.getTime(),
    })

    config.updatedAt = new Date(config.updatedAt.getTime() + 1)
    await expect(service.isSessionEligible(session, user)).resolves.toBe(false)
  })

  it('rejects a configuration edited after its provider verified the assertion', async () => {
    const { service, txEm, config, authorization } = fixture()

    await expect(service.createSession(user, expiresAt, {
      tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: config.id,
      configUpdatedAt: config.updatedAt.getTime() - 1,
    })).rejects.toBeInstanceOf(AuthSessionRejectedError)

    expect(authorization.assertAccount).not.toHaveBeenCalled()
    expect(txEm.create).not.toHaveBeenCalled()
  })

  it('requires a provider configuration version for SSO session issuance', async () => {
    const { service, txEm, config } = fixture()

    await expect(service.createSession(user, expiresAt, {
      tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: config.id,
    })).rejects.toBeInstanceOf(AuthSessionRejectedError)

    expect(txEm.create).not.toHaveBeenCalled()
  })

  it('fails closed when an SSO session has no authorization service', async () => {
    const { em, txEm, config } = fixture()
    const service = new SsoAuthService(em as unknown as EntityManager)

    await expect(service.createSession(user, expiresAt, {
      tenantId: 'tenant-1', organizationId: 'org-1', ssoConfigId: config.id,
      configUpdatedAt: config.updatedAt.getTime(),
    })).rejects.toThrow('[internal] SSO authorization service is unavailable')

    expect(txEm.create).not.toHaveBeenCalled()
  })

  it('refuses a scope outside the organization tenant resolved by authorization', async () => {
    const { service, txEm, config } = fixture()

    await expect(service.createSession(user, expiresAt, {
      tenantId: 'other-tenant', organizationId: 'org-1', ssoConfigId: config.id,
      configUpdatedAt: config.updatedAt.getTime(),
    })).rejects.toBeInstanceOf(AuthSessionRejectedError)

    expect(txEm.create).not.toHaveBeenCalled()
  })

  describe('login_token proof', () => {
    it('issues a session for an eligible human staff user with login_token proof', async () => {
      const { service, txEm, managedUser } = fixture()
      managedUser.isConfirmed = true
      managedUser.kind = 'human'

      const result = await service.createSession(user, expiresAt, { kind: 'login_token', disallowSuperAdmin: true })

      expect(result.session.id).toBe('session-1')
      expect(isUserEffectivelySuperAdmin).toHaveBeenCalledWith(txEm, 'user-1')
      expect(txEm.create).toHaveBeenCalledTimes(1)
    })

    it('rejects unconfirmed or non-human users under login_token proof', async () => {
      const { service, txEm, managedUser } = fixture()
      managedUser.isConfirmed = false

      await expect(service.createSession(user, expiresAt, { kind: 'login_token' }))
        .rejects.toBeInstanceOf(AuthSessionRejectedError)
      expect(txEm.create).not.toHaveBeenCalled()

      managedUser.isConfirmed = true
      managedUser.kind = 'agent'
      await expect(service.createSession(user, expiresAt, { kind: 'login_token' }))
        .rejects.toBeInstanceOf(AuthSessionRejectedError)
      expect(txEm.create).not.toHaveBeenCalled()
    })

    it('rejects super-admin targets by default under login_token proof', async () => {
      const { service, txEm, managedUser } = fixture()
      managedUser.isConfirmed = true
      jest.mocked(isUserEffectivelySuperAdmin).mockResolvedValueOnce(true)

      await expect(service.createSession(user, expiresAt, { kind: 'login_token' }))
        .rejects.toBeInstanceOf(AuthSessionRejectedError)
      expect(txEm.create).not.toHaveBeenCalled()
    })

    it('rejects SSO-deactivated users under login_token proof', async () => {
      const { service, txEm, managedUser } = fixture('config-1')
      managedUser.isConfirmed = true

      await expect(service.createSession(user, expiresAt, { kind: 'login_token' }))
        .rejects.toBeInstanceOf(AuthSessionRejectedError)
      expect(txEm.create).not.toHaveBeenCalled()
    })
  })
})
