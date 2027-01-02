/** @jest-environment node */
const mockCreateApiKey = jest.fn()
const mockDeleteApiKey = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  createApiKey: (...args: unknown[]) => mockCreateApiKey(...args),
  deleteApiKey: (...args: unknown[]) => mockDeleteApiKey(...args),
}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({
  resolveIsSuperAdmin: async () => false,
}))
jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanGrantRoles: async () => undefined,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import { LockMode } from '@mikro-orm/core'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { Role, Session, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '../../data/entities'
import { MCP_TRANSPORT_KEY_NAME } from '../../lib/mcpTransportKey'
import type { CreateApiKeyCommandResult, CreatePersonalApiKeyCommandInput } from '../keys'
import '../keys'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const sessionId = '44444444-4444-4444-8444-444444444444'
const roleId = '55555555-5555-4555-8555-555555555555'
const keyId = '66666666-6666-4666-8666-666666666666'
const expiresAt = new Date('2030-01-01T00:00:00.000Z')
const secret = 'omk_0a1b2c3d.full-secret-value'
const keyHash = 'bcrypt-hash-value'
const snapshot = {
  id: keyId,
  name: 'Warehouse sync',
  keyPrefix: 'omk_0a1b2c3d',
  tenantId,
  organizationId,
  roles: [{ id: roleId, name: 'Warehouse' }],
  expiresAt: expiresAt.toISOString(),
}

function buildHarness(auth: Record<string, unknown> = {}) {
  const log = jest.fn(async (_entry: Record<string, unknown>, _em?: unknown) => null)
  const em = {
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
  }
  const cache = {
    get: jest.fn(async () => null),
    set: jest.fn(async (_key: string, _value: unknown, _options?: unknown) => undefined),
    deleteByTags: jest.fn(async () => undefined),
  }
  const services: Record<string, unknown> = {
    em,
    cache,
    actionLogService: { log },
    rbacService: { invalidateUserCache: jest.fn() },
  }
  const container = {
    hasRegistration: (name: string) => name in services,
    resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
      if (name in services || options?.allowUnregistered) return services[name]
      throw new Error(`[internal] ${name} is not registered`)
    },
    createScope: () => container,
    register: () => undefined,
  }
  const ctx = {
    container,
    auth: { sub: userId, sid: sessionId, tenantId, orgId: organizationId, ...auth },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  } as unknown as CommandRuntimeContext
  return { ctx, em, log, cache }
}

function expectNoCredentials(recorder: jest.Mock, recordArgument = 0) {
  const recorded = JSON.stringify(recorder.mock.calls.map((call) => call[recordArgument]))
  expect(recorded).not.toContain(secret)
  expect(recorded).not.toContain('full-secret-value')
  expect(recorded).not.toContain(keyHash)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockCreateApiKey.mockImplementation(async (_em, input, options) => {
    await options.authorizeRoles(input.roles)
    return { record: { ...input, id: keyId, keyPrefix: 'omk_0a1b2c3d', keyHash }, secret }
  })
  mockFindWithDecryption.mockImplementation(async (_em, entity) => {
    if (entity === Role) return [{ id: roleId, name: 'Warehouse', tenantId }]
    if (entity === UserRole) return [{ role: { id: roleId, name: 'Warehouse' } }]
    if (entity === ApiKey) {
      return [{ ...snapshot, roles: undefined, rolesJson: [roleId], expiresAt, keyHash, sessionTokenHash: null }]
    }
    return []
  })
  mockFindOneWithDecryption.mockResolvedValue({ id: sessionId })
})

const organizationKeyInput = { name: 'Warehouse sync', tenantId, organizationId, roleIds: [roleId], expiresAt }
const personalKeyInput: CreatePersonalApiKeyCommandInput = {
  name: 'Warehouse sync', organizationId, roleIds: [roleId], expiresAt,
}

describe('API key operation store', () => {
  it.each([
    ['api_keys.keys.create', organizationKeyInput],
    ['api_keys.personal_keys.create', personalKeyInput],
  ])('returns the full key of %s to the caller only', async (commandId, input) => {
    const { ctx, cache } = buildHarness()

    const { result } = await new CommandBus().execute<object, CreateApiKeyCommandResult>(commandId, { input, ctx })

    expect(result.secret).toBe(secret)
    const { secret: _secret, ...stored } = result
    expect(cache.set).toHaveBeenCalledWith(
      expect.stringContaining('om:cmd-op:'),
      expect.objectContaining({ status: 'completed', result: stored }),
      expect.anything(),
    )
    expectNoCredentials(cache.set, 1)
  })
})

