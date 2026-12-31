/** @jest-environment node */
jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  isTenantDataEncryptionEnabled: () => false,
  isEncryptionDebugEnabled: () => false,
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'

const findOneWithDecryption = jest.fn()
const createApiKey = jest.fn()
const emFindOne = jest.fn()
const emFind = jest.fn()
const deleteApiKey = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => (name === 'em' ? { findOne: emFindOne, find: emFind } : {}),
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/auth/lib/emailHash', () => ({
  emailHashLookupValues: () => ['email-hash-1'],
}))

jest.mock('../services/apiKeyService', () => ({
  createApiKey: (...args: unknown[]) => createApiKey(...args),
  deleteApiKey: (...args: unknown[]) => deleteApiKey(...args),
}))

import cli from '@open-mercato/core/modules/api_keys/cli'

const addCommand = cli.find((command) => command.command === 'add')!

const BASE_ARGS = ['--name', 'agent', '--tenantId', TENANT_ID, '--organizationId', ORG_ID]

function printed(spy: jest.SpyInstance): string {
  return spy.mock.calls.map((call) => call.join(' ')).join('\n')
}

describe('mercato api_keys add --ownerEmail', () => {
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    emFindOne.mockImplementation(async (Entity: { name?: string }, where: { id?: string }) => {
      if (Entity?.name === 'Organization' && where?.id === ORG_ID) return { id: ORG_ID, tenant: { id: TENANT_ID } }
      return null
    })
    createApiKey.mockImplementation(async (_em: unknown, input: Record<string, unknown>) => ({
      record: {
        id: 'key-1',
        name: input.name,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        keyPrefix: 'omk_test',
      },
      secret: 'omk_test.secret',
    }))
  })

  afterEach(() => {
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('creates an owner-less key without --ownerEmail and says the MCP server will list no tools for it', async () => {
    await addCommand.run(BASE_ARGS)

    expect(createApiKey).toHaveBeenCalledTimes(1)
    expect(createApiKey.mock.calls[0][1]).toMatchObject({ createdBy: null, tenantId: TENANT_ID })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(printed(logSpy)).toContain('--ownerEmail')
  })

  it('binds an organization-scoped key to the confirmed, active user of that organization found by --ownerEmail', async () => {
    findOneWithDecryption.mockResolvedValue({ id: OWNER_ID, tenantId: TENANT_ID })

    await addCommand.run([...BASE_ARGS, '--ownerEmail', ' admin@example.com '])

    expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
    const [, entity, where, , scope] = findOneWithDecryption.mock.calls[0]
    expect(entity.name).toBe('User')
    // API-key authentication rejects an organization-scoped key whose owner sits in another
    // organization, so the owner lookup must be pinned to the key's organization.
    expect(where).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: null,
      isConfirmed: true,
      $or: [
        { email: 'admin@example.com' },
        { emailHash: { $in: ['email-hash-1'] } },
      ],
    })
    expect(scope).toEqual({ tenantId: TENANT_ID, organizationId: null })
    expect(createApiKey.mock.calls[0][1]).toMatchObject({ createdBy: OWNER_ID })
    expect(printed(logSpy)).not.toContain('Pass --ownerEmail')
  })

  it('accepts an owner from any organization of the tenant for a tenant-wide key', async () => {
    findOneWithDecryption.mockResolvedValue({ id: OWNER_ID, tenantId: TENANT_ID })

    await addCommand.run(['--name', 'agent', '--tenantId', TENANT_ID, '--ownerEmail', 'admin@example.com'])

    const [, , where] = findOneWithDecryption.mock.calls[0]
    expect(where).not.toHaveProperty('organizationId')
    expect(where).toMatchObject({ tenantId: TENANT_ID, deletedAt: null, isConfirmed: true })
    expect(createApiKey.mock.calls[0][1]).toMatchObject({ createdBy: OWNER_ID, organizationId: null })
  })

  it('refuses to create the key when --ownerEmail matches no active user of the key tenant', async () => {
    findOneWithDecryption.mockResolvedValue(null)

    await addCommand.run([...BASE_ARGS, '--ownerEmail', 'nobody@example.com'])

    expect(createApiKey).not.toHaveBeenCalled()
    expect(printed(errorSpy)).toContain('nobody@example.com')
  })
})

describe('mercato api_keys revoke-all organization aliases', () => {
  it.each(['--organizationId', '--orgId', '--org'])('keeps %s scoped to the requested organization', async (organizationFlag) => {
    jest.clearAllMocks()
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    emFind.mockImplementation(async (_entity: unknown, where: { organizationId?: string }) =>
      where.organizationId === ORG_ID ? [{ id: 'matching-key' }] : [{ id: 'matching-key' }, { id: 'sibling-key' }],
    )
    deleteApiKey.mockResolvedValue(true)
    try {
      const revokeAll = cli.find((command) => command.command === 'revoke-all')!
      await revokeAll.run(['--tenantId', TENANT_ID, organizationFlag, ORG_ID])

      expect(emFind).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null })
      expect(deleteApiKey).toHaveBeenCalledTimes(1)
      expect(deleteApiKey).toHaveBeenCalledWith(expect.anything(), 'matching-key', expect.anything())
    } finally {
      logSpy.mockRestore()
    }
  })
})
