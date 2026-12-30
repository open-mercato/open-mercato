import {
  encryptWithAesGcm,
  isEncryptedPayloadShape,
  parseEncryptedPayload,
  TenantDataEncryptionErrorCode,
} from '../aes'
import { registerEntityIds } from '../entityIds'
import type { KmsService, TenantDek } from '../kms'
import { TenantEncryptionSubscriber } from '../subscriber'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { createEncryptionMapsExecutor } from './fixtures/encryptionMapsTable'

const TENANT_ID = 'tenant-replay-14953'
const ORG_A = 'org-a-14953'
const ORG_B = 'org-b-14953'
const COMPANY_ENTITY = 'customers:customer_entity'
const PORTAL_USER_ENTITY = 'customer_accounts:customer_user'
const WEBHOOK_ENTITY = 'webhooks:webhook'
const TENANT_KEY = Buffer.alloc(32, 91).toString('base64')

function createTestService() {
  const mapRows = [
    {
      entity_id: COMPANY_ENTITY,
      tenant_id: TENANT_ID,
      organization_id: null,
      fields_json: [
        { field: 'display_name' },
        { field: 'description' },
      ],
    },
    {
      entity_id: PORTAL_USER_ENTITY,
      tenant_id: TENANT_ID,
      organization_id: null,
      fields_json: [
        { field: 'display_name' },
        { field: 'email' },
      ],
    },
    {
      entity_id: WEBHOOK_ENTITY,
      tenant_id: TENANT_ID,
      organization_id: null,
      fields_json: [
        { field: 'secret' },
      ],
    },
  ]

  const em = {
    execute: createEncryptionMapsExecutor(() => mapRows),
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }

  const kms: KmsService = {
    isHealthy: () => true,
    async getTenantDek(tenantId: string): Promise<TenantDek | null> {
      if (tenantId !== TENANT_ID) return null
      return { tenantId, key: TENANT_KEY, fetchedAt: Date.now() }
    },
    async createTenantDek(tenantId: string): Promise<TenantDek | null> {
      return this.getTenantDek(tenantId)
    },
  }

  const service = new TenantDataEncryptionService(em as never, { kms, isolatedKeyCache: true })
  return { em, service, subscriber: new TenantEncryptionSubscriber(service) }
}

