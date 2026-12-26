/** @jest-environment node */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const encryptedFind = {
  findWithDecryption: jest.fn(async (): Promise<unknown[]> => []),
  findOneWithDecryption: jest.fn(async (): Promise<unknown> => null),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => encryptedFind)

import {
  ACCESS_SCOPE_RESTRICTION_VALUES_PER_DIMENSION_CAP,
  ACCESS_SCOPE_RESTRICTION_VALUES_PER_GRANT_CAP,
  accessScopeDimensionCreateSchema,
  accessScopeDimensionUpdateSchema,
  accessScopeRestrictionsSchema,
} from '../data/validators'
import { defineDimension, defineRestrictionBinding } from '../lib/declarations'
import { isCustomDimensionCode, resolveDimensionReach } from '../lib/dimensions'
import {
  getAccessScopeDimension,
  listAccessScopeDimensions,
  registerAccessScopeDeclarationEntries,
  resetAccessScopeRegistryForTests,
} from '../lib/registry'
import { validateAccessScopeDeclarations } from '../lib/validation'
import { assertKnownRestrictionDimensions, listAllDimensions } from '../services/dimensionCatalog'
import { listDimensionValues, resolveCallerDimensionReach, type DimensionValueSources } from '../services/dimensionValues'
import { createAccessScopeHelper } from '../services/accessScopeHelper'
import type { GrantorReach } from '../lib/antiEscalation'
import type { AccessScopeDimension } from '../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG = '20000000-0000-4000-8000-00000000000a'
const em = {} as EntityManager

function values(count: number, prefix = 'v'): string[] {
  return Array.from({ length: count }, (_unused, index) => `${prefix}${index}`)
}

function customDimension(overrides: Partial<AccessScopeDimension> = {}): AccessScopeDimension {
  return {
    id: '50000000-0000-4000-8000-000000000001',
    tenantId: TENANT,
    code: 'custom.region',
    label: 'Region',
    valueSource: 'text',
    dictionaryId: null,
    multiValue: true,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  } as AccessScopeDimension
}

function sources(overrides: Partial<DimensionValueSources> = {}): DimensionValueSources {
  return {
    translate: (_key, fallback) => fallback,
    queryEntity: jest.fn(async () => []),
    queryDictionary: jest.fn(async () => []),
    ...overrides,
  }
}

function reachOf(entries: Record<string, { held: boolean; organizations: string[] | null; restrictions: Record<string, string[]> }>): GrantorReach {
  return {
    isSuperAdmin: false,
    forFeature: (feature) => entries[feature] ?? { held: false, organizations: [], restrictions: {} },
  }
}

beforeEach(() => {
  resetAccessScopeRegistryForTests()
  encryptedFind.findWithDecryption.mockReset()
  encryptedFind.findWithDecryption.mockImplementation(async () => [])
})

afterEach(() => {
  resetAccessScopeRegistryForTests()
})

describe('restriction caps', () => {
  it('accepts exactly the per-dimension cap and rejects one more', () => {
    expect(accessScopeRestrictionsSchema.safeParse({ supplier: values(ACCESS_SCOPE_RESTRICTION_VALUES_PER_DIMENSION_CAP) }).success).toBe(true)
    expect(accessScopeRestrictionsSchema.safeParse({ supplier: values(ACCESS_SCOPE_RESTRICTION_VALUES_PER_DIMENSION_CAP + 1) }).success).toBe(false)
  })

  it('rejects a grant whose values exceed the per-grant cap across dimensions', () => {
    const atCap = Object.fromEntries(Array.from({ length: 5 }, (_unused, index) => [`dim_${index}`, values(1000, `d${index}_`)]))
    expect(Object.values(atCap).flat()).toHaveLength(ACCESS_SCOPE_RESTRICTION_VALUES_PER_GRANT_CAP)
    expect(accessScopeRestrictionsSchema.safeParse(atCap).success).toBe(true)
    expect(accessScopeRestrictionsSchema.safeParse({ ...atCap, extra: ['one'] }).success).toBe(false)
  })
})

