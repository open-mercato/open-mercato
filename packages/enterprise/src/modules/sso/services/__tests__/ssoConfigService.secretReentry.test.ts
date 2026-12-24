import type { EntityManager } from '@mikro-orm/postgresql'
import { createContainer } from 'awilix'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { SsoConfig } from '../../data/entities'
import { emitSsoEvent } from '../../events'
import type { SsoProviderRegistry } from '../../lib/registry'
import { SsoConfigError, SsoConfigService, type SsoAdminScope } from '../ssoConfigService'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'

jest.mock('../../events', () => ({ emitSsoEvent: jest.fn().mockResolvedValue(undefined) }))

const scope: SsoAdminScope = {
  actorUserId: 'config-editor',
  isSuperAdmin: false,
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

function createFixture(overrides: Partial<SsoConfig> = {}) {
  const config = Object.assign(new SsoConfig(), {
    id: 'config-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    name: 'Corporate IdP',
    protocol: 'oidc',
    issuer: 'https://idp.example.com/realms/acme',
    clientId: 'client-original',
    clientSecretEnc: 'enc:original-secret',
    allowedDomains: ['example.com'],
    jitEnabled: true,
    autoLinkByEmail: true,
    appRoleMappings: {},
    authorizationUserId: 'previous-editor',
    ...overrides,
  })
  const em = {
    findOne: jest.fn().mockResolvedValue(config),
    flush: jest.fn().mockResolvedValue(undefined),
    count: jest.fn().mockResolvedValue(0),
    transactional: jest.fn(),
  }
  em.transactional.mockImplementation(async (callback: (transaction: EntityManager) => Promise<unknown>) =>
    callback(em as unknown as EntityManager),
  )
  const authorization = { assertConfiguration: jest.fn().mockResolvedValue('tenant-1') }
  const encryption = {
    encryptEntityPayload: jest.fn().mockImplementation(async (_entity: string, payload: Record<string, unknown>) => ({
      clientSecretEnc: `enc:${String(payload.clientSecretEnc)}`,
    })),
  }
  const service = new SsoConfigService(
    em as unknown as EntityManager,
    encryption as unknown as TenantDataEncryptionService,
    { resolve: jest.fn() } as unknown as SsoProviderRegistry,
    authorization as unknown as SsoAuthorizationService,
  )
  return { config, em, authorization, encryption, service }
}

describe('SsoConfigService.update client secret re-entry protection', () => {
  beforeEach(() => {
    jest.mocked(emitSsoEvent).mockClear()
  })

  it('rejects changing issuer without a new clientSecret with 422 and changes nothing', async () => {
    const { config, em, encryption, service } = createFixture()
    const snapshot = { ...config }

    await expect(
      service.update(scope, config.id, {
        name: 'Hijacked IdP',
        issuer: 'https://idp.attacker.example',
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      translationKey: 'sso.errors.clientSecretRequiredOnIdentityChange',
    })

    expect(config).toEqual(snapshot)
    expect(encryption.encryptEntityPayload).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(emitSsoEvent).not.toHaveBeenCalled()
  })

  it('rejects changing clientId without a new clientSecret with 422 and changes nothing', async () => {
    const { config, em, encryption, service } = createFixture()
    const snapshot = { ...config }

    await expect(
      service.update(scope, config.id, {
        clientId: 'client-other',
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      translationKey: 'sso.errors.clientSecretRequiredOnIdentityChange',
    })

    expect(config).toEqual(snapshot)
    expect(encryption.encryptEntityPayload).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(emitSsoEvent).not.toHaveBeenCalled()
  })

  it('rejects changing issuer with a whitespace-only clientSecret with 422', async () => {
    const { config, em, encryption, service } = createFixture()
    const snapshot = { ...config }

    await expect(
      service.update(scope, config.id, {
        issuer: 'https://idp.attacker.example',
        clientSecret: '   ',
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      translationKey: 'sso.errors.clientSecretRequiredOnIdentityChange',
    })

    expect(config).toEqual(snapshot)
    expect(encryption.encryptEntityPayload).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('allows changing issuer when a new non-empty clientSecret is provided', async () => {
    const { config, em, encryption, service } = createFixture()

    const updated = await service.update(scope, config.id, {
      issuer: 'https://idp.new-provider.example',
      clientSecret: 'fresh-secret-value',
    })

    expect(updated.issuer).toBe('https://idp.new-provider.example')
    expect(updated.hasClientSecret).toBe(true)
    expect(config.clientSecretEnc).toBe('enc:fresh-secret-value')
    expect(encryption.encryptEntityPayload).toHaveBeenCalledWith(
      'SsoConfig',
      { clientSecretEnc: 'fresh-secret-value' },
      config.tenantId,
      config.organizationId,
    )
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(emitSsoEvent).toHaveBeenCalledWith(
      'sso.config.updated',
      expect.objectContaining({ id: config.id }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('allows changing clientId when a new non-empty clientSecret is provided', async () => {
    const { config, em, encryption, service } = createFixture()

    const updated = await service.update(scope, config.id, {
      clientId: 'client-rotated',
      clientSecret: 'rotated-secret',
    })

    expect(updated.clientId).toBe('client-rotated')
    expect(config.clientSecretEnc).toBe('enc:rotated-secret')
    expect(encryption.encryptEntityPayload).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('preserves the stored secret on unrelated edits without clientSecret', async () => {
    const { config, em, encryption, service } = createFixture()

    const updated = await service.update(scope, config.id, {
      name: 'Renamed IdP',
      issuer: 'https://IDP.EXAMPLE.COM:443/realms/acme/',
      clientId: ' client-original ',
      autoLinkByEmail: false,
    })

    expect(updated.name).toBe('Renamed IdP')
    expect(updated.autoLinkByEmail).toBe(false)
    expect(updated.hasClientSecret).toBe(true)
    expect(config.issuer).toBe('https://idp.example.com/realms/acme')
    expect(config.clientId).toBe('client-original')
    expect(config.clientSecretEnc).toBe('enc:original-secret')
    expect(encryption.encryptEntityPayload).not.toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('allows changing issuer or clientId without clientSecret when no secret is stored', async () => {
    const { config, em, encryption, service } = createFixture({ clientSecretEnc: null })

    const updated = await service.update(scope, config.id, {
      issuer: 'https://idp.next.example',
      clientId: 'client-next',
    })

    expect(updated.issuer).toBe('https://idp.next.example')
    expect(updated.clientId).toBe('client-next')
    expect(updated.hasClientSecret).toBe(false)
    expect(encryption.encryptEntityPayload).not.toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('rejects a whitespace-only clientSecret even when issuer and clientId are unchanged', async () => {
    const { config, em, encryption, service } = createFixture()

    await expect(
      service.update(scope, config.id, {
        name: 'Renamed',
        clientSecret: '   ',
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      translationKey: 'sso.errors.clientSecretEmpty',
    })

    expect(config.clientSecretEnc).toBe('enc:original-secret')
    expect(encryption.encryptEntityPayload).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('still surfaces 409 optimistic lock conflict before 422 secret check on stale writes', async () => {
    const { config, em, service } = createFixture()
    const stale = new Date(config.updatedAt.getTime() - 1000).toISOString()

    await expect(
      service.update(
        scope,
        config.id,
        { issuer: 'https://idp.attacker.example' },
        {
          container: createContainer(),
          request: new Request('http://localhost/api/sso/config/config-1', {
            headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: stale },
          }),
        },
      ),
    ).rejects.toMatchObject({ status: 409 })

    expect(em.flush).not.toHaveBeenCalled()
    expect(SsoConfigError).toBeDefined()
  })
})
