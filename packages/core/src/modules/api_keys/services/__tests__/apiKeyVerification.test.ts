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
      return new Promise<boolean>((resolve) => {
        finishVictim = (valid) => {
          mockNow += 350
          resolve(valid)
        }
      })
    }
    mockNow += 350
    return Promise.resolve(true)
  })

  const activeAttack = deterministicVerify(`${prefix}.attack-0`, storedHash, { tenantId: 'tenant-a' })
  const attackBurst = await Promise.all(Array.from({ length: 50 }, (_, index) => (
    deterministicVerify(`${prefix}.attack-${index + 1}`, storedHash, { tenantId: 'tenant-a' }).catch((error: Error) => error.name)
  )))
  expect(attackBurst.every((name) => name === 'ApiKeyVerificationRateLimitError')).toBe(true)

  // Unrelated tenant API key and MCP key both succeed concurrently while the attacked key is still in flight.
  await expect(deterministicVerify(`${otherPrefix}.valid`, otherTenantHash, { tenantId: 'tenant-b' })).resolves.toBe(true)
  await expect(deterministicVerify(`${mcpPrefix}.valid`, mcpServerHash)).resolves.toBe(true)

  finishVictim(false)
  await expect(activeAttack).resolves.toBe(false)
  expect(mockCompare).toHaveBeenCalledTimes(3)
})

it('does not let a 350ms wrong guess on tenant A throttle an immediate valid key of tenant B (#14671)', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 11) })
  mockCompare.mockImplementation(async (secret: string) => {
    mockNow += 350
    return secret.endsWith('.valid')
  })

  await expect(
    deterministicVerify(`${prefix}.wrong`, storedHash, { tenantId: 'tenant-a' }),
  ).resolves.toBe(false)

  // Immediately after tenant A's slow wrong guess finishes, tenant B's valid key must not get 429.
  await expect(
    deterministicVerify(`${otherPrefix}.valid`, otherTenantHash, { tenantId: 'tenant-b' }),
  ).resolves.toBe(true)
  expect(mockCompare).toHaveBeenCalledTimes(2)
})

it('prevents sustained multi-prefix wrong guesses in tenant A from starving valid keys of tenant B (#14671)', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 13) })
  const attackerHashes = [
    '$2b$12$' + '1'.repeat(53),
    '$2b$12$' + '2'.repeat(53),
    '$2b$12$' + '3'.repeat(53),
  ]
  const victimHashes = Array.from({ length: 30 }, (_, index) => (
    '$2b$12$' + `v${String(index).padStart(52, '0')}`
  ))
  let attackerAdmitted = 0
  let victimThrottled = 0

  mockCompare.mockImplementation(async (secret: string) => {
    mockNow += 350
    return secret.startsWith('omk_victim_')
  })

  for (let tick = 0; tick < 300; tick++) {
    const tickStart = tick * 200
    if (mockNow < tickStart) mockNow = tickStart

    const hashIndex = tick % attackerHashes.length
    try {
      await deterministicVerify(`omk_atk_${hashIndex}.wrong-${tick}`, attackerHashes[hashIndex], { tenantId: 'tenant-a' })
      attackerAdmitted += 1
    } catch (error) {
      expect((error as Error).name).toBe('ApiKeyVerificationRateLimitError')
    }

    if (tick % 10 === 5) {
      const victimIndex = Math.floor(tick / 10)
      try {
        const ok = await deterministicVerify(`omk_victim_${victimIndex}.valid`, victimHashes[victimIndex], {
          tenantId: 'tenant-b',
        })
        expect(ok).toBe(true)
      } catch (error) {
        expect((error as Error).name).toBe('ApiKeyVerificationRateLimitError')
        victimThrottled += 1
      }
    }
  }

  // Tenant A stays bounded to its ~25% per-tenant duty cycle across 60s (~43 checks of 350ms).
  expect(attackerAdmitted).toBeLessThanOrEqual(45)
  expect(attackerAdmitted).toBeGreaterThan(0)
  // Tenant B is never starved by Tenant A's sustained attack.
  expect(victimThrottled).toBe(0)
})

