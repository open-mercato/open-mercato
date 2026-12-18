/** @jest-environment node */

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ADMIN_ROLE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ADMIN_ROLE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type RoleRow = { id: string; name: string; tenantId: string; deletedAt: Date | null }

// Tenant B is listed first so an unscoped name lookup would pick its role.
const roles: RoleRow[] = [
  { id: ADMIN_ROLE_B, name: 'admin', tenantId: TENANT_B, deletedAt: null },
  { id: ADMIN_ROLE_A, name: 'admin', tenantId: TENANT_A, deletedAt: null },
]

const findOne = jest.fn(async (entity: { name?: string }, where: Record<string, unknown>) => {
  if (entity?.name !== 'Role') return null
  // Postgres rejects a non-UUID literal compared with a uuid column.
  if (typeof where.id === 'string' && !UUID_SHAPE.test(where.id)) {
    throw new Error(`invalid input syntax for type uuid: "${where.id}"`)
  }
  return (
    roles.find((role) =>
      Object.entries(where).every(([key, value]) => (role as Record<string, unknown>)[key] === value),
    ) ?? null
  )
})

const createApiKey = jest.fn(async (_em: unknown, input: Record<string, unknown>) => ({
  record: {
    id: 'key-1',
    name: input.name,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    keyPrefix: 'omk_test',
  },
  secret: 'omk_test.secret',
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => (name === 'em' ? { findOne } : {}),
  })),
}))

jest.mock('../services/apiKeyService', () => ({
  createApiKey: (...args: [unknown, Record<string, unknown>]) => createApiKey(...args),
}))

import cli from '../cli'

const addCommand = cli.find((command) => command.command === 'add')!

describe('api_keys add --roles', () => {
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    findOne.mockClear()
    createApiKey.mockClear()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('resolves a role name within the key tenant', async () => {
    await addCommand.run(['--name', 'ci', '--tenantId', TENANT_A, '--roles', 'admin'])

    expect(errorSpy).not.toHaveBeenCalled()
    expect(createApiKey).toHaveBeenCalledTimes(1)
    expect(createApiKey.mock.calls[0][1]).toMatchObject({ tenantId: TENANT_A, roles: [ADMIN_ROLE_A] })
  })

  it('resolves a role id within the key tenant', async () => {
    await addCommand.run(['--name', 'ci', '--tenantId', TENANT_A, '--roles', ADMIN_ROLE_A])

    expect(createApiKey).toHaveBeenCalledTimes(1)
    expect(createApiKey.mock.calls[0][1]).toMatchObject({ roles: [ADMIN_ROLE_A] })
  })

  it('does not attach a role that belongs to another tenant', async () => {
    await addCommand.run(['--name', 'ci', '--tenantId', TENANT_A, '--roles', ADMIN_ROLE_B])

    expect(createApiKey).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`Role not found in tenant ${TENANT_A}: ${ADMIN_ROLE_B}`))
  })
})