describe('AAD-bound ciphertext & replay prevention (#14953)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    registerEntityIds({
      customers: { customer_entity: COMPANY_ENTITY },
      customer_accounts: { customer_user: PORTAL_USER_ENTITY },
      webhooks: { webhook: WEBHOOK_ENTITY },
    })
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it('seals new entity writes with v2 AAD and prevents cross-field replay on the same entity', async () => {
    const { service } = createTestService()
    const secretText = 'Confidential Org A company description'
    const recordId = '11111111-1111-4111-8111-111111111111'

    const sealed = await service.encryptEntityPayload(
      COMPANY_ENTITY,
      { id: recordId, description: secretText },
      TENANT_ID,
      ORG_A,
    )
    const ciphertext = sealed.description as string
    expect(parseEncryptedPayload(ciphertext)?.version).toBe('v2')

    // Legitimate read in original place returns cleartext.
    const ownRead = await service.decryptEntityPayload(
      COMPANY_ENTITY,
      { id: recordId, description: ciphertext },
      TENANT_ID,
      ORG_A,
    )
    expect(ownRead.description).toBe(secretText)

    // Saving the copied ciphertext into another field of the same entity fails closed.
    await expect(
      service.encryptEntityPayload(
        COMPANY_ENTITY,
        { id: recordId, display_name: ciphertext },
        TENANT_ID,
        ORG_A,
      ),
    ).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })

    // Even if written directly to storage in another field, reading it MUST NOT return cleartext.
    const wrongFieldRead = await service.decryptEntityPayload(
      COMPANY_ENTITY,
      { id: recordId, display_name: ciphertext },
      TENANT_ID,
      ORG_A,
    )
    expect(wrongFieldRead.display_name).not.toBe(secretText)
  })

  it('prevents copying a webhook signing secret into a portal user display_name in the same tenant', async () => {
    const { service } = createTestService()
    const webhookSecret = 'whsec_super_secret_signing_key_12345'

    const sealedWebhook = await service.encryptEntityPayload(
      WEBHOOK_ENTITY,
      { id: 'wh-1', secret: webhookSecret },
      TENANT_ID,
      ORG_A,
    )
    const ciphertext = sealedWebhook.secret as string
    expect(parseEncryptedPayload(ciphertext)?.version).toBe('v2')

    // Attacker tries to save the webhook secret ciphertext into their own portal profile.
    await expect(
      service.encryptEntityPayload(
        PORTAL_USER_ENTITY,
        { id: 'portal-user-1', display_name: ciphertext },
        TENANT_ID,
        ORG_B,
      ),
    ).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })

    // Direct storage replay also cannot decrypt in the target entity.
    const portalRead = await service.decryptEntityPayload(
      PORTAL_USER_ENTITY,
      { id: 'portal-user-1', display_name: ciphertext },
      TENANT_ID,
      ORG_B,
    )
    expect(portalRead.display_name).not.toBe(webhookSecret)
  })

  it('prevents copying a company description from Organization A to another company record in Organization B', async () => {
    const { em, subscriber, service } = createTestService()
    const secretText = 'Org A private merger terms'

    const companyMeta = {
      className: 'CustomerEntity',
      tableName: 'customer_entities',
      primaryKeys: ['id'],
      properties: {
        id: { name: 'id', fieldName: 'id', type: 'uuid', defaultRaw: 'gen_random_uuid()' },
        tenantId: { name: 'tenantId', fieldName: 'tenant_id' },
        organizationId: { name: 'organizationId', fieldName: 'organization_id' },
        displayName: { name: 'displayName', fieldName: 'display_name' },
        description: { name: 'description', fieldName: 'description' },
      },
    }

    // Step 1: Create Company A in Organization A (id starts undefined, assigned before sealing).
    const companyA: Record<string, unknown> = {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      displayName: 'Org A Co',
      description: secretText,
    }
    const changeSetA = { payload: { display_name: 'Org A Co', description: secretText } }
    await subscriber.beforeCreate({ entity: companyA, meta: companyMeta, em, changeSet: changeSetA } as never)

    expect(typeof companyA.id).toBe('string')
    expect((companyA.id as string).length).toBeGreaterThan(10)
    expect(changeSetA.payload).toHaveProperty('id', companyA.id)
    const stolenCiphertext = companyA.description as string
    expect(parseEncryptedPayload(stolenCiphertext)?.version).toBe('v2')

    // Legitimate read of Company A succeeds.
    const companyARead = await service.decryptEntityPayload(
      COMPANY_ENTITY,
      { id: companyA.id, description: stolenCiphertext },
      TENANT_ID,
      ORG_A,
    )
    expect(companyARead.description).toBe(secretText)

    // Step 2: Attacker in Organization B tries to create Company B with Company A's ciphertext.
    const companyB: Record<string, unknown> = {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      displayName: 'Org B Attacker Co',
      description: stolenCiphertext,
    }
    const changeSetB = { payload: { display_name: 'Org B Attacker Co', description: stolenCiphertext } }
    await expect(
      subscriber.beforeCreate({ entity: companyB, meta: companyMeta, em, changeSet: changeSetB } as never),
    ).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })

    // Step 3: Even if stored directly on Company B (same entity, same field, different record id), read MUST NOT decrypt.
    const companyBRead = await service.decryptEntityPayload(
      COMPANY_ENTITY,
      { id: '22222222-2222-4222-8222-222222222222', description: stolenCiphertext },
      TENANT_ID,
      ORG_B,
    )
    expect(companyBRead.description).not.toBe(secretText)
  })

  it('rejects replaying a legacy v1 ciphertext on ORM create and update while keeping legacy v1 reads working', async () => {
    const { em, subscriber, service } = createTestService()
    const legacySecret = 'Legacy v1 Org A secret'
    const legacyV1 = encryptWithAesGcm(legacySecret, TENANT_KEY).raw

    const companyMeta = {
      className: 'CustomerEntity',
      tableName: 'customer_entities',
      primaryKeys: ['id'],
      properties: {
        id: { name: 'id', fieldName: 'id', type: 'uuid', defaultRaw: 'gen_random_uuid()' },
        tenantId: { name: 'tenantId', fieldName: 'tenant_id' },
        organizationId: { name: 'organizationId', fieldName: 'organization_id' },
        description: { name: 'description', fieldName: 'description' },
      },
    }

    // Backward compatibility: existing legacy v1 ciphertext still decrypts on read.
    const loaded: Record<string, unknown> = {
      id: 'legacy-row-1',
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      description: legacyV1,
    }
    await subscriber.onLoad({ entity: loaded, meta: companyMeta, em } as never)
    expect(loaded.description).toBe(legacySecret)

    // Saving a newly created record containing a stolen legacy v1 ciphertext is rejected.
    const attackerCreate: Record<string, unknown> = {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      description: legacyV1,
    }
    await expect(
      subscriber.beforeCreate({
        entity: attackerCreate,
        meta: companyMeta,
        em,
        changeSet: { payload: { description: legacyV1 } },
      } as never),
    ).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })

    // Updating an existing record with a newly injected legacy v1 ciphertext is also rejected.
    const attackerUpdate: Record<string, unknown> = {
      id: 'attacker-row-2',
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      description: legacyV1,
      __helper: { __originalEntityData: { id: 'attacker-row-2', description: 'previous plaintext' } },
    }
    await expect(
      subscriber.beforeUpdate({
        entity: attackerUpdate,
        meta: companyMeta,
        em,
        changeSet: { payload: { description: legacyV1 } },
      } as never),
    ).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })

    // Updating a legitimate row with plaintext upgrades its storage from v1 to v2 with AAD.
    const legitimateRow: Record<string, unknown> = {
      id: 'legacy-row-1',
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      description: 'Updated description',
      __helper: { __originalEntityData: { id: 'legacy-row-1', description: legacySecret } },
    }
    const updateChangeSet = { payload: { description: 'Updated description' } }
    await subscriber.beforeUpdate({
      entity: legitimateRow,
      meta: companyMeta,
      em,
      changeSet: updateChangeSet,
    } as never)
    expect(isEncryptedPayloadShape(legitimateRow.description)).toBe(true)
    expect(parseEncryptedPayload(legitimateRow.description)?.version).toBe('v2')
    const reread = await service.decryptEntityPayload(
      COMPANY_ENTITY,
      { id: 'legacy-row-1', description: legitimateRow.description },
      TENANT_ID,
      ORG_A,
    )
    expect(reread.description).toBe('Updated description')
  })

  it('allows internal process pre-sealing (e.g. setup-app / SignInActivityService) while blocking replay into a second record', async () => {
    const { service, subscriber, em } = createTestService()
    const companyMeta = {
      className: 'CustomerEntity',
      tableName: 'customer_entities',
      primaryKeys: ['id'],
      properties: {
        id: { name: 'id', fieldName: 'id', type: 'uuid', defaultRaw: 'gen_random_uuid()' },
        tenantId: { name: 'tenantId', fieldName: 'tenant_id', type: 'uuid' },
        organizationId: { name: 'organizationId', fieldName: 'organization_id', type: 'uuid' },
        description: { name: 'description', fieldName: 'description', type: 'text' },
      },
    } as never
    const preSealed = await service.encryptEntityPayload(
      COMPANY_ENTITY,
      { description: 'internal-presealed-value' },
      TENANT_ID,
      ORG_A,
    )
    const recordA: Record<string, unknown> = {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
      description: preSealed.description,
    }
    const changeSetA = { payload: { tenant_id: TENANT_ID, organization_id: ORG_A, description: preSealed.description } }
    await subscriber.beforeCreate({
      entity: recordA,
      meta: companyMeta,
      em,
      changeSet: changeSetA,
    } as never)
    expect(typeof recordA.id).toBe('string')
    expect(typeof recordA.description).toBe('string')
    expect(recordA.description).not.toBe(preSealed.description)

    const readA = await service.decryptEntityPayload(
      COMPANY_ENTITY,
      { id: recordA.id, description: recordA.description },
      TENANT_ID,
      ORG_A,
    )
    expect(readA.description).toBe('internal-presealed-value')

    const recordB: Record<string, unknown> = {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
      description: preSealed.description,
    }
    await expect(
      subscriber.beforeCreate({
        entity: recordB,
        meta: companyMeta,
        em,
        changeSet: { payload: { description: preSealed.description } },
      } as never),
    ).rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })
  })

  it('never double-unwraps a v1 inner ciphertext nested inside an attacker v2 envelope', async () => {
    const { service } = createTestService()
    const victimV1 = encryptWithAesGcm('victim-legacy-secret', TENANT_KEY).value
    const attackerRecordId = '33333333-3333-4333-8333-333333333333'
    const outerV2 = encryptWithAesGcm(victimV1, TENANT_KEY, {
      version: 'v2',
      aad: { tenantId: TENANT_ID, entityId: COMPANY_ENTITY, field: 'description', recordId: attackerRecordId },
    }).value

    const decrypted = await service.decryptEntityPayload(
      COMPANY_ENTITY,
      { id: attackerRecordId, description: outerV2 },
      TENANT_ID,
      ORG_B,
    )
    expect(decrypted.description).toBe(victimV1)
    expect(decrypted.description).not.toBe('victim-legacy-secret')
  })
})