it('caps single-tenant concurrency so other tenants retain available lane slots', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 17) })
  const pendingResolvers: Array<(valid: boolean) => void> = []
  mockCompare.mockImplementation((secret: string) => {
    if (secret.startsWith('omk_atk_')) {
      return new Promise<boolean>((resolve) => { pendingResolvers.push(resolve) })
    }
    return Promise.resolve(true)
  })

  const tenantAFlood = Array.from({ length: 10 }, (_, index) => {
    const keyHash = '$2b$12$' + `a${String(index).padStart(52, '0')}`
    return deterministicVerify(`omk_atk_${index}.wrong`, keyHash, { tenantId: 'tenant-a' })
      .then(() => 'admitted')
      .catch((error: Error) => error.name)
  })
  await Promise.resolve()
  expect(pendingResolvers).toHaveLength(2)

  // Distinct tenants still authenticate concurrently in the remaining lane slots.
  await expect(
    deterministicVerify(`${otherPrefix}.valid`, otherTenantHash, { tenantId: 'tenant-b' }),
  ).resolves.toBe(true)
  await expect(
    deterministicVerify(`${mcpPrefix}.valid`, mcpServerHash, { tenantId: 'tenant-c' }),
  ).resolves.toBe(true)

  for (const resolve of pendingResolvers) resolve(false)
  const outcomes = await Promise.all(tenantAFlood)
  expect(outcomes.filter((o) => o === 'admitted')).toHaveLength(2)
  expect(outcomes.filter((o) => o === 'ApiKeyVerificationRateLimitError')).toHaveLength(8)
})

it('enforces the lane-wide upper limit across many distinct tenants', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 19) })

  // 1) Instant burst across 1000 distinct tenants is bounded by the lane burst cap.
  let burstAdmitted = 0
  let burstThrottled = 0
  for (let attempt = 0; attempt < 1000; attempt++) {
    const keyHash = '$2b$12$' + `b${String(attempt).padStart(52, '0')}`
    try {
      await deterministicVerify(`omk_m_${attempt}.wrong`, keyHash, { tenantId: `tenant-${attempt}` })
      burstAdmitted += 1
    } catch (error) {
      expect((error as Error).name).toBe('ApiKeyVerificationRateLimitError')
      burstThrottled += 1
    }
  }
  expect(burstAdmitted).toBe(10)
  expect(burstThrottled).toBe(990)

  // 2) Sustained multi-tenant flood with 350ms comparisons stays below the lane duty-cycle ceiling (~50%).
  const sustainedVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 23) })
  mockNow = 0
  mockCompare.mockReset().mockImplementation(async () => {
    mockNow += 350
    return false
  })
  let attempt = 0
  while (mockNow < 60_000) {
    const keyHash = '$2b$12$' + `s${String(attempt).padStart(52, '0')}`
    await sustainedVerify(`omk_s_${attempt}.wrong`, keyHash, { tenantId: `tenant-${attempt}` }).catch((error: Error) => {
      expect(error.name).toBe('ApiKeyVerificationRateLimitError')
    })
    attempt += 1
    mockNow += 1
  }
  // At 50% duty cycle over 60s with 350ms checks (700ms per check) + 2250ms burst: <= 90 checks.
  expect(mockCompare.mock.calls.length).toBeLessThanOrEqual(90)
  expect(mockCompare.mock.calls.length * 350).toBeLessThanOrEqual(32_000)

  // 3) Concurrent flood across 20 distinct tenants is still capped at lane.maxConcurrent (4).
  const concurrentVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 31) })
  const resolvers: Array<(valid: boolean) => void> = []
  mockNow = 0
  mockCompare.mockReset().mockImplementation(() => new Promise<boolean>((resolve) => { resolvers.push(resolve) }))
  const flood = Array.from({ length: 20 }, (_, index) => {
    const keyHash = '$2b$12$' + `c${String(index).padStart(52, '0')}`
    return concurrentVerify(`omk_c_${index}.wrong`, keyHash, { tenantId: `tenant-c-${index}` })
      .then(() => 'admitted')
      .catch((error: Error) => error.name)
  })
  await Promise.resolve()
  expect(resolvers).toHaveLength(4)
  for (const resolve of resolvers) resolve(false)
  const concurrentOutcomes = await Promise.all(flood)
  expect(concurrentOutcomes.filter((o) => o === 'admitted')).toHaveLength(4)
  expect(concurrentOutcomes.filter((o) => o === 'ApiKeyVerificationRateLimitError')).toHaveLength(16)
})

