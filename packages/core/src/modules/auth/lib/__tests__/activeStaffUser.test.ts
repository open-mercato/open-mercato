import type { EntityManager } from '@mikro-orm/postgresql'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { User } from '../../data/entities'
import { resolveActiveStaffActorId } from '../activeStaffUser'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-111111111112'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const KEY_ID = '44444444-4444-4444-8444-444444444444'

const mockFindOne = jest.fn()
const mockIsSuperAdmin = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: async () => [],
}))

jest.mock('../grantChecks', () => ({
  isUserEffectivelySuperAdmin: (...args: unknown[]) => mockIsSuperAdmin(...args),
}))

type Row = Record<string, unknown>

describe('resolveActiveStaffActorId', () => {
  const em = {} as EntityManager
  let tenants: Row[]
  let users: Row[]
  let apiKeys: Row[]

  beforeEach(() => {
    tenants = [TENANT_ID, OTHER_TENANT_ID].map((id) => ({ id, isActive: true, deletedAt: null }))
    users = [{
      id: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      isConfirmed: true,
      anonymizedAt: null,
      deletedAt: null,
    }]
    apiKeys = [{
      id: KEY_ID,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      createdBy: USER_ID,
      expiresAt: null,
      deletedAt: null,
    }]
    mockIsSuperAdmin.mockReset().mockResolvedValue(false)
    mockFindOne.mockReset().mockImplementation(async (_em: unknown, entity: unknown, where: Row) => {
      const rows = entity === Tenant ? tenants : entity === User ? users : entity === ApiKey ? apiKeys : []
      return rows.find((row) => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null
    })
  })

  it('returns an active user of the tenant', async () => {
    await expect(resolveActiveStaffActorId(em, `  ${USER_ID} `, TENANT_ID)).resolves.toBe(USER_ID)
  })

  it.each([
    ['unconfirmed', { isConfirmed: false }],
    ['anonymized', { anonymizedAt: new Date() }],
    ['deleted', { deletedAt: new Date() }],
  ])('refuses a user that is %s', async (_state, change) => {
    Object.assign(users[0], change)
    await expect(resolveActiveStaffActorId(em, USER_ID, TENANT_ID)).resolves.toBeNull()
  })

  describe('execution principals', () => {
    const resolvePrincipal = (allowExecutionPrincipal?: boolean) =>
      resolveActiveStaffActorId(em, USER_ID, TENANT_ID, { allowExecutionPrincipal })

    it.each(['service', 'agent'])('accepts a %s identity of the tenant only where the caller allows it', async (kind) => {
      Object.assign(users[0], { kind, isConfirmed: false })
      await expect(resolvePrincipal()).resolves.toBeNull()
      await expect(resolvePrincipal(true)).resolves.toBe(USER_ID)
    })

    it.each([
      ['an unconfirmed person', { kind: 'human' }],
      ['deleted', { kind: 'service', deletedAt: new Date() }],
      ['anonymized', { kind: 'service', anonymizedAt: new Date() }],
      ['of another tenant', { kind: 'service', tenantId: OTHER_TENANT_ID }],
    ])('still refuses an identity that is %s', async (_state, change) => {
      Object.assign(users[0], { isConfirmed: false, ...change })
      mockIsSuperAdmin.mockResolvedValue(true)
      await expect(resolvePrincipal(true)).resolves.toBeNull()
    })
  })

  it.each([null, undefined, '', '   ', 'trigger:on-create', 'not-a-uuid', 'api_key:not-a-uuid'])(
    'refuses the identity %p without reading a user',
    async (actorId) => {
      await expect(resolveActiveStaffActorId(em, actorId, TENANT_ID)).resolves.toBeNull()
      expect(mockFindOne.mock.calls.some(([, entity]) => entity === User)).toBe(false)
    },
  )

  it('refuses everyone while the tenant is inactive', async () => {
    tenants[0].isActive = false
    await expect(resolveActiveStaffActorId(em, USER_ID, TENANT_ID)).resolves.toBeNull()
    await expect(resolveActiveStaffActorId(em, `api_key:${KEY_ID}`, TENANT_ID)).resolves.toBeNull()
  })

  it('accepts a user of another tenant only as a super administrator of an active tenant', async () => {
    users[0].tenantId = OTHER_TENANT_ID
    await expect(resolveActiveStaffActorId(em, USER_ID, TENANT_ID)).resolves.toBeNull()

    mockIsSuperAdmin.mockResolvedValue(true)
    await expect(resolveActiveStaffActorId(em, USER_ID, TENANT_ID)).resolves.toBe(USER_ID)

    tenants[1].isActive = false
    await expect(resolveActiveStaffActorId(em, USER_ID, TENANT_ID)).resolves.toBeNull()
  })

  it('returns a live API key whose creator is active', async () => {
    await expect(resolveActiveStaffActorId(em, `api_key:${KEY_ID}`, TENANT_ID)).resolves.toBe(`api_key:${KEY_ID}`)
  })

  it.each([
    ['deleted', { deletedAt: new Date() }],
    ['expired', { expiresAt: new Date(0) }],
    ['owned by another tenant', { tenantId: OTHER_TENANT_ID }],
  ])('refuses an API key that is %s', async (_state, change) => {
    Object.assign(apiKeys[0], change)
    await expect(resolveActiveStaffActorId(em, `api_key:${KEY_ID}`, TENANT_ID)).resolves.toBeNull()
  })

  it.each([
    ['creator', {}],
    ['session owner', { sessionUserId: USER_ID, sessionTokenHash: 'hash' }],
  ])('refuses an API key once its %s is deactivated', async (_role, change) => {
    Object.assign(apiKeys[0], change)
    users[0].isConfirmed = false
    await expect(resolveActiveStaffActorId(em, `api_key:${KEY_ID}`, TENANT_ID)).resolves.toBeNull()
  })

  it('lets a database failure through instead of reading it as inactive', async () => {
    mockFindOne.mockRejectedValue(new Error('[internal] database unavailable'))
    await expect(resolveActiveStaffActorId(em, USER_ID, TENANT_ID)).rejects.toThrow('database unavailable')
  })
})
