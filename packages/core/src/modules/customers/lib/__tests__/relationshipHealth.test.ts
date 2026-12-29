import { MetadataStorage } from '@mikro-orm/core'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { renderDictionaryIcon } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { mapDictionaryKind } from '../../api/dictionaries/context'
import { CustomerEntity } from '../../data/entities'
import { defaultEncryptionMaps } from '../../encryption'
import { CUSTOMER_DICTIONARY_KINDS } from '../dictionaries'
import { CUSTOMER_DICTIONARY_DEFAULTS } from '../dictionaryDefaults'
import { applyRelationshipHealth } from '../relationshipHealth'
import {
  normalizeRelationshipHealth,
  relationshipHealthEquals,
  RELATIONSHIP_HEALTH_DEFAULTS,
  RELATIONSHIP_HEALTH_KIND,
  RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
  RELATIONSHIP_HEALTH_MAX_LENGTH,
  RELATIONSHIP_HEALTH_ROUTE_KIND,
} from '../relationshipHealthConstants'

describe('relationship health', () => {
  it('registers the builtin dictionary separately from a hyphenated custom kind', () => {
    expect(RELATIONSHIP_HEALTH_LEGACY_CF_KEY).toBe('relationship_health')
    expect(CUSTOMER_DICTIONARY_KINDS).toContain(RELATIONSHIP_HEALTH_ROUTE_KIND)
    expect(mapDictionaryKind(RELATIONSHIP_HEALTH_ROUTE_KIND)).toEqual({
      kind: 'relationship_health', mappedKind: 'relationship_health',
    })
    expect(mapDictionaryKind('relationship-health').mappedKind).toBe('relationship-health')
    expect(CUSTOMER_DICTIONARY_DEFAULTS[RELATIONSHIP_HEALTH_KIND]).toEqual(RELATIONSHIP_HEALTH_DEFAULTS)
    expect(RELATIONSHIP_HEALTH_DEFAULTS.map(({ value, label }) => [value, label])).toEqual([
      ['healthy', 'Healthy'], ['monitor', 'Monitor'], ['at_risk', 'At risk'],
    ])
    for (const { color, icon } of RELATIONSHIP_HEALTH_DEFAULTS) {
      expect(color).toMatch(/^#[a-f0-9]{6}$/i)
      expect(renderDictionaryIcon(icon)).not.toBeNull()
    }
  })

  it.each([null, undefined, '', ' \t\n ', 42, false, {}, ['healthy']])('normalizes %j to null', (value) => {
    expect(normalizeRelationshipHealth(value)).toBeNull()
  })

  it('trims without changing case or truncating input before validation', () => {
    expect(RELATIONSHIP_HEALTH_MAX_LENGTH).toBe(150)
    const token = 'A'.repeat(RELATIONSHIP_HEALTH_MAX_LENGTH + 1)
    expect(normalizeRelationshipHealth(`  ${token}  `)).toBe(token)
    const entity = new CustomerEntity()
    applyRelationshipHealth(entity, token)
    expect(entity.relationshipHealth).toBe(token)
    expect(entity.relationshipHealthHash).toBe(hashForLookup(token))
  })

  it.each([
    [' MoNiTor ', 'monitor', true],
    [null, '  ', true],
    [undefined, 12, true],
    [null, 'healthy', false],
    ['at_risk', 'at risk', false],
  ] as const)('compares %j with %j after normalization', (left, right, expected) => {
    expect(relationshipHealthEquals(left, right)).toBe(expected)
    expect(relationshipHealthEquals(right, left)).toBe(expected)
  })

  it('hides the lookup hash from ORM serialization and indexes it within the tenant and organization', () => {
    const metadata = Object.values(MetadataStorage.getMetadata()).find((entry) => entry.className === CustomerEntity.name)
    expect(metadata?.properties.relationshipHealth).toMatchObject({
      fieldName: 'relationship_health', type: 'text', nullable: true,
    })
    expect(metadata?.properties.relationshipHealthHash).toMatchObject({
      fieldName: 'relationship_health_hash', type: 'text', nullable: true, hidden: true,
    })
    expect(metadata?.indexes).toContainEqual(expect.objectContaining({
      name: 'customer_entities_relationship_health_hash_idx',
      properties: ['tenantId', 'organizationId', 'relationshipHealthHash'],
    }))
  })

  it('requires a keyed lookup hash when the field is encrypted', () => {
    const map = defaultEncryptionMaps.find(({ entityId }) => entityId === 'customers:customer_entity')
    expect(map?.fields).toContainEqual({
      field: 'relationship_health', hashField: 'relationship_health_hash', requireKeyedHash: true,
    })
  })
})

describe('applyRelationshipHealth', () => {
  afterEach(() => jest.restoreAllMocks())

  it('preserves display case and maintains the same context-free hash across case changes', () => {
    jest.replaceProperty(process, 'env', { ...process.env, LOOKUP_HASH_PEPPER: 'customer-health-test-pepper' })
    const entity = new CustomerEntity()
    applyRelationshipHealth(entity, '  At_RiSk  ')
    const hash = hashForLookup('at_risk')
    expect(hash).toMatch(/^v2:/)
    expect(entity.relationshipHealth).toBe('At_RiSk')
    expect(entity.relationshipHealthHash).toBe(hash)
    applyRelationshipHealth(entity, 'AT_RISK')
    expect(entity.relationshipHealthHash).toBe(hash)
    applyRelationshipHealth(entity, 'healthy')
    expect(entity.relationshipHealthHash).toBe(hashForLookup('healthy'))
  })

  it.each([null, '', '   '])('clears the value and the hash for %j', (value) => {
    const entity = new CustomerEntity()
    applyRelationshipHealth(entity, 'monitor')
    applyRelationshipHealth(entity, value)
    expect(entity.relationshipHealth).toBeNull()
    expect(entity.relationshipHealthHash).toBeNull()
  })
})