describe('admin-defined dimension codes', () => {
  it('requires the custom. prefix', () => {
    expect(accessScopeDimensionCreateSchema.safeParse({ code: 'region', label: 'Region', valueSource: 'text' }).success).toBe(false)
    expect(accessScopeDimensionCreateSchema.safeParse({ code: 'custom.', label: 'Region', valueSource: 'text' }).success).toBe(false)
    expect(accessScopeDimensionCreateSchema.safeParse({ code: 'custom.region', label: 'Region', valueSource: 'text' }).success).toBe(true)
    expect(isCustomDimensionCode('custom.region')).toBe(true)
    expect(isCustomDimensionCode('supplier')).toBe(false)
  })

  it('requires a dictionary only for dictionary dimensions', () => {
    expect(accessScopeDimensionCreateSchema.safeParse({ code: 'custom.region', label: 'Region', valueSource: 'dictionary' }).success).toBe(false)
    expect(accessScopeDimensionCreateSchema.safeParse({ code: 'custom.region', label: 'Region', valueSource: 'text', dictionaryId: ORG }).success).toBe(false)
    expect(accessScopeDimensionCreateSchema.safeParse({ code: 'custom.region', label: 'Region', valueSource: 'dictionary', dictionaryId: ORG }).success).toBe(true)
    expect(accessScopeDimensionUpdateSchema.safeParse({ id: ORG, label: 'Area' }).success).toBe(true)
  })

  it('reserves the custom. prefix in code declarations', () => {
    const issues = validateAccessScopeDeclarations([{
      moduleId: 'fixture',
      declarations: { dimensions: [defineDimension({ code: 'custom.region', labelKey: 'x', valueSource: { kind: 'static', values: [] } })] },
    }])
    expect(issues.map((issue) => issue.code)).toEqual(['invalid_dimension_code'])
  })
})

describe('restriction binding declarations', () => {
  const supplier = defineDimension({ code: 'supplier', labelKey: 'x', valueSource: { kind: 'static', values: [] } })

  it('rejects an unknown null policy and duplicate entity/dimension bindings', () => {
    const issues = validateAccessScopeDeclarations([
      {
        moduleId: 'first',
        declarations: {
          dimensions: [supplier],
          bindings: [
            defineRestrictionBinding({ entityId: 'catalog:catalog_product', dimension: 'supplier', column: 'supplier_id' }),
            { kind: 'restriction', entityId: 'catalog:catalog_offer', dimension: 'supplier', column: 'supplier_id', nullPolicy: 'maybe' as 'deny' },
          ],
        },
      },
      {
        moduleId: 'second',
        declarations: { bindings: [defineRestrictionBinding({ entityId: 'catalog:catalog_product', dimension: 'supplier', column: 'supplier_id' })] },
      },
    ])
    expect(issues.map((issue) => `${issue.moduleId}:${issue.code}`).sort((left, right) => left.localeCompare(right))).toEqual([
      'first:invalid_restriction_target',
      'second:duplicate_binding',
    ])
  })

  it('defaults nullPolicy to deny', () => {
    expect(defineRestrictionBinding({ entityId: 'catalog:catalog_product', dimension: 'supplier', column: 'supplier_id' }).nullPolicy).toBe('deny')
  })
})

describe('grant restriction dimension validation', () => {
  beforeEach(() => {
    registerAccessScopeDeclarationEntries([{
      moduleId: 'fixture',
      declarations: { dimensions: [defineDimension({ code: 'supplier', labelKey: 'x', valueSource: { kind: 'static', values: [] } })] },
    }])
  })

  it('accepts declared and existing admin-defined dimensions', async () => {
    encryptedFind.findWithDecryption.mockImplementation(async () => [customDimension()])
    await expect(assertKnownRestrictionDimensions(em, TENANT, { supplier: ['a'], 'custom.region': ['north'] })).resolves.toBeUndefined()
  })

  it('rejects unknown declared and unknown custom codes with ACCESS_SCOPE_UNKNOWN_DIMENSION', async () => {
    const error = await assertKnownRestrictionDimensions(em, TENANT, { territory: ['a'], 'custom.zone': ['b'], supplier: ['c'] })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CrudHttpError)
    const body = (error as CrudHttpError).body as { code: string; dimensions: string[] }
    expect((error as CrudHttpError).status).toBe(400)
    expect(body.code).toBe('ACCESS_SCOPE_UNKNOWN_DIMENSION')
    expect(body.dimensions).toEqual(['custom.zone', 'territory'])
  })

  it('does not query the database when no restrictions are set (inert by data)', async () => {
    await assertKnownRestrictionDimensions(em, TENANT, {})
    await assertKnownRestrictionDimensions(em, TENANT, undefined)
    expect(encryptedFind.findWithDecryption).not.toHaveBeenCalled()
  })
})

