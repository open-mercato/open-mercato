import vaultPackageMetadata from '@open-mercato/kms-driver-vault/package.json'
import { kmsDriver as vaultKmsDriver } from '@open-mercato/kms-driver-vault'
import { vault222Responses, type RecordedVaultResponse } from '../../../../../kms-driver-vault/src/__tests__/fixtures/vault-2.2.2-responses'
import { encryptWithAesGcm } from '../aes'
import { EncryptionUnavailableError, isEncryptionUnavailableError } from '../encryptionUnavailableError'
import { registerEntityIds } from '../entityIds'
import {
  defineKmsDriverRegistration,
  prepareKmsDriver,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
} from '../kms-driver'
import { createKmsService, resetKmsServiceForTests } from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const savedEnv = { ...process.env }
const entityId = 'test:vault_classification_entity'
const tenantA = 'vault-classification-tenant-a'
const tenantB = 'vault-classification-tenant-b'
const keyA = Buffer.alloc(32, 91).toString('base64')
const keyB = Buffer.alloc(32, 92).toString('base64')
const COOLDOWN_MS = 600_000
const ACCEPTED_TOKEN = 'token'

type FetchCall = { url: string; init?: RequestInit }
type KeyPathResponder = (call: FetchCall) => Response

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function recorded(response: RecordedVaultResponse): Response {
  return json(response.status, response.body)
}

function installVault(keys: Record<string, string>, keyPath: () => KeyPathResponder | null): FetchCall[] {
  const calls: FetchCall[] = []
  ;(globalThis as { fetch?: typeof fetch }).fetch = (async (input: string, init?: RequestInit) => {
    const call = { url: String(input), init }
    calls.push(call)
    if (call.url.endsWith('/v1/auth/token/lookup-self')) return json(200, { data: {} })
    const override = keyPath()
    if (override) return override(call)
    const tenantId = call.url.slice(call.url.indexOf('tenant_key_') + 'tenant_key_'.length)
    const key = keys[tenantId]
    return key ? json(200, { data: { data: { key } } }) : recorded(vault222Responses.absent)
  }) as typeof fetch
  return calls
}

function keyPathCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((call) => call.url.includes('tenant_key_'))
}

function buildEm() {
  return {
    execute: jest.fn(async (_sql: string, params: readonly unknown[] = []) => [{
      entity_id: params[0],
      tenant_id: params[1],
      organization_id: null,
      fields_json: [{ field: 'secret' }],
    }]),
    find: jest.fn(async () => []),
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }
}

function configureVaultOnly() {
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = ACCEPTED_TOKEN
  process.env.VAULT_REQUEST_TIMEOUT_MS = '50'
  process.env.VAULT_RECOVERY_COOLDOWN_MS = String(COOLDOWN_MS)
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  delete process.env.VAULT_KV_PATH
}

function seal(value: string, key: string): string {
  return encryptWithAesGcm(value, key).value
}

const refusingResponses: Array<[string, KeyPathResponder]> = [
  ['401', () => json(401, { errors: ['missing client token'] })],
  ['403 invalid token', () => recorded(vault222Responses.invalidToken)],
  ['403 permission denied', () => recorded(vault222Responses.permissionDenied)],
  ['429 rate limit', () => recorded(vault222Responses.rateLimited)],
  ['bad_route (no handler for route)', () => recorded(vault222Responses.noHandlerForRoute)],
  ['bad_route (KV v2 invalid path)', () => recorded(vault222Responses.kvV2InvalidPath)],
]

beforeAll(() => {
  registerEntityIds({ test: { vault_classification_entity: entityId } })
})

beforeEach(async () => {
  process.env = { ...savedEnv }
  await resetKmsDriverStateForTests()
  resetKmsServiceForTests()
})

afterEach(() => {
  jest.restoreAllMocks()
})

afterAll(async () => {
  process.env = savedEnv
  await resetKmsDriverStateForTests()
})