it('keeps the oauth lane limits unchanged even when tenantId is provided', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 37) })
  let admitted = 0
  let throttled = 0
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await deterministicVerify(`omk_oauth_${attempt}.wrong`, oauthDummyHash, {
        lane: 'oauth',
        partitionKey: `99999999-9999-4999-8999-${String(attempt).padStart(12, '0')}`,
        tenantId: `tenant-${attempt}`,
      })
      admitted += 1
    } catch (error) {
      expect((error as Error).name).toBe('ApiKeyVerificationRateLimitError')
      throttled += 1
    }
  }
  expect(admitted).toBe(2)
  expect(throttled).toBe(18)
})

it('normalizes tenantId case/whitespace and shares one bucket for tenantless keys without starving named tenants', async () => {
  const deterministicVerify = createVerifier({ partitionSeed: Buffer.alloc(16, 29) })
  mockCompare.mockImplementation(async () => {
    mockNow += 350
    return false
  })

  // Case/whitespace variations of the same tenant share one tenant budget.
  await expect(deterministicVerify('omk_case_1.wrong', '$2b$12$' + 'e'.repeat(53), { tenantId: 'Tenant-X' })).resolves.toBe(false)
  await expect(
    deterministicVerify('omk_case_2.wrong', '$2b$12$' + 'f'.repeat(53), { tenantId: '  tenant-x  ' }),
  ).rejects.toMatchObject({ name: 'ApiKeyVerificationRateLimitError' })

  // Tenantless keys (null, undefined, blank) share one bucket.
  mockNow += 5_000
  await expect(deterministicVerify('omk_none_1.wrong', '$2b$12$' + 'g'.repeat(53), { tenantId: null })).resolves.toBe(false)
  await expect(
    deterministicVerify('omk_none_2.wrong', '$2b$12$' + 'h'.repeat(53), { tenantId: '   ' }),
  ).rejects.toMatchObject({ name: 'ApiKeyVerificationRateLimitError' })

  // Named tenant is unaffected by the exhausted tenantless bucket.
  mockCompare.mockResolvedValueOnce(true)
  await expect(
    deterministicVerify(`${otherPrefix}.valid`, otherTenantHash, { tenantId: 'tenant-named' }),
  ).resolves.toBe(true)
})

it('forwards candidate.tenantId from findApiKeyBySecret so wrong guesses on tenant A do not throttle tenant B through auth', async () => {
  const { resolveAuthFromRequestDetailed } = await import('@open-mercato/shared/lib/auth/server')
  const { resetSharedApiKeyAuthCacheForTests } = await import('@open-mercato/shared/lib/auth/apiKeyAuthCache')

  const tenantARecord = {
    id: 'key-tenant-a', name: 'tenant-a', keyHash: storedHash, expiresAt: null,
    rolesJson: [], tenantId: 'tenant-a', organizationId: null, createdBy: null,
  }
  const tenantBRecord = {
    id: 'key-tenant-b', name: 'tenant-b', keyHash: otherTenantHash, expiresAt: null,
    rolesJson: [], tenantId: 'tenant-b', organizationId: null, createdBy: null,
  }
  const entityManager = {
    find: jest.fn(async (_entity: unknown, where: { keyPrefix?: string }) => {
      if (where.keyPrefix === prefix) return [tenantARecord]
      if (where.keyPrefix === otherPrefix) return [tenantBRecord]
      return []
    }),
    findOne: jest.fn(async (_entity: unknown, where: { id?: string }) => {
      if (where.id === 'tenant-a' || where.id === 'tenant-b') {
        return { id: where.id, isActive: true, deletedAt: null }
      }
      return null
    }),
  }
  mockCreateRequestContainer.mockResolvedValue({ resolve: () => entityManager })
  mockCompare.mockImplementation(async (secret: string) => {
    mockNow += 350
    return secret === `${otherPrefix}.valid`
  })

  resetSharedApiKeyAuthCacheForTests()
  const wrongA = await resolveAuthFromRequestDetailed(new Request('https://example.test/api/test', {
    headers: { 'x-api-key': `${prefix}.wrong` },
  }))
  expect(wrongA).toEqual({ auth: null, status: 'missing' })

  // Immediately after Tenant A's 350ms failed check, Tenant B's valid key authenticates cleanly.
  const validB = await resolveAuthFromRequestDetailed(new Request('https://example.test/api/test', {
    headers: { 'x-api-key': `${otherPrefix}.valid` },
  }))
  expect(validB).toMatchObject({ status: 'authenticated', auth: { keyId: 'key-tenant-b', tenantId: 'tenant-b' } })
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
