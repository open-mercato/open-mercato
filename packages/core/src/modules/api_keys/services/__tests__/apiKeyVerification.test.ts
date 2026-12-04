let mockNow = 0
jest.mock('node:perf_hooks', () => ({ performance: { now: () => mockNow } }))
jest.mock('node:crypto', () => ({
  ...jest.requireActual<typeof import('node:crypto')>('node:crypto'),
  randomBytes: (size: number) => Buffer.alloc(size, 1),
}))

const mockCompare = jest.fn<Promise<boolean>, [string, string]>()
jest.mock('bcryptjs', () => ({ compare: (...args: [string, string]) => mockCompare(...args) }))
jest.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }))
const mockCreateRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

const storedHash = '$2b$12$' + 'a'.repeat(53)
const otherTenantHash = '$2b$12$' + 'b'.repeat(53)
const mcpServerHash = '$2b$12$' + 'c'.repeat(53)
const oauthDummyHash = '$2b$12$' + 'd'.repeat(53)
const prefix = 'omk_12345678'
const otherPrefix = 'omk_87654321'
const mcpPrefix = 'omk_mcp12345'
let verify: typeof import('../apiKeyVerification').verifyApiKeyHash
let createVerifier: typeof import('../apiKeyVerification').createApiKeyVerifier

beforeEach(async () => {
  jest.resetModules()
  mockNow = 0
  mockCompare.mockReset().mockResolvedValue(false)
  const mod = await import('../apiKeyVerification')
  verify = mod.verifyApiKeyHash
  createVerifier = mod.createApiKeyVerifier
})

it('rejects changing wrong suffixes before bcrypt and does not extend recovery on rejection', async () => {
  await expect(verify(`${prefix}.first`, storedHash)).resolves.toBe(false)
  for (let attempt = 0; attempt < 1000; attempt++) {
    await expect(verify(`${prefix}.${attempt}`, storedHash)).rejects.toMatchObject({ name: 'ApiKeyVerificationRateLimitError' })
  }
  expect(mockCompare).toHaveBeenCalledTimes(1)
  mockNow = 249
  await expect(verify(`${prefix}.still-blocked`, storedHash)).rejects.toMatchObject({ retryAfterMs: 1 })
  expect(mockCompare).toHaveBeenCalledTimes(1)
  mockNow = 250
  mockCompare.mockResolvedValue(true)
  await expect(verify(`${prefix}.valid`, storedHash)).resolves.toBe(true)
  expect(mockCompare).toHaveBeenCalledTimes(2)
})

it('bounds lane work across different prefixes and stored hashes after a small multi-client burst', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 7) })
  let admitted = 0
  let throttled = 0
  for (let attempt = 0; attempt < 1000; attempt++) {
    const keyHash = '$2b$12$' + String(attempt).padStart(53, 'a')
    try {
      await deterministicVerify(`omk_${attempt}.wrong`, keyHash)
      admitted += 1
    } catch (error) {
      expect((error as Error).name).toBe('ApiKeyVerificationRateLimitError')
      throttled += 1
    }
  }
  expect(admitted).toBe(4)
  expect(throttled).toBe(996)
  expect(mockCompare).toHaveBeenCalledTimes(4)
})

it('bounds sustained multi-hash floods to the lane duty-cycle budget', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 9) })
  mockCompare.mockImplementation(async () => { mockNow += 100; return false })
  let attempt = 0
  while (mockNow < 10_000) {
    const keyHash = '$2b$12$' + String(attempt++).padStart(53, 'a')
    await deterministicVerify(`omk_${attempt}.wrong`, keyHash).catch((error: Error) => {
      expect(error.name).toBe('ApiKeyVerificationRateLimitError')
    })
    mockNow += 1
  }
  expect(mockCompare.mock.calls.length).toBeLessThanOrEqual(27)
})

