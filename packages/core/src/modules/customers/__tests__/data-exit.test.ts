import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { hashForLookup, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import customersDataExit from '../data-exit'
import customersEncryptionMaps from '../encryption'
import { applyRelationshipHealth } from '../lib/relationshipHealth'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadCustomersOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `customers:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function createEncryptionService() {
  const key = crypto.randomBytes(32).toString('base64')
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return customersEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, { kms, defaultEncryptionMaps: customersEncryptionMaps })
}

describe('customers data-exit GDPR return declaration', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      LOOKUP_HASH_PEPPER: 'customer-data-exit-test-pepper',
    })
  })

  afterEach(() => jest.restoreAllMocks())

  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('customers', customersDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'customers', declaration: customersDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('customers')

    // Preserve standard table-json Data Exit behavior: no strategies replacing tables and no broad table exclusions.
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'customers:customer_entity': ['primary_email_hash', 'primary_phone_digits_hash', 'relationship_health_hash'],
      'customers:customer_company_profile': ['domain_hash'],
      'customers:customer_company_identifier': ['value_hash'],
      'customers:customer_email_thread_summary': ['message_set_digest'],
    })
  })

  it('covers 100% of customers ORM entities and migration snapshot tables with exact column parity and safe policies', () => {
    const { entities, snapshotTables } = loadCustomersOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities.length).toBeGreaterThanOrEqual(27)

    const declaredEntities = customersDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = customersDataExit.exclude ?? {}
    const expectedIds = entities.map((entry) => entry.entityId).sort()
    const coveredIds = Array.from(new Set([...Object.keys(declaredEntities), ...Object.keys(excludedEntities)])).sort()
    expect(coveredIds).toEqual(expectedIds)

    const hashFieldsByEntity = new Map<string, Set<string>>()
    for (const map of customersEncryptionMaps) {
      const hashes = new Set(
        map.fields.flatMap((field) => (field.hashField ? [field.hashField] : [])),
      )
      hashFieldsByEntity.set(map.entityId, hashes)
    }

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      const entityHashes = hashFieldsByEntity.get(entry.entityId) ?? new Set<string>()

      // Every allowlisted top-level field must exist in the snapshot, never be tenant_id,
      // never be a secret/hash column, and never dump a json/jsonb column wholesale.
      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(entityHashes.has(field)).toBe(false)
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }

      // Every allowNestedPaths column must exist, be json/jsonb, and contain no secret-like segments.
      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }

      // Every denyFields entry must reference a real column.
      for (const denied of customersDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }
    }
  })

  it('returns contact values and delivery provenance without internal normalization fields or tenant IDs', async () => {
    const encryption = createEncryptionService()
    const entityId = 'customers:customer_contact_point'
    const contact = {
      organization_id: ORG_ID,
      entity_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      kind: 'email',
      value: 'Alicja@example.com',
      is_primary: false,
      delivery_source: 'mail provider',
      deleted_at: '2026-12-01T10:00:00.000Z',
    }
    const encrypted = await encryption.encryptEntityPayload(entityId, {
      ...contact,
      tenant_id: TENANT_ID,
      normalized_value: 'alicja@example.com',
      normalization_state: 'valid',
    }, TENANT_ID, ORG_ID)
    expect(isEncryptedPayloadShape(encrypted.value)).toBe(true)
    expect(isEncryptedPayloadShape(encrypted.delivery_source)).toBe(true)
    const decrypted = await encryption.decryptEntityPayload(entityId, encrypted, TENANT_ID, ORG_ID)
    const policy = customersDataExit.gdprReturn!.entities![entityId]
    expect(projectGdprReturnRecord(decrypted, policy).projected).toEqual(contact)
  })

  it('stores the helper digest only when keyed and clears it on a null encrypted write', async () => {
    const encryption = createEncryptionService()
    const entity = { relationshipHealth: null, relationshipHealthHash: null }
    const encrypt = () => encryption.encryptEntityPayload('customers:customer_entity', entity, TENANT_ID, ORG_ID)
    applyRelationshipHealth(entity, ' Monitor ')
    const encrypted = await encrypt()
    expect(isEncryptedPayloadShape(encrypted.relationshipHealth)).toBe(true)
    expect(encrypted.relationshipHealthHash).toBe(entity.relationshipHealthHash)
    applyRelationshipHealth(entity, null)
    expect(await encrypt()).toMatchObject({ relationshipHealth: null, relationshipHealthHash: null })

    delete process.env.LOOKUP_HASH_PEPPER
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    applyRelationshipHealth(entity, 'monitor')
    expect(entity.relationshipHealthHash).toBe(hashForLookup('monitor'))
    const withoutPepper = await encrypt()
    expect(isEncryptedPayloadShape(withoutPepper.relationshipHealth)).toBe(true)
    expect(withoutPepper.relationshipHealthHash).toBeNull()
  })

  it('projects decrypted customer_entity and company profile fields while omitting lookup hashes and tenant_id', async () => {
    const encryption = createEncryptionService()

    const encryptedEntity = await encryption.encryptEntityPayload(
      'customers:customer_entity',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        kind: 'person',
        display_name: 'Alicja Kowalska',
        description: 'VIP enterprise account',
        primary_email: 'alicja@example.com',
        primary_phone: '+48 600 111 222',
        primary_phone_digits_hash: 'hmac-phone-digest-secret',
        relationship_health: 'at_risk',
        next_interaction_name: 'Renewal call',
        status: 'active',
        is_active: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedEntity.display_name)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedEntity.primary_email)).toBe(true)
    expect(typeof encryptedEntity.primary_email_hash).toBe('string')
    expect(isEncryptedPayloadShape(encryptedEntity.relationship_health)).toBe(true)
    expect(encryptedEntity.relationship_health_hash).toBe(hashForLookup('at_risk'))

    const decryptedEntity = await encryption.decryptEntityPayload(
      'customers:customer_entity',
      encryptedEntity,
      TENANT_ID,
      ORG_ID,
    )
    const entityPolicy = customersDataExit.gdprReturn!.entities!['customers:customer_entity']
    const entityProjected = projectGdprReturnRecord(decryptedEntity, entityPolicy)

    expect(entityProjected.projected).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      kind: 'person',
      display_name: 'Alicja Kowalska',
      description: 'VIP enterprise account',
      primary_email: 'alicja@example.com',
      primary_phone: '+48 600 111 222',
      relationship_health: 'at_risk',
      next_interaction_name: 'Renewal call',
      status: 'active',
      is_active: true,
    })
    expect(entityProjected.omittedFields).toEqual(
      expect.arrayContaining(['primary_email_hash', 'primary_phone_digits_hash', 'relationship_health_hash', 'tenant_id']),
    )
    const serializedEntity = JSON.stringify(entityProjected.projected)
    expect(serializedEntity).not.toContain('hmac-phone-digest-secret')
    expect(serializedEntity).not.toContain(String(encryptedEntity.primary_email_hash))
    expect(serializedEntity).not.toContain(String(encryptedEntity.relationship_health_hash))
    expect(serializedEntity).not.toContain(TENANT_ID)

    const encryptedCompany = await encryption.encryptEntityPayload(
      'customers:customer_company_profile',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        entity_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        legal_name: 'Acme Sp. z o.o.',
        brand_name: 'Acme',
        domain: 'acme.example',
        website_url: 'https://acme.example',
        industry: 'manufacturing',
        tax_id: 'PL1234567890',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(typeof encryptedCompany.domain_hash).toBe('string')
    const decryptedCompany = await encryption.decryptEntityPayload(
      'customers:customer_company_profile',
      encryptedCompany,
      TENANT_ID,
      ORG_ID,
    )
    const companyProjected = projectGdprReturnRecord(
      decryptedCompany,
      customersDataExit.gdprReturn!.entities!['customers:customer_company_profile'],
    )
    expect(companyProjected.projected).toMatchObject({
      legal_name: 'Acme Sp. z o.o.',
      domain: 'acme.example',
      tax_id: 'PL1234567890',
    })
    expect(companyProjected.omittedFields).toEqual(expect.arrayContaining(['domain_hash', 'tenant_id']))
    expect(JSON.stringify(companyProjected.projected)).not.toContain(String(encryptedCompany.domain_hash))
  })

  it('projects decrypted addresses, interactions, and dictionary behaviors while omitting opaque payloads and unreviewed leaves', async () => {
    const encryption = createEncryptionService()

    const encryptedAddress = await encryption.encryptEntityPayload(
      'customers:customer_address',
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        entity_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        name: 'HQ',
        recipient_name: 'Alicja Kowalska',
        phone: '+48 600 111 222',
        address_line1: 'Marszalkowska 10',
        city: 'Warsaw',
        postal_code: '00-001',
        country: 'PL',
        is_primary: true,
        custom_values: { gateCode: 'SECRET_GATE_9999' },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedAddress = await encryption.decryptEntityPayload(
      'customers:customer_address',
      encryptedAddress,
      TENANT_ID,
      ORG_ID,
    )
    const addressProjected = projectGdprReturnRecord(
      decryptedAddress,
      customersDataExit.gdprReturn!.entities!['customers:customer_address'],
    )
    expect(addressProjected.projected).toMatchObject({
      recipient_name: 'Alicja Kowalska',
      phone: '+48 600 111 222',
      address_line1: 'Marszalkowska 10',
      city: 'Warsaw',
      country: 'PL',
    })
    expect(addressProjected.omittedFields).toEqual(expect.arrayContaining(['custom_values', 'tenant_id']))
    expect(JSON.stringify(addressProjected.projected)).not.toContain('SECRET_GATE_9999')

    const encryptedInteraction = await encryption.encryptEntityPayload(
      'customers:customer_interaction',
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        entity_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        interaction_type: 'meeting',
        title: 'Quarterly review',
        body: 'Discussed contract renewal',
        status: 'done',
        participants: [{ name: 'Bob', email: 'bob@example.com' }],
        linked_entities: [{ id: 'ent-1', type: 'deal', label: 'Renewal' }],
        guest_permissions: {
          canInviteOthers: false,
          canModify: true,
          canSeeList: true,
          internalDebugFlag: 'UNREVIEWED_GUEST_FLAG',
        },
        pinned: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedInteraction = await encryption.decryptEntityPayload(
      'customers:customer_interaction',
      encryptedInteraction,
      TENANT_ID,
      ORG_ID,
    )
    const interactionProjected = projectGdprReturnRecord(
      decryptedInteraction,
      customersDataExit.gdprReturn!.entities!['customers:customer_interaction'],
    )
    expect(interactionProjected.projected).toMatchObject({
      title: 'Quarterly review',
      body: 'Discussed contract renewal',
      guest_permissions: {
        canInviteOthers: false,
        canModify: true,
        canSeeList: true,
      },
    })
    expect(interactionProjected.omittedFields).toEqual(
      expect.arrayContaining(['linked_entities', 'participants', 'tenant_id']),
    )
    expect(interactionProjected.omittedNestedPaths).toEqual(['guest_permissions.internalDebugFlag'])
    expect(JSON.stringify(interactionProjected.projected)).not.toContain('UNREVIEWED_GUEST_FLAG')
    expect(JSON.stringify(interactionProjected.projected)).not.toContain('bob@example.com')

    const dictProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        kind: 'activity_type',
        value: 'meeting',
        normalized_value: 'meeting',
        label: 'Meeting',
        activity_type_behavior: {
          schemaVersion: 1,
          baseKind: 'meeting',
          selectable: true,
          order: 10,
          fields: {
            endTime: true,
            allDay: false,
            recurrence: true,
            location: 'location',
            people: 'attendees',
            priority: false,
            resources: true,
            unreviewedToggle: true,
          },
          customFieldsetIds: ['fs-1', 'fs-2'],
          internalHandler: 'DO_NOT_EXPORT',
        },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      customersDataExit.gdprReturn!.entities!['customers:customer_dictionary_entry'],
    )
    expect(dictProjected.projected.activity_type_behavior).toEqual({
      schemaVersion: 1,
      baseKind: 'meeting',
      selectable: true,
      order: 10,
      fields: {
        endTime: true,
        allDay: false,
        recurrence: true,
        location: 'location',
        people: 'attendees',
        priority: false,
        resources: true,
      },
      customFieldsetIds: ['fs-1', 'fs-2'],
    })
    expect(dictProjected.omittedNestedPaths).toEqual([
      'activity_type_behavior.fields.unreviewedToggle',
      'activity_type_behavior.internalHandler',
    ])

    const settingsProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        address_format: 'street_first',
        stuck_threshold_days: 21,
        dictionary_sort_modes: { source: 'alpha', customKind: 'manual' },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      customersDataExit.gdprReturn!.entities!['customers:customer_settings'],
    )
    expect(settingsProjected.projected).toMatchObject({
      address_format: 'street_first',
      stuck_threshold_days: 21,
    })
    expect(settingsProjected.omittedFields).toEqual(['dictionary_sort_modes', 'tenant_id'])

    // Parent-scoped join table without organization_id / tenant_id projects cleanly.
    const dealPersonProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5',
        deal_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        person_entity_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        role: 'decision_maker',
        is_primary: true,
        created_at: '2026-12-01T10:00:00.000Z',
        extra_unreviewed: 'OMIT_ME',
      },
      customersDataExit.gdprReturn!.entities!['customers:customer_deal_person_link'],
    )
    expect(dealPersonProjected.projected).toEqual({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5',
      deal_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      person_entity_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      role: 'decision_maker',
      is_primary: true,
      created_at: '2026-12-01T10:00:00.000Z',
    })
    expect(dealPersonProjected.omittedFields).toEqual(['extra_unreviewed'])

    // Person profile GDPR return includes do_not_contact and do_not_email suppression flags.
    const personProfileProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb6',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        entity_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        first_name: 'Alicja',
        last_name: 'Kowalska',
        do_not_contact: true,
        do_not_email: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      customersDataExit.gdprReturn!.entities!['customers:customer_person_profile'],
    )
    expect(personProfileProjected.projected).toMatchObject({
      first_name: 'Alicja',
      last_name: 'Kowalska',
      do_not_contact: true,
      do_not_email: false,
    })
    expect(personProfileProjected.omittedFields).toEqual(['tenant_id'])
  })
})
