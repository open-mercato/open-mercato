import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { SsoConfig } from '../../data/entities'
import { emitSsoEvent } from '../../events'
import { releaseDomainProofs } from '../../lib/domain-proofs'
import type { SsoProviderRegistry } from '../../lib/registry'
import { SsoConfigService, type SsoAdminScope } from '../ssoConfigService'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'

jest.mock('../../events', () => ({ emitSsoEvent: jest.fn().mockResolvedValue(undefined) }))

jest.mock('../../lib/domain-proofs', () => ({
  ...jest.requireActual('../../lib/domain-proofs'),
  releaseDomainProofs: jest.fn(),
}))

const scope: SsoAdminScope = {
  actorUserId: 'config-editor', isSuperAdmin: false, tenantId: 'tenant-1', organizationId: 'org-1',
}

function fixture() {
  const config = Object.assign(new SsoConfig(), {
    id: 'config-1', tenantId: 'tenant-1', organizationId: 'org-1', protocol: 'oidc', isActive: false,
    allowedDomains: ['example.com'], deletedAt: null,
  })
  const transaction = {
    findOne: jest.fn().mockResolvedValue(config),
    flush: jest.fn().mockResolvedValue(undefined),
    execute: jest.fn().mockResolvedValue([]),
  }
  const em = {
    findOne: jest.fn().mockResolvedValue(config),
    flush: jest.fn().mockResolvedValue(undefined),
    transactional: jest.fn(async (callback: (tx: EntityManager) => Promise<unknown>) => callback(transaction as unknown as EntityManager)),
  }
  const service = new SsoConfigService(
    em as unknown as EntityManager,
    {} as TenantDataEncryptionService,
    {} as SsoProviderRegistry,
    {} as SsoAuthorizationService,
  )
  return { config, em, transaction, service }
}

describe('SsoConfigService.delete', () => {
  beforeEach(() => {
    jest.mocked(emitSsoEvent).mockClear()
    jest.mocked(releaseDomainProofs).mockReset()
  })

  it('soft-deletes the configuration and releases its domain claims in one transaction', async () => {
    const { service, em, transaction, config } = fixture()
    jest.mocked(releaseDomainProofs).mockResolvedValue(1 as never)

    await service.delete(scope, 'config-1')

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.flush).not.toHaveBeenCalled()
    expect(transaction.flush).toHaveBeenCalled()
    expect(config.deletedAt).toBeInstanceOf(Date)
    expect(releaseDomainProofs).toHaveBeenCalledWith(transaction, expect.objectContaining({ ssoConfigId: 'config-1', reason: 'config_deleted' }))
<<<<<<< HEAD
    const lockedKeys = transaction.getConnection().execute.mock.calls.map((call: unknown[]) => (call[1] as string[])[0])
    expect(lockedKeys).toEqual(['sso:sso_config:config-1', 'sso:allowed_domain:example.com'])
    expect(emitSsoEvent).toHaveBeenCalledWith('sso.config.deleted', expect.objectContaining({ id: 'config-1' }))
=======
    const lockQuery = 'select pg_advisory_xact_lock(hashtext(?::text))'
    expect(transaction.execute).toHaveBeenNthCalledWith(1, lockQuery, ['sso:sso_config:config-1'])
    expect(transaction.execute).toHaveBeenNthCalledWith(2, lockQuery, ['sso:allowed_domain:example.com'])
    expect(transaction.execute.mock.invocationCallOrder[1]).toBeLessThan(transaction.flush.mock.invocationCallOrder[0])
    const eventScope = { tenantId: config.tenantId, organizationId: config.organizationId }
    expect(emitSsoEvent).toHaveBeenCalledWith('sso.config.deleted', { id: 'config-1', ...eventScope }, eventScope)
>>>>>>> 1cbb1c03ed (fix(security): consolidate proxy framing and SSO transaction locks (#12854))
  })

  it('fails the whole delete when the claim release fails, so no deleted config keeps a claim', async () => {
    const { service } = fixture()
    jest.mocked(releaseDomainProofs).mockRejectedValue(new Error('[internal] connection lost'))

    await expect(service.delete(scope, 'config-1')).rejects.toThrow('connection lost')
    expect(emitSsoEvent).not.toHaveBeenCalled()
  })

  it('refuses to delete an active configuration before touching its claims', async () => {
    const { service, config } = fixture()
    config.isActive = true

    await expect(service.delete(scope, 'config-1')).rejects.toMatchObject({ statusCode: 400 })
    expect(releaseDomainProofs).not.toHaveBeenCalled()
    expect(config.deletedAt).toBeNull()
  })
})
