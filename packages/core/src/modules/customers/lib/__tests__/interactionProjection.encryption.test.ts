import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { recomputeNextInteraction } from '../interactionProjection'
import {
  decryptEntityFieldWithAesGcm,
  encryptWithAesGcm,
  generateDek,
  isEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

describe('recomputeNextInteraction encryption AAD re-sealing', () => {
  const prevEnv = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnv
  })

  function buildService(dekKey: string, tenantId: string) {
    const maps = [
      {
        entityId: 'customers:customer_interaction',
        fieldsJson: [{ field: 'title' }],
        tenantId,
        organizationId: null,
        isActive: true,
        deletedAt: null,
      },
      {
        entityId: 'customers:customer_entity',
        fieldsJson: [{ field: 'next_interaction_name' }],
        tenantId,
        organizationId: null,
        isActive: true,
        deletedAt: null,
      },
    ]
    const stubEm = {
      find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) =>
        maps.filter((m) => !where.entityId || m.entityId === where.entityId)),
      findOne: jest.fn(async () => null),
      execute: jest.fn(async (_sql: string, params: unknown[] = []) => {
        const requestedEntityId = typeof params[0] === 'string' ? params[0] : null
        return maps
          .filter((m) => !requestedEntityId || m.entityId === requestedEntityId)
          .map((m) => ({
            entity_id: m.entityId,
            fields_json: m.fieldsJson,
            tenant_id: m.tenantId,
            organization_id: m.organizationId,
            is_active: m.isActive,
            deleted_at: m.deletedAt,
          }))
      }),
    } as unknown as EntityManager
    const kms = {
      isHealthy: () => true,
      getDek: async () => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
      createDek: async () => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
      getTenantDek: async () => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
      createTenantDek: async () => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
    }
    return new TenantDataEncryptionService(stubEm, { kms: kms as any, isolatedKeyCache: true })
  }

  function buildStubEm(candidate: Record<string, unknown> | undefined) {
    let capturedUpdate: Record<string, unknown> | null = null
    const selectChain: Record<string, jest.Mock> = {}
    selectChain.select = jest.fn(() => selectChain)
    selectChain.where = jest.fn(() => selectChain)
    selectChain.orderBy = jest.fn(() => selectChain)
    selectChain.executeTakeFirst = jest.fn(async () => candidate)

    const updateChain: Record<string, jest.Mock> = {}
    updateChain.set = jest.fn((values: Record<string, unknown>) => {
      capturedUpdate = values
      return updateChain
    })
    updateChain.where = jest.fn(() => updateChain)
    updateChain.execute = jest.fn(async () => undefined)

    const db = {
      selectFrom: jest.fn(() => selectChain),
      updateTable: jest.fn(() => updateChain),
    }
    const em = {
      getKysely: () => db,
      find: jest.fn(async () => []),
      execute: jest.fn(async (_sql: string, params: unknown[] = []) => {
        const requestedEntityId = typeof params[0] === 'string' ? params[0] : null
        const allMaps = [
          { entity_id: 'customers:customer_interaction', fields_json: [{ field: 'title' }], tenant_id: null, organization_id: null, is_active: true, deleted_at: null },
          { entity_id: 'customers:customer_entity', fields_json: [{ field: 'next_interaction_name' }], tenant_id: null, organization_id: null, is_active: true, deleted_at: null },
        ]
        return allMaps.filter((m) => !requestedEntityId || m.entity_id === requestedEntityId)
      }),
    } as unknown as EntityManager
    return { em, getCapturedUpdate: () => capturedUpdate }
  }

  it('decrypts interaction title under customer_interaction AAD and re-seals under customer_entity AAD', async () => {
    const dekKey = generateDek()
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const entityId = randomUUID()
    const interactionId = randomUUID()
    const sealedTitle = encryptWithAesGcm('April call', dekKey, {
      aad: {
        tenantId,
        entityId: 'customers:customer_interaction',
        field: 'title',
        recordId: interactionId,
      },
    }).value

    const service = buildService(dekKey, tenantId)
    const { em, getCapturedUpdate } = buildStubEm({
      id: interactionId,
      tenant_id: tenantId,
      organization_id: orgId,
      scheduled_at: new Date('2026-04-01T10:00:00.000Z'),
      title: sealedTitle,
      interaction_type: 'call',
      visibility: 'shared',
      appearance_icon: null,
      appearance_color: null,
    })

    const result = await recomputeNextInteraction(em, entityId, orgId, { encryptionService: service })
    expect(result).toEqual({ nextInteractionId: interactionId })

    const update = getCapturedUpdate()
    expect(update).toBeTruthy()
    const storedName = update?.next_interaction_name
    expect(typeof storedName).toBe('string')
    expect(isEncryptedPayloadShape(storedName)).toBe(true)
    expect(storedName).not.toBe(sealedTitle)

    // Must decrypt under customers:customer_entity.next_interaction_name + entityId
    expect(
      decryptEntityFieldWithAesGcm(storedName as string, dekKey, {
        tenantId,
        entityId: 'customers:customer_entity',
        field: 'next_interaction_name',
        recordId: entityId,
      }),
    ).toBe('April call')

    // Must NOT decrypt under customers:customer_interaction.title
    expect(
      decryptEntityFieldWithAesGcm(storedName as string, dekKey, {
        tenantId,
        entityId: 'customers:customer_interaction',
        field: 'title',
        recordId: interactionId,
      }),
    ).toBeNull()
  })

  it('never leaks or seals a private email title into next_interaction_name', async () => {
    const dekKey = generateDek()
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const entityId = randomUUID()
    const interactionId = randomUUID()
    const sealedTitle = encryptWithAesGcm('Confidential subject', dekKey, {
      aad: {
        tenantId,
        entityId: 'customers:customer_interaction',
        field: 'title',
        recordId: interactionId,
      },
    }).value

    const service = buildService(dekKey, tenantId)
    const { em, getCapturedUpdate } = buildStubEm({
      id: interactionId,
      tenant_id: tenantId,
      organization_id: orgId,
      scheduled_at: new Date('2026-04-01T10:00:00.000Z'),
      title: sealedTitle,
      interaction_type: 'email',
      visibility: 'private',
      appearance_icon: null,
      appearance_color: null,
    })

    await recomputeNextInteraction(em, entityId, orgId, { encryptionService: service })
    expect(getCapturedUpdate()?.next_interaction_name).toBeNull()
  })

  it('never copies or re-seals an unopened ciphertext from customer_interactions into customer_entities', async () => {
    const dekKey = generateDek()
    const otherKey = generateDek()
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const entityId = randomUUID()
    const interactionId = randomUUID()
    const unopenedTitle = encryptWithAesGcm('Sealed under different key', otherKey, {
      aad: {
        tenantId,
        entityId: 'customers:customer_interaction',
        field: 'title',
        recordId: interactionId,
      },
    }).value

    const service = buildService(dekKey, tenantId)
    const { em, getCapturedUpdate } = buildStubEm({
      id: interactionId,
      tenant_id: tenantId,
      organization_id: orgId,
      scheduled_at: new Date('2026-04-01T10:00:00.000Z'),
      title: unopenedTitle,
      interaction_type: 'call',
      visibility: 'shared',
      appearance_icon: null,
      appearance_color: null,
    })

    await recomputeNextInteraction(em, entityId, orgId, { encryptionService: service })
    const storedName = getCapturedUpdate()?.next_interaction_name
    expect(storedName).not.toBe(unopenedTitle)
    // Falls back to interaction_type ('call') re-sealed under customer_entity AAD, never raw ciphertext
    expect(
      decryptEntityFieldWithAesGcm(storedName as string, dekKey, {
        tenantId,
        entityId: 'customers:customer_entity',
        field: 'next_interaction_name',
        recordId: entityId,
      }),
    ).toBe('call')
  })

  it('fails closed during a KMS outage instead of writing plaintext next_interaction_name', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const entityId = randomUUID()
    const interactionId = randomUUID()
    const prevPolicy = process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'reject'
    try {
      const stubEm = {
        find: jest.fn(async () => []),
        findOne: jest.fn(async () => null),
        execute: jest.fn(async (_sql: string, params: unknown[] = []) => {
          const requestedEntityId = typeof params[0] === 'string' ? params[0] : null
          const allMaps = [
            { entity_id: 'customers:customer_interaction', fields_json: [{ field: 'title' }], tenant_id: tenantId, organization_id: null, is_active: true, deleted_at: null },
            { entity_id: 'customers:customer_entity', fields_json: [{ field: 'next_interaction_name' }], tenant_id: tenantId, organization_id: null, is_active: true, deleted_at: null },
          ]
          return allMaps.filter((m) => !requestedEntityId || m.entity_id === requestedEntityId)
        }),
      } as unknown as EntityManager
      const unhealthyKms = {
        isHealthy: () => false,
        getDek: async () => null,
        createDek: async () => null,
        getTenantDek: async () => null,
        createTenantDek: async () => null,
      }
      const service = new TenantDataEncryptionService(stubEm, { kms: unhealthyKms as any, isolatedKeyCache: true })
      const { em, getCapturedUpdate } = buildStubEm({
        id: interactionId,
        tenant_id: tenantId,
        organization_id: orgId,
        scheduled_at: new Date('2026-04-01T10:00:00.000Z'),
        title: null,
        interaction_type: 'call',
        visibility: 'shared',
        appearance_icon: null,
        appearance_color: null,
      })

      await expect(
        recomputeNextInteraction(em, entityId, orgId, { encryptionService: service }),
      ).rejects.toThrow()
      expect(getCapturedUpdate()).toBeNull()
    } finally {
      if (prevPolicy === undefined) delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
      else process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = prevPolicy
    }
  })
})