describe('API key audit records', () => {
  it.each([
    ['api_keys.keys.create', organizationKeyInput, mockCreateApiKey],
    ['api_keys.keys.delete', { id: keyId }, mockDeleteApiKey],
  ])('leaves no change of %s that could not be recorded', async (commandId, input, write) => {
    mockDeleteApiKey.mockResolvedValue(true)
    const { ctx, em, log } = buildHarness()
    log.mockRejectedValueOnce(new Error('audit log unavailable'))

    await expect(new CommandBus().execute<object>(commandId, { input, ctx })).rejects.toThrow('audit log unavailable')

    expect(write.mock.calls[0][0]).toBe(em)
    expect(log).toHaveBeenCalledWith(expect.anything(), em)
    expect(em.rollback).toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('identifies a created organization key without its secret', async () => {
    const { ctx, log } = buildHarness()

    const { result } = await new CommandBus().execute<Record<string, unknown>, CreateApiKeyCommandResult>('api_keys.keys.create', {
      input: organizationKeyInput,
      ctx,
    })

    expect(result.secret).toBe(secret)
    expect(mockCreateApiKey.mock.calls[0][1]).not.toHaveProperty('sessionUserId')
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatchObject({
      resourceKind: 'api_keys.key', resourceId: keyId, tenantId, organizationId, snapshotAfter: snapshot,
    })
    expectNoCredentials(log)
  })

  it('identifies a deleted key', async () => {
    mockDeleteApiKey.mockResolvedValue(true)
    const { ctx, log } = buildHarness()

    await new CommandBus().execute('api_keys.keys.delete', { input: { id: keyId }, ctx })

    expect(mockFindWithDecryption.mock.calls[0][2]).toEqual({ id: keyId, tenantId, deletedAt: null })
    expect(log.mock.calls[0][0]).toMatchObject({
      resourceKind: 'api_keys.key', resourceId: keyId, tenantId, organizationId, snapshotBefore: snapshot,
    })
    expectNoCredentials(log)
  })
})

describe('api_keys.personal_keys.create', () => {
  const execute = (ctx: CommandRuntimeContext, overrides: Partial<CreatePersonalApiKeyCommandInput> = {}) =>
    new CommandBus().execute<CreatePersonalApiKeyCommandInput, CreateApiKeyCommandResult>(
      'api_keys.personal_keys.create', { input: { ...personalKeyInput, ...overrides }, ctx },
    )

  it('binds the key to the signed-in user and records it in the same transaction', async () => {
    const { ctx, em, log } = buildHarness()

    const { result } = await execute(ctx)

    expect(result).toMatchObject({ id: keyId, secret, roles: [{ id: roleId, name: 'Warehouse' }] })
    expect(mockCreateApiKey.mock.calls[0][1]).toMatchObject({
      tenantId, organizationId, roles: [roleId], createdBy: userId, sessionUserId: userId, expiresAt,
    })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: userId,
      resourceKind: 'api_keys.key',
      resourceId: keyId,
      relatedResourceKind: 'auth.user',
      relatedResourceId: userId,
      snapshotAfter: snapshot,
    }), em)
    expect(log.mock.calls[0][0].commandPayload ?? null).toBeNull()
    expectNoCredentials(log)
  })

  it('does not keep a key that could not be recorded', async () => {
    const { ctx, em, log } = buildHarness()
    log.mockRejectedValueOnce(new Error('audit log unavailable'))

    await expect(execute(ctx)).rejects.toThrow('audit log unavailable')

    expect(em.rollback).toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('refuses a role the user does not hold', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([])
    const { ctx, log } = buildHarness()

    await expect(execute(ctx)).rejects.toMatchObject({ status: 403 })
    expect(log).not.toHaveBeenCalled()
  })

  it('refuses a session that has ended, reading it under a lock', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)
    const { ctx, em } = buildHarness()

    await expect(execute(ctx)).rejects.toMatchObject({ status: 401 })

    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      Session,
      { id: sessionId, user: userId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId: null },
    )
  })

  it.each([
    ['an API key caller', { isApiKey: true }],
    ['a caller without a tenant', { tenantId: null }],
  ])('refuses %s', async (_label, auth) => {
    const { ctx } = buildHarness(auth)

    await expect(execute(ctx)).rejects.toMatchObject({ status: 403 })
    expect(mockCreateApiKey).not.toHaveBeenCalled()
  })

  it('refuses the name reserved for the MCP transport key', async () => {
    const { ctx } = buildHarness()

    await expect(execute(ctx, { name: ` ${MCP_TRANSPORT_KEY_NAME} ` })).rejects.toMatchObject({ status: 400 })
    expect(mockCreateApiKey).not.toHaveBeenCalled()
  })
})