describe('Vault-only: refused key reads open the breaker (D21)', () => {
  it.each(refusingResponses)('%s: the cold read answers unavailable and the next cold read sends no request', async (_label, refusal) => {
    configureVaultOnly()
    let refusing: KeyPathResponder | null = refusal
    const calls = installVault({ [tenantA]: keyA, [tenantB]: keyB }, () => refusing)
    const kms = createKmsService()
    const service = new TenantDataEncryptionService(buildEm() as never, { kms, isolatedKeyCache: true })

    await expect(service.decryptEntityPayload(entityId, { secret: seal('a secret', keyA) }, tenantA))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(kms.isHealthy()).toBe(false)
    const requestsAfterRefusal = keyPathCalls(calls).length
    expect(requestsAfterRefusal).toBe(1)

    await expect(service.decryptEntityPayload(entityId, { secret: seal('b secret', keyB) }, tenantB))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(await service.getReadDeks(tenantB)).toEqual([])
    expect(keyPathCalls(calls)).toHaveLength(requestsAfterRefusal)
    expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(0)
    refusing = null
  })

  it('picks up a corrected token after VAULT_RECOVERY_COOLDOWN_MS without a restart', async () => {
    configureVaultOnly()
    let now = Date.parse('2026-12-06T00:00:00Z')
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    let tokenAccepted = false
    const calls = installVault({ [tenantA]: keyA, [tenantB]: keyB }, () => (
      tokenAccepted ? null : () => recorded(vault222Responses.invalidToken)
    ))
    const kms = createKmsService()
    const service = new TenantDataEncryptionService(buildEm() as never, { kms, isolatedKeyCache: true })

    await expect(service.decryptEntityPayload(entityId, { secret: seal('a secret', keyA) }, tenantA))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    tokenAccepted = true
    now += COOLDOWN_MS - 1
    await expect(service.decryptEntityPayload(entityId, { secret: seal('b secret', keyB) }, tenantB))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(keyPathCalls(calls)).toHaveLength(1)

    now += 1
    const decrypted = await service.decryptEntityPayload(entityId, { secret: seal('b secret', keyB) }, tenantB)
    expect(decrypted.secret).toBe('b secret')
    expect(kms.isHealthy()).toBe(true)
    expect(keyPathCalls(calls)).toHaveLength(2)
  })
})

describe('Vault-only: a deleted tenant key is key_deleted (D73)', () => {
  it.each([
    ['soft-deleted', vault222Responses.softDeleted],
    ['destroyed', vault222Responses.destroyed],
  ])('%s: no key is created, the breaker stays closed and each write sends one request', async (_label, response) => {
    configureVaultOnly()
    const calls = installVault({}, () => (call) => (call.init?.method === 'POST' ? json(200, { data: { version: 1 } }) : recorded(response)))
    const kms = createKmsService()

    await expect(kms.createTenantDek(tenantA)).resolves.toBeNull()
    expect(kms.isHealthy()).toBe(true)
    expect(keyPathCalls(calls)).toHaveLength(1)
    await expect(kms.createTenantDek(tenantA)).resolves.toBeNull()
    expect(keyPathCalls(calls)).toHaveLength(2)
    expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(0)
  })
})

describe('selected Vault driver: bad_route', () => {
  function vaultRegistration() {
    return defineKmsDriverRegistration({
      packageMetadata: vaultPackageMetadata,
      load: async () => vaultKmsDriver,
      settings: () => ({
        vaultAddr: process.env.VAULT_ADDR,
        vaultToken: process.env.VAULT_TOKEN,
        mountPath: process.env.VAULT_KV_PATH,
        requestTimeoutMs: process.env.VAULT_REQUEST_TIMEOUT_MS,
        recoveryCooldownMs: process.env.VAULT_RECOVERY_COOLDOWN_MS,
      }),
    })
  }

  it.each([
    ['no handler for route', vault222Responses.noHandlerForRoute],
    ['KV v2 invalid path', vault222Responses.kvV2InvalidPath],
  ])('%s: a write answers 503 ENCRYPTION_UNAVAILABLE with no write attempt', async (_label, response) => {
    configureVaultOnly()
    const calls = installVault({}, () => () => recorded(response))
    setKmsDriverRegistrations([vaultRegistration()])
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    await prepareKmsDriver()
    const kms = createKmsService()
    const service = new TenantDataEncryptionService(buildEm() as never, { kms, isolatedKeyCache: true })

    const failure = await service.requireWriteDek(tenantA).catch((err: unknown) => err)
    expect(isEncryptionUnavailableError(failure)).toBe(true)
    await expect(kms.getTenantDek(tenantA)).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
    expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(0)
    expect(keyPathCalls(calls).length).toBeGreaterThan(0)
  })
})
