/** @jest-environment node */

import { describe, expect, test } from '@jest/globals'
import { defineFieldBinding, type AccessScopeDeclarations } from '../lib/declarations'
import { validateAccessScopeDeclarations, type AccessScopeMetadataContext } from '../lib/validation'
import { validateAccessScopeDeclarationSources } from '../generators'

const metadata: AccessScopeMetadataContext = {
  hasEntity: (entityId) => entityId === 'example:deal',
  columnsOf: (entityId) => (entityId === 'example:deal' ? new Set(['id', 'margin_amount', 'grand_total_net', 'discount_percent']) : null),
  hasExtension: () => false,
}

function codes(declarations: AccessScopeDeclarations, moduleId = 'example'): string[] {
  return validateAccessScopeDeclarations([{ moduleId, declarations }], metadata).map((issue) => issue.code)
}

function sourceIssues(source: string): string[] {
  return validateAccessScopeDeclarationSources([{
    moduleId: 'example',
    sourceFile: '/example/data/access-scopes.ts',
    importPath: '@example/access-scopes',
    importName: 'ACCESS_SCOPES_DECLARATIONS_example',
    readSource: () => source,
  }]).map((issue) => issue.message)
}

describe('field binding declarations', () => {
  test('accept fields, custom fields, derived fields and sensitivity', () => {
    expect(codes({
      bindings: [defineFieldBinding({
        entityId: 'example:deal',
        readFeature: 'example.deals.view',
        fields: ['margin_amount', 'cf:secret'],
        derived: {
          margin_percent: { derivedFrom: ['margin_amount', 'grand_total_net'] },
          margin_band: { derivedFrom: ['margin_percent'] },
        },
        sensitivity: { margin_amount: 'restricted', margin_percent: 'confidential' },
      })],
    })).toEqual([])
  })

  test('reject field-only bindings missing readFeature when no relationship binding supplies recordFeatures.read', () => {
    expect(codes({
      bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['margin_amount'] })],
    })).toEqual(['invalid_field_binding'])
    expect(codes({
      bindings: [defineFieldBinding({ entityId: 'example:deal', readFeature: '', fields: ['margin_amount'] })],
    })).toContain('invalid_field_binding')
  })

  test('reject a computed field without derivedFrom, a self or cyclic derivation and an invalid name', () => {
    expect(codes({ bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['margin_amount'], derived: { margin_percent: { derivedFrom: [] } } })] }))
      .toContain('missing_derived_from')
    expect(codes({ bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['margin_amount'], derived: { loop: { derivedFrom: ['loop'] } } })] }))
      .toContain('derived_cycle')
    expect(codes({
      bindings: [defineFieldBinding({
        entityId: 'example:deal',
        fields: ['margin_amount'],
        derived: { first: { derivedFrom: ['second'] }, second: { derivedFrom: ['first'] } },
      })],
    })).toContain('derived_cycle')
    expect(codes({ bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['Margin-Amount'] })] }))
      .toContain('invalid_field_binding')
    expect(codes({ bindings: [defineFieldBinding({ entityId: 'example:deal', fields: [] })] })).toContain('invalid_field_binding')
  })

  test('reject sensitivity on undeclared fields or with unknown levels', () => {
    expect(codes({
      bindings: [defineFieldBinding({
        entityId: 'example:deal',
        fields: ['margin_amount'],
        sensitivity: { discount_percent: 'restricted' },
      })],
    })).toContain('invalid_field_binding')
    expect(codes({
      bindings: [defineFieldBinding({
        entityId: 'example:deal',
        fields: ['margin_amount'],
        sensitivity: { margin_amount: 'secret' as 'restricted' },
      })],
    })).toContain('invalid_field_binding')
  })

  test('reject the same field declared by two bindings and a missing source column', () => {
    expect(validateAccessScopeDeclarations([
      { moduleId: 'first', declarations: { bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['margin_amount'] })] } },
      { moduleId: 'second', declarations: { bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['margin_amount'] })] } },
    ], metadata).map((issue) => issue.code)).toContain('duplicate_binding')
    expect(codes({
      bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['margin_amount'], derived: { ratio: { derivedFrom: ['unknown_column'] } } })],
    })).toContain('missing_column')
  })
})

describe('field binding source validation at generate time', () => {
  test('accepts a well-formed binding', () => {
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({
      entityId: 'example:deal',
      fields: ['margin_amount', 'cf:secret'],
      derived: { margin_percent: { derivedFrom: ['margin_amount', 'grand_total_net'] } },
      sensitivity: { margin_amount: 'restricted' },
    })] }`)).toEqual([])
  })

  test('fails a computed field without derivedFrom (L3)', () => {
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({
      entityId: 'example:deal',
      fields: ['margin_amount'],
      derived: { margin_percent: {} },
    })] }`)).toEqual(['Computed field "margin_percent" of "example:deal" has no derivedFrom sources'])
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({
      entityId: 'example:deal',
      fields: ['margin_amount'],
      derived: { 'margin_percent': { derivedFrom: [] } },
    })] }`)).toEqual(['Computed field "margin_percent" of "example:deal" has no derivedFrom sources'])
  })

  test('fails a missing fields list, an invalid field name and an unknown sensitivity', () => {
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({ entityId: 'example:deal' })] }`))
      .toEqual(['Field binding on "example:deal" needs a fields list'])
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({ entityId: 'example:deal', fields: ['Bad-Name'] })] }`))
      .toEqual(['Field binding on "example:deal" names "Bad-Name", which is neither a column name nor a cf:<key> custom field'])
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({
      entityId: 'example:deal', fields: ['margin_amount'], sensitivity: { margin_amount: 'secret' },
    })] }`)).toEqual(['Field binding on "example:deal" gives "margin_amount" sensitivity "secret" (expected internal, confidential or restricted)'])
  })

  test('M20: still validates fields, derived, and sensitivity when cf:* custom fields appear', () => {
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({
      entityId: 'example:deal',
      fields: ['Bad-Name', 'cf:secret'],
    })] }`)).toEqual([
      'Field binding on "example:deal" names "Bad-Name", which is neither a column name nor a cf:<key> custom field',
    ])
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({
      entityId: 'example:deal',
      fields: ['cf:secret'],
      sensitivity: { 'cf:secret': 'bogus' },
    })] }`)).toEqual([
      'Field binding on "example:deal" gives "cf:secret" sensitivity "bogus" (expected internal, confidential or restricted)',
    ])
    expect(sourceIssues(`export const accessScopes = { bindings: [defineFieldBinding({
      entityId: 'example:deal',
      fields: ['cf:secret'],
      derived: { 'cf:calc': {} },
    })] }`)).toEqual([
      'Computed field "cf:calc" of "example:deal" has no derivedFrom sources',
    ])
  })

  test('skips what it cannot read statically', () => {
    expect(sourceIssues(`const derived = { margin_percent: { derivedFrom: ['margin_amount'] } }
export const accessScopes = { bindings: [defineFieldBinding({ entityId: 'example:deal', fields: FIELDS, derived })] }`)).toEqual([])
  })
})