describe('dimension catalog', () => {
  it('lists nothing when no dimension is declared or defined', async () => {
    expect(await listAllDimensions(em, TENANT)).toEqual([])
  })

  it('lists declared dimensions read-only before admin-defined ones', async () => {
    registerAccessScopeDeclarationEntries([{
      moduleId: 'fixture',
      declarations: {
        dimensions: [
          defineDimension({ code: 'territory', labelKey: 't', valueSource: { kind: 'static', values: [] } }),
          defineDimension({ code: 'supplier', labelKey: 's', valueSource: { kind: 'entity', entityId: 'catalog:supplier', labelField: 'name' } }),
        ],
      },
    }])
    encryptedFind.findWithDecryption.mockImplementation(async () => [customDimension()])
    const items = await listAllDimensions(em, TENANT)
    expect(items.map((item) => [item.code, item.origin, item.readOnly])).toEqual([
      ['supplier', 'declared', true],
      ['territory', 'declared', true],
      ['custom.region', 'custom', false],
    ])
    expect(getAccessScopeDimension('supplier')?.moduleId).toBe('fixture')
    expect(listAccessScopeDimensions()).toHaveLength(2)
  })
})

describe('dimension reach', () => {
  it('intersects restricted values across features and treats absent dimensions as unrestricted', () => {
    expect(resolveDimensionReach([{ held: true, restrictions: {} }], 'supplier')).toEqual({ unrestricted: true })
    expect(resolveDimensionReach([
      { held: true, restrictions: { supplier: ['a', 'b'] } },
      { held: true, restrictions: {} },
      { held: true, restrictions: { supplier: ['b', 'c'] } },
    ], 'supplier')).toEqual({ unrestricted: false, values: ['b'] })
  })

  it('denies when a feature is not held', () => {
    expect(resolveDimensionReach([{ held: true, restrictions: {} }, { held: false, restrictions: {} }], 'supplier'))
      .toEqual({ unrestricted: false, values: [] })
  })
})