it('isolates concurrent distinct clients so one attacked key does not starve unrelated keys', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 1) })
  let finishVictim: (valid: boolean) => void = () => undefined
  mockCompare.mockImplementation((secret: string) => {
    if (secret.startsWith(prefix)) {
      return new Promise<boolean>((resolve) => { finishVictim = resolve })
    }
    return Promise.resolve(true)
  })

  const activeAttack = deterministicVerify(`${prefix}.attack-0`, storedHash)
  const attackBurst = await Promise.all(Array.from({ length: 50 }, (_, index) => (
    deterministicVerify(`${prefix}.attack-${index + 1}`, storedHash).catch((error: Error) => error.name)
  )))
  expect(attackBurst.every((name) => name === 'ApiKeyVerificationRateLimitError')).toBe(true)

  // Unrelated tenant API key and MCP key both succeed concurrently while the attacked key is still in flight.
  await expect(deterministicVerify(`${otherPrefix}.valid`, otherTenantHash)).resolves.toBe(true)
  await expect(deterministicVerify(`${mcpPrefix}.valid`, mcpServerHash)).resolves.toBe(true)

  finishVictim(false)
  await expect(activeAttack).resolves.toBe(false)
  expect(mockCompare).toHaveBeenCalledTimes(3)
})

it('isolates public OAuth dummy verification floods from unrelated API-key and MCP authentication', async () => {
  const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
  const { authenticateMcpRequest } = await import('@open-mercato/ai-assistant/modules/ai_assistant/lib/auth')
  const { resetSharedApiKeyAuthCacheForTests } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')

  const tenantRecord = {
    id: 'key-tenant-b', name: 'tenant-b', keyHash: otherTenantHash, expiresAt: null,
    rolesJson: [], tenantId: null, organizationId: null, createdBy: null,
  }
  const mcpRecord = {
    id: 'key-mcp', name: 'mcp', keyHash: mcpServerHash, expiresAt: null,
    rolesJson: [], tenantId: null, organizationId: null, createdBy: null,
  }
  const entityManager = {
    find: jest.fn(async (_entity: unknown, where: { keyPrefix?: string }) => {
      if (where.keyPrefix === otherPrefix) return [tenantRecord]
      if (where.keyPrefix === mcpPrefix) return [mcpRecord]
      return []
    }),
  }
  const rbacService = {
    loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features: ['ai_assistant.mcp'], organizations: null }),
  }
  const container = {
    resolve: jest.fn((name: string) => (name === 'rbacService' ? rbacService : entityManager)),
  }
  mockCreateRequestContainer.mockResolvedValue(container)

  const pendingOAuthResolvers: Array<(valid: boolean) => void> = []
  mockCompare.mockImplementation((_secret: string, hash: string) => {
    if (hash === oauthDummyHash) {
      return new Promise<boolean>((resolve) => { pendingOAuthResolvers.push(resolve) })
    }
    return Promise.resolve(true)
  })

  // Saturate the entire public OAuth lane with concurrent unknown-client dummy verifications.
  const oauthFlood = Array.from({ length: 50 }, (_, index) => (
    verify(`omk_unknown.${index}`, oauthDummyHash, {
      lane: 'oauth',
      partitionKey: `99999999-9999-4999-8999-${String(index).padStart(12, '0')}`,
    }).then(() => 'admitted').catch((error: Error) => error.name)
  ))
  await Promise.resolve()
  expect(pendingOAuthResolvers).toHaveLength(2)

  // Unrelated valid API-key and MCP authentications proceed without 429 while OAuth is completely saturated.
  resetSharedApiKeyAuthCacheForTests()
  const appResult = await resolveAuthFromRequestDetailed(new Request('https://example.test/api/test', {
    headers: { 'x-api-key': `${otherPrefix}.valid` },
  }))
  expect(appResult).toMatchObject({ status: 'authenticated', auth: { keyId: 'key-tenant-b' } })

  const mcpResult = await authenticateMcpRequest(
    `${mcpPrefix}.valid`,
    container as unknown as Parameters<typeof authenticateMcpRequest>[1],
  )
  expect(mcpResult).toMatchObject({ success: true })

  for (const resolve of pendingOAuthResolvers) resolve(false)
  const oauthOutcomes = await Promise.all(oauthFlood)
  expect(oauthOutcomes.filter((outcome) => outcome === 'admitted')).toHaveLength(2)
  expect(oauthOutcomes.filter((outcome) => outcome === 'ApiKeyVerificationRateLimitError')).toHaveLength(48)
})

