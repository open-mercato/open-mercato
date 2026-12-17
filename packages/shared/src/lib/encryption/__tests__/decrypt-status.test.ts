import { encryptWithAesGcm, generateDek } from '../aes'
import { decryptCustomFieldValue } from '../customFieldValues'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import { decryptIndexDocCustomFields } from '../indexDoc'
import { createDerivedKeyKmsService, type KmsService } from '../kms'
import { TenantDataEncryptionService, type DecryptStatus } from '../tenantDataEncryptionService'
import { createEncryptionMapsExecutor } from './fixtures/encryptionMapsTable'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const originalEnv = { ...process.env }
const entityId = 'test:decrypt_status_entity'
let tenantSequence = 0

function nextTenant(): string {
  tenantSequence += 1
  return `decrypt-status-${tenantSequence}`
}

function makePolicyEm(tenantId: string, fields = ['secret']) {
  const rows = [{ entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: fields.map((field) => ({ field })) }]
  const execute = jest.fn(createEncryptionMapsExecutor(() => rows))
  return { execute }
}

const noKeyKms: KmsService = {
  isHealthy: () => true,
  getTenantDek: async () => null,
  createTenantDek: async () => null,
}

function serviceFor(tenantId: string, kms: KmsService) {
  return new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms })
}

beforeEach(() => {
  process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes' }
})

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('decrypt status signal (D18)', () => {
  it('reports false when no read key resolves for the row', async () => {
    const tenantId = nextTenant()
    const status: DecryptStatus = {}

    await serviceFor(tenantId, noKeyKms).decryptEntityPayload(entityId, { secret: 'x' }, tenantId, null, { status })

    expect(status.readKeyAvailable).toBe(false)
  })

  it('reports true when the row opens and never turns a false back to true', async () => {
    const tenantId = nextTenant()
    const kms = createDerivedKeyKmsService('decrypt-status-secret')
    const dek = await kms.getTenantDek(tenantId)
    const payload = { secret: String(encryptWithAesGcm('hello', dek!.key).value) }
    const service = serviceFor(tenantId, kms)

    const fresh: DecryptStatus = {}
    await service.decryptEntityPayload(entityId, payload, tenantId, null, { status: fresh })
    const earlierFalse: DecryptStatus = { readKeyAvailable: false }
    await service.decryptEntityPayload(entityId, payload, tenantId, null, { status: earlierFalse })

    expect(fresh.readKeyAvailable).toBe(true)
    expect(earlierFalse.readKeyAvailable).toBe(false)
  })

  it('prefers exact field names and still opens fallback aliases when the exact key is absent', async () => {
    const tenantId = nextTenant()
    const kms = createDerivedKeyKmsService('decrypt-status-secret')
    const dek = (await kms.getTenantDek(tenantId))!
    const seal = (value: string) => encryptWithAesGcm(value, dek.key).value
    const sealedAlternate = seal('alternate')
    const payload = {
      displayName: seal('exact'),
      display_name: sealedAlternate,
      statusCode: seal('camel'),
      primary_email: seal('snake'),
    }
    const em = makePolicyEm(tenantId, ['displayName', 'status_code', 'primaryEmail'])
    const service = new TenantDataEncryptionService(em as never, { kms })
    const status: DecryptStatus = {}

    await expect(service.decryptEntityPayload(entityId, payload, tenantId, null, { status })).resolves.toEqual({
      displayName: 'exact',
      display_name: sealedAlternate,
      statusCode: 'camel',
      primary_email: 'snake',
    })
    expect(status.readKeyAvailable).toBe(true)
  })

  it('leaves the status untouched when encryption is switched off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const tenantId = nextTenant()
    const status: DecryptStatus = {}

    await serviceFor(tenantId, noKeyKms).decryptEntityPayload(entityId, { secret: 'x' }, tenantId, null, { status })

    expect(status.readKeyAvailable).toBeUndefined()
  })

  it('never reports false for a plaintext custom-field value, with or without a key', async () => {
    const tenantId = nextTenant()
    const status: DecryptStatus = {}

    await decryptCustomFieldValue('plain text', tenantId, serviceFor(tenantId, noKeyKms), undefined, { status })
    await decryptCustomFieldValue('plain text', tenantId, serviceFor(tenantId, createDerivedKeyKmsService('s')), undefined, { status })

    expect(status.readKeyAvailable).toBeUndefined()
  })

  it('reports false for a sealed custom-field value without a read key', async () => {
    const tenantId = nextTenant()
    const status: DecryptStatus = {}
    const sealed = String(encryptWithAesGcm('hello', generateDek()).value)

    const result = await decryptCustomFieldValue(sealed, tenantId, serviceFor(tenantId, noKeyKms), undefined, { status })

    expect(result).toBe(sealed)
    expect(status.readKeyAvailable).toBe(false)
  })

  it('reports false for a sealed custom-field value when the key lookup itself marks the KMS unhealthy', async () => {
    const tenantId = nextTenant()
    let healthy = true
    const breakerKms: KmsService = {
      isHealthy: () => healthy,
      getTenantDek: async () => {
        healthy = false
        return null
      },
      createTenantDek: async () => null,
    }
    const service = serviceFor(tenantId, breakerKms)
    const sealed = encryptWithAesGcm('secret', generateDek()).value as string
    const status: DecryptStatus = { readKeyAvailable: true }

    await expect(decryptCustomFieldValue(sealed, tenantId, service, undefined, { status })).rejects.toBeInstanceOf(EncryptionUnavailableError)

    expect(service.isEnabled()).toBe(false)
    expect(status.readKeyAvailable).toBe(false)
  })


  it('reports false for an envelope-shaped value typed into a plain custom field (accepted D18 trade-off)', async () => {
    const tenantId = nextTenant()
    const kms = createDerivedKeyKmsService('decrypt-status-forged')
    const forged = encryptWithAesGcm('typed by a user', generateDek()).value as string
    const status: DecryptStatus = {}

    await expect(decryptCustomFieldValue(forged, tenantId, serviceFor(tenantId, kms), undefined, { status }))
      .resolves.toBe(forged)

    expect(status.readKeyAvailable).toBe(false)
  })

  it('rethrows a key lookup that throws as EncryptionUnavailableError instead of keeping the stored value (D37)', async () => {
    const tenantId = nextTenant()
    const failure = new Error('[internal] kms down')
    const throwingKms: KmsService = { ...noKeyKms, getTenantDek: async () => { throw failure } }
    const doc = { 'cf:secret': 'stored' }

    await expect(decryptIndexDocCustomFields(doc, { tenantId }, serviceFor(tenantId, throwingKms), undefined, null, {}))
      .rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' }, cause: failure })
  })
})