describe('dimension values endpoint logic', () => {
  const declaredEntity = {
    origin: 'declared' as const,
    code: 'supplier',
    declared: {
      moduleId: 'fixture',
      ...defineDimension({ code: 'supplier', labelKey: 's', valueSource: { kind: 'entity', entityId: 'catalog:supplier', labelField: 'name' } }),
    },
  }

  it('never returns values outside the caller reach even when the source over-returns', async () => {
    const queryEntity = jest.fn(async () => [
      { value: 'a', label: 'Alpha' },
      { value: 'x', label: 'Outside' },
      { value: 'b', label: 'Beta' },
    ])
    const caller = resolveCallerDimensionReach(
      reachOf({ 'access_scopes.grants.manage': { held: true, organizations: [ORG], restrictions: { supplier: ['a', 'b'] } } }),
      ['access_scopes.grants.manage'],
      'supplier',
    )
    const result = await listDimensionValues({ dimension: declaredEntity, caller, sources: sources({ queryEntity }) })
    expect(result.items.map((item) => item.value)).toEqual(['a', 'b'])
    expect(result.unrestricted).toBe(false)
    expect(queryEntity).toHaveBeenCalledWith(
      { entityId: 'catalog:supplier', labelField: 'name', valueField: 'id' },
      expect.objectContaining({ values: ['a', 'b'], organizationIds: [ORG] }),
    )
  })

  it('returns nothing without querying when the caller lacks the feature', async () => {
    const queryEntity = jest.fn(async () => [{ value: 'a', label: 'Alpha' }])
    const caller = resolveCallerDimensionReach(reachOf({}), ['catalog.products.view'], 'supplier')
    const result = await listDimensionValues({ dimension: declaredEntity, caller, sources: sources({ queryEntity }) })
    expect(result.items).toEqual([])
    expect(queryEntity).not.toHaveBeenCalled()
  })

  it('filters static values by reach and search', async () => {
    const dimension = {
      origin: 'declared' as const,
      code: 'channel',
      declared: {
        moduleId: 'fixture',
        ...defineDimension({
          code: 'channel',
          labelKey: 'c',
          valueSource: { kind: 'static', values: [{ value: 'web', labelKey: 'Web' }, { value: 'pos', labelKey: 'Point of sale' }, { value: 'b2b', labelKey: 'Wholesale' }] },
        }),
      },
    }
    const caller = { reach: { unrestricted: false as const, values: ['web', 'pos'] }, organizationIds: null }
    const all = await listDimensionValues({ dimension, caller, sources: sources() })
    expect(all.items.map((item) => item.value)).toEqual(['web', 'pos'])
    const searched = await listDimensionValues({ dimension, caller, search: 'point', sources: sources({ translate: (key) => key }) })
    expect(searched.items).toEqual([{ value: 'pos', label: 'Point of sale' }])
  })

  it('answers free text dimensions with the caller own values only', async () => {
    const dimension = { origin: 'custom' as const, code: 'custom.region', custom: customDimension() }
    const unrestricted = await listDimensionValues({ dimension, caller: { reach: { unrestricted: true }, organizationIds: null }, sources: sources() })
    expect(unrestricted).toEqual({ items: [], unrestricted: true, freeText: true })
    const restricted = await listDimensionValues({
      dimension,
      caller: { reach: { unrestricted: false, values: ['north'] }, organizationIds: null },
      sources: sources(),
    })
    expect(restricted.items).toEqual([{ value: 'north', label: 'north' }])
  })

  it('filters dictionary entries to the caller reach', async () => {
    const dimension = { origin: 'custom' as const, code: 'custom.region', custom: customDimension({ valueSource: 'dictionary', dictionaryId: ORG }) }
    const queryDictionary = jest.fn(async () => [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }])
    const result = await listDimensionValues({
      dimension,
      caller: { reach: { unrestricted: false, values: ['south'] }, organizationIds: null },
      sources: sources({ queryDictionary }),
    })
    expect(result.items).toEqual([{ value: 'south', label: 'South' }])
    expect(result.freeText).toBe(false)
  })
})

describe('accessScope.valuesOf', () => {
  function helperWith(rbac: Record<string, unknown> | null) {
    return createAccessScopeHelper({ resolve: (name: string) => { if (name === 'rbacService' && rbac) return rbac; throw new Error('missing') } })
  }
  const subject = {
    kind: 'principal' as const,
    userId: 'user-1',
    tenantId: TENANT,
    apiKeyId: null,
    requiredFeatures: ['transport.orders.view'],
    effectiveOrganizationId: null,
  }

  it('is unrestricted for system subjects', async () => {
    await expect(helperWith(null).valuesOf('custom.region', { kind: 'system', tenantId: TENANT, reason: 'test' })).resolves.toEqual({ unrestricted: true })
  })

  it('returns the restricted values of the subject', async () => {
    const helper = helperWith({
      userHasAllFeatures: jest.fn(async () => true),
      resolveFeatureRestrictionScope: jest.fn(async () => ({ 'custom.region': ['north'] })),
    })
    await expect(helper.valuesOf('custom.region', subject)).resolves.toEqual({ unrestricted: false, values: ['north'] })
    await expect(helper.valuesOf('custom.zone', subject)).resolves.toEqual({ unrestricted: true })
  })

  it('denies when the subject lacks the features and fails loudly without features', async () => {
    const helper = helperWith({
      userHasAllFeatures: jest.fn(async () => false),
      resolveFeatureRestrictionScope: jest.fn(async () => ({})),
    })
    await expect(helper.valuesOf('custom.region', subject)).resolves.toEqual({ unrestricted: false, values: [] })
    await expect(helper.valuesOf('custom.region', { ...subject, requiredFeatures: [] })).rejects.toThrow('[internal]')
  })
})
