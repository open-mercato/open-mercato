import type { ModuleEncryptionMap } from '../../../modules/encryption'
import { encryptWithAesGcm, isEncryptedPayloadShape } from '../aes'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { createEncryptionMapsExecutor, type EncryptionMapRow } from './fixtures/encryptionMapsTable'

const ENTITY_ID = 'audit_logs:action_log'
const TENANT_ID = 'tenant-locked-rules'
const key = Buffer.alloc(32, 7).toString('base64')
const declaredMaps: ModuleEncryptionMap[] = [
  { entityId: ENTITY_ID, fields: [{ field: 'command_payload' }, { field: 'context_json' }] },
  { entityId: 'people:person', fields: [{ field: 'email', hashField: 'email_hash' }] },
]

const originalEnv = process.env

beforeEach(() => { process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'true' } })
afterEach(() => { process.env = originalEnv })

function makeService(rows: EncryptionMapRow[], defaultEncryptionMaps: ModuleEncryptionMap[] = declaredMaps) {
  const em = { execute: jest.fn(createEncryptionMapsExecutor(() => rows)) }
  return new TenantDataEncryptionService(em as never, {
    isolatedKeyCache: true,
    defaultEncryptionMaps,
    kms: {
      isHealthy: () => true,
      getTenantDek: async (tenantId: string) => ({ tenantId, key, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
    },
  })
}

function storedMap(fields: unknown, entityId = ENTITY_ID): EncryptionMapRow {
  return { entity_id: entityId, tenant_id: TENANT_ID, organization_id: null, fields_json: fields }
}

const storedRules = [{ field: 'command_payload' }, { field: 'action_type', hashField: 'actor_user_id' }]
const row = { command_payload: 'payload', context_json: 'context', action_type: 'edit', actor_user_id: 'user-1' }

describe('entities whose encryption settings a tenant cannot change', () => {
  it('encrypts the declared fields and leaves every other column as written', async () => {
    const saved = await makeService([storedMap(storedRules)]).encryptEntityPayload(ENTITY_ID, { ...row }, TENANT_ID)

    expect(isEncryptedPayloadShape(saved.command_payload)).toBe(true)
    expect(isEncryptedPayloadShape(saved.context_json)).toBe(true)
    expect(saved).toMatchObject({ action_type: 'edit', actor_user_id: 'user-1' })
  })

  it('applies the same rules to the decision taken before a flush', async () => {
    const service = makeService([storedMap(storedRules)])
    const decision = await service.resolveWriteDecision(ENTITY_ID, { ...row }, { tenantId: TENANT_ID })
    const sealed = await service.sealWithWriteDecision(ENTITY_ID, { ...row }, { tenantId: TENANT_ID }, decision)

    expect([...decision.fields].sort()).toEqual(['command_payload', 'context_json'])
    expect(isEncryptedPayloadShape(sealed.context_json)).toBe(true)
    expect(sealed).toMatchObject({ action_type: 'edit', actor_user_id: 'user-1' })
  })

  it('reports no lookup hash column the module does not declare', async () => {
    await expect(makeService([storedMap(storedRules)]).getLookupHashRules(ENTITY_ID, TENANT_ID, null)).resolves.toEqual([])
  })

  it('still opens values sealed under a stored rule and values sealed under the declaration', async () => {
    const service = makeService([storedMap(storedRules)])
    const sealedEarlier = encryptWithAesGcm('edit', key).value
    const opened = await service.decryptEntityPayload(
      ENTITY_ID,
      { action_type: sealedEarlier, context_json: encryptWithAesGcm('context', key).value },
      TENANT_ID,
    )

    expect(opened).toEqual({ action_type: 'edit', context_json: 'context' })
  })

  it('does not start encrypting a scope without a stored map', async () => {
    await expect(makeService([]).encryptEntityPayload(ENTITY_ID, { ...row }, TENANT_ID)).resolves.toEqual(row)
  })

  it('keeps the stored fields encrypted without hash columns when the declaration is not registered', async () => {
    const saved = await makeService([storedMap(storedRules)], []).encryptEntityPayload(ENTITY_ID, { ...row }, TENANT_ID)

    expect(isEncryptedPayloadShape(saved.command_payload)).toBe(true)
    expect(saved).toMatchObject({ context_json: 'context', actor_user_id: 'user-1' })
  })
})

it('keeps applying stored rules to every other entity', async () => {
  const service = makeService([storedMap([{ field: 'nickname' }, { field: 'email', hashField: 'email_hash' }], 'people:person')])
  const saved = await service.encryptEntityPayload('people:person', { nickname: 'Jo', email: 'jo@example.com' }, TENANT_ID)

  expect(isEncryptedPayloadShape(saved.nickname)).toBe(true)
  expect(isEncryptedPayloadShape(saved.email)).toBe(true)
  expect(saved.email_hash).toEqual(expect.any(String))
})