it('bounds unknown OAuth floods while letting a distinct OAuth client authenticate concurrently', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 3) })
  let finishUnknown: (valid: boolean) => void = () => undefined
  mockCompare.mockImplementation((secret: string) => {
    if (secret.startsWith('omk_bad')) {
      return new Promise<boolean>((resolve) => { finishUnknown = resolve })
    }
    return Promise.resolve(true)
  })

  const unknownClientId = '99999999-9999-4999-8999-000000000001'
  const validClientId = '11111111-1111-4111-8111-000000000002'

  const unknownPending = deterministicVerify('omk_bad.0', oauthDummyHash, {
    lane: 'oauth',
    partitionKey: unknownClientId,
  })
  const repeatedUnknown = await Promise.all(Array.from({ length: 20 }, (_, index) => (
    deterministicVerify(`omk_bad.${index + 1}`, oauthDummyHash, {
      lane: 'oauth',
      partitionKey: unknownClientId,
    }).catch((error: Error) => error.name)
  )))
  expect(repeatedUnknown.every((name) => name === 'ApiKeyVerificationRateLimitError')).toBe(true)

  await expect(deterministicVerify('omk_good.valid', otherTenantHash, {
    lane: 'oauth',
    partitionKey: validClientId,
  })).resolves.toBe(true)

  finishUnknown(false)
  await expect(unknownPending).resolves.toBe(false)
})

it('allows one active comparison and rejects excess work without waiting in a queue', async () => {
  let complete: (valid: boolean) => void = () => undefined
  mockCompare.mockImplementation(() => new Promise((resolve) => { complete = resolve }))
  const pending = verify(`${prefix}.first`, storedHash)
  mockNow = 10_000
  const rejected = await Promise.all(Array.from({ length: 1000 }, (_, index) => (
    verify(`${prefix}.wrong-${index}`, storedHash).catch((error: Error) => error.name)
  )))
  expect(rejected.every((name) => name === 'ApiKeyVerificationRateLimitError')).toBe(true)
  expect(mockCompare).toHaveBeenCalledTimes(1)
  complete(false)
  await expect(pending).resolves.toBe(false)
  mockCompare.mockResolvedValue(true)
  mockNow = 39_999
  await expect(verify(`${prefix}.retry`, storedHash)).rejects.toMatchObject({ retryAfterMs: 1 })
  mockNow = 40_000
  await expect(verify(`${prefix}.retry`, storedHash)).resolves.toBe(true)
})

it('adapts recovery to actual verification duration under sustained traffic', async () => {
  mockCompare.mockImplementation(async () => { mockNow += 100; return false })
  while (mockNow < 10_000) {
    await verify(`${prefix}.${mockNow}`, storedHash).catch((error: Error) => {
      expect(error.name).toBe('ApiKeyVerificationRateLimitError')
    })
    mockNow += 1
  }
  expect(mockCompare).toHaveBeenCalledTimes(25)
  expect(mockCompare.mock.calls.length * 100).toBeLessThanOrEqual(mockNow / 4)
})

it.each([true, false])('never caches a comparison result of %s', async (valid) => {
  mockCompare.mockResolvedValue(valid)
  await expect(verify(`${prefix}.same`, storedHash)).resolves.toBe(valid)
  mockNow = 250
  mockCompare.mockResolvedValue(!valid)
  await expect(verify(`${prefix}.same`, storedHash)).resolves.toBe(!valid)
  expect(mockCompare).toHaveBeenCalledTimes(2)
})

it('releases the active slot and applies recovery after comparison errors', async () => {
  mockCompare.mockImplementationOnce(async () => { mockNow += 100; throw new Error('bcrypt failure') })
  await expect(verify(`${prefix}.retry`, storedHash)).rejects.toThrow('bcrypt failure')
  mockCompare.mockResolvedValue(true)
  mockNow = 399
  await expect(verify(`${prefix}.retry`, storedHash)).rejects.toMatchObject({ retryAfterMs: 1 })
  mockNow = 400
  await expect(verify(`${prefix}.retry`, storedHash)).resolves.toBe(true)
})

