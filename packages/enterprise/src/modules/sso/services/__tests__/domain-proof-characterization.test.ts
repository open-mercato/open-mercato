import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { SsoConfig } from '../../data/entities'
import type { SsoProviderRegistry } from '../../lib/registry'
import { SsoConfigError, SsoConfigService, type SsoAdminScope } from '../ssoConfigService'
import type { SsoAuthorizationService } from '../ssoAuthorizationService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

function makeConfig(overrides: Partial<SsoConfig> = {}): SsoConfig {
  return {
    id: randomUUID(),
    tenantId: randomUUID(),
    organizationId: randomUUID(),
    name: 'Northwind SSO',
    protocol: 'oidc',
    issuer: 'https://accounts.google.com',
    clientId: 'client-1',
    clientSecretEnc: 'encrypted-secret',
    allowedDomains: ['northwind.example'],
    jitEnabled: true,
    autoLinkByEmail: true,
    isActive: false,
    ssoRequired: false,
    appRoleMappings: {},
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  } as SsoConfig
}

function createService(config: SsoConfig) {
  const lock = jest.fn().mockResolvedValue(undefined)
  const txEm = {
    findOne: jest.fn().mockResolvedValue(config),
    find: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn().mockReturnValue({ flush: jest.fn().mockResolvedValue(undefined) }),
    flush: jest.fn().mockResolvedValue(undefined),
    getConnection: jest.fn().mockReturnValue({ execute: lock }),
  }
  const em = {
    ...txEm,
    transactional: jest.fn().mockImplementation(async (fn: (tx: typeof txEm) => Promise<unknown>) => fn(txEm)),
  }
  const provider = { validateConfig: jest.fn().mockResolvedValue({ ok: true }) }
  const registry = { resolve: jest.fn().mockReturnValue(provider) }
  const authz = {
    assertConfiguration: jest.fn().mockResolvedValue(config.tenantId ?? randomUUID()),
    resolveTenant: jest.fn().mockResolvedValue(config.tenantId ?? randomUUID()),
  }
  const service = new SsoConfigService(
    em as unknown as EntityManager,
    { encryptEntityPayload: jest.fn().mockResolvedValue({ clientSecretEnc: 'enc' }) } as unknown as TenantDataEncryptionService,
    registry as unknown as SsoProviderRegistry,
    authz as unknown as SsoAuthorizationService,
  )
  return { service, em, txEm, authz }
}

describe('Phase 1.1 characterization: SSO configuration details and domain mutations', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findWithDecryptionMock.mockResolvedValue([])
  })

  it('returns existing config detail fields including allowedDomains without exposing clientSecretEnc', async () => {
    const config = makeConfig()
    const { service } = createService(config)
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }

    const detail = await service.getById(scope, config.id)

    expect(detail).toMatchObject({
      id: config.id,
      name: 'Northwind SSO',
      tenantId: config.tenantId,
      organizationId: config.organizationId,
      protocol: 'oidc',
      issuer: 'https://accounts.google.com',
      clientId: 'client-1',
      hasClientSecret: true,
      allowedDomains: ['northwind.example'],
      isActive: false,
    })
    expect((detail as unknown as Record<string, unknown>).clientSecretEnc).toBeUndefined()
  })

  it('requires organization scope for non-superadmin reads and domain mutations', async () => {
    const config = makeConfig()
    const { service } = createService(config)
    const missingOrgScope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: null,
      tenantId: config.tenantId ?? null,
    }

    await expect(service.getById(missingOrgScope, config.id)).rejects.toMatchObject({
      statusCode: 403,
    } satisfies Partial<SsoConfigError>)
    await expect(service.addDomain(missingOrgScope, config.id, 'contoso.example')).rejects.toMatchObject({
      statusCode: 403,
    } satisfies Partial<SsoConfigError>)
  })

  it('normalizes domains on add, keeps duplicate additions idempotent, and removes domains cleanly', async () => {
    const config = makeConfig({ allowedDomains: [] })
    const { service } = createService(config)
    const scope: SsoAdminScope = {
      actorUserId: randomUUID(),
      isSuperAdmin: false,
      organizationId: config.organizationId,
      tenantId: config.tenantId ?? null,
    }

    const afterAdd = await service.addDomain(scope, config.id, '  Northwind.EXAMPLE  ')
    expect(afterAdd.allowedDomains).toEqual(['northwind.example'])

    const afterDup = await service.addDomain(scope, config.id, 'northwind.example')
    expect(afterDup.allowedDomains).toEqual(['northwind.example'])

    const afterRemove = await service.removeDomain(scope, config.id, 'NORTHWIND.EXAMPLE')
    expect(afterRemove.allowedDomains).toEqual([])
  })
})