it('rejects malformed hashes before admitting expensive work', async () => {
  for (const keyHash of ['', 'invalid', storedHash.replace('$12$', '$99$')]) {
    await expect(verify(`${prefix}.valid`, keyHash)).resolves.toBe(false)
  }
  expect(mockCompare).not.toHaveBeenCalled()
  mockCompare.mockResolvedValue(true)
  await expect(verify(`${prefix}.valid`, storedHash)).resolves.toBe(true)
})

it('continues to check live records and expiry on every lookup', async () => {
  const { findApiKeyBySecret } = await import('../apiKeyService')
  const record = { keyHash: storedHash, expiresAt: null as Date | null }
  const find = jest.fn().mockResolvedValue([record])
  const entityManager = { find } as unknown as Parameters<typeof findApiKeyBySecret>[0]
  mockCompare.mockResolvedValue(true)
  await expect(findApiKeyBySecret(entityManager, `${prefix}.valid`)).resolves.toBe(record)
  record.expiresAt = new Date(Date.now() - 1)
  await expect(findApiKeyBySecret(entityManager, `${prefix}.valid`)).resolves.toBeNull()
  find.mockResolvedValue([])
  await expect(findApiKeyBySecret(entityManager, `${prefix}.valid`)).resolves.toBeNull()
  expect(find).toHaveBeenCalledTimes(3)
  expect(mockCompare).toHaveBeenCalledTimes(1)
})

it('bounds work through the actual application and MCP authentication consumers with caches cleared', async () => {
  const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
  const { authenticateMcpRequest } = await import('@open-mercato/ai-assistant/modules/ai_assistant/lib/auth')
  const { resetSharedApiKeyAuthCacheForTests } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
  const entityManager = { find: jest.fn().mockResolvedValue([{ keyHash: storedHash, expiresAt: null }]) }
  const rbacService = {
    loadAcl: jest.fn().mockResolvedValue({ isSuperAdmin: false, features: ['ai_assistant.mcp'], organizations: null }),
  }
  const container = {
    resolve: jest.fn((name: string) => (name === 'rbacService' ? rbacService : entityManager)),
  }
  mockCreateRequestContainer.mockResolvedValue(container)
  for (let attempt = 0; attempt < 100; attempt++) {
    resetSharedApiKeyAuthCacheForTests()
    const applicationResult = await resolveAuthFromRequestDetailed(new Request('https://example.test/api/test', {
      headers: { 'x-api-key': `${prefix}.app-${attempt}` },
    }))
    if (attempt === 0) expect(applicationResult).toEqual({ auth: null, status: 'missing' })
    else expect(applicationResult).toMatchObject({ auth: null, status: 'error', retryAfterMs: 250 })
    await expect(authenticateMcpRequest(`${prefix}.mcp-${attempt}`, container as unknown as Parameters<typeof authenticateMcpRequest>[1]))
      .rejects.toMatchObject({ name: 'ApiKeyVerificationRateLimitError' })
  }
  expect(entityManager.find).toHaveBeenCalledTimes(200)
  expect(mockCompare).toHaveBeenCalledTimes(1)
})

it('does not negative-cache a valid key while the verifier is busy and permits a later retry', async () => {
  const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
  const { getSharedApiKeyAuthCache } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')
  const record = {
    id: 'key-retry', name: 'retry', keyHash: storedHash, expiresAt: null,
    rolesJson: [], tenantId: null, organizationId: null, createdBy: null,
  }
  const entityManager = { find: jest.fn().mockResolvedValue([record]) }
  mockCreateRequestContainer.mockResolvedValue({ resolve: () => entityManager })
  await verify(`${prefix}.attack`, storedHash)
  const request = new Request('https://example.test/api/test', { headers: { 'x-api-key': `${prefix}.valid` } })
  await expect(resolveAuthFromRequestDetailed(request)).resolves.toMatchObject({
    auth: null, status: 'error', retryAfterMs: 250,
  })
  expect(getSharedApiKeyAuthCache().get(`${prefix}.valid`)).toBeUndefined()
  mockNow = 250
  mockCompare.mockResolvedValue(true)
  await expect(resolveAuthFromRequestDetailed(request)).resolves.toMatchObject({
    status: 'authenticated', auth: { keyId: 'key-retry' },
  })
  expect(mockCompare).toHaveBeenCalledTimes(2)
})
