/** @jest-environment node */

import { describe, expect, test } from '@jest/globals'
import {
  buildFieldBindingIndex,
  decidePolicyCell,
  fieldKeyVariants,
  fieldUnlockFeatureId,
  governedFields,
  projectFieldRow,
  resolveGovernedField,
  unlockFeaturesOf,
  type FieldPolicyRules,
  type FieldUnlockScopes,
} from '../lib/fieldAccess'
import { ACCESS_SCOPE_DEFAULT_MASK } from '../lib/fieldMasks'
import { defineFieldBinding } from '../lib/declarations'

const DEAL = 'customers:customer_deal'
const NORTH = '20000000-0000-4000-8000-000000000001'
const SOUTH = '20000000-0000-4000-8000-000000000002'

function policy(field: string, overrides: Partial<FieldPolicyRules> = {}): FieldPolicyRules {
  return {
    field,
    defaultAccess: 'masked',
    maskRule: null,
    revealFeatures: [],
    editFeatures: [],
    revealRequiresAction: false,
    ...overrides,
  }
}

const index = buildFieldBindingIndex([
  defineFieldBinding({
    entityId: DEAL,
    fields: ['value_amount', 'probability', 'description'],
    derived: { weighted_value: { derivedFrom: ['value_amount', 'probability'] } },
  }),
])

const LOCKED: FieldUnlockScopes = { reveal: [], edit: [] }

describe('field unlocking features', () => {
  test('use the access_scopes.fields.<entity>.<field>.reveal|edit ids plus the declared ones', () => {
    expect(fieldUnlockFeatureId(DEAL, 'value_amount', 'reveal')).toBe('access_scopes.fields.customers:customer_deal.value_amount.reveal')
    const rules = policy('value_amount', { revealFeatures: ['sales.margin.reveal'] })
    expect(unlockFeaturesOf(DEAL, rules, 'reveal')).toEqual([
      'access_scopes.fields.customers:customer_deal.value_amount.reveal',
      'sales.margin.reveal',
    ])
    expect(unlockFeaturesOf(DEAL, rules, 'edit')).toEqual(['access_scopes.fields.customers:customer_deal.value_amount.edit'])
  })
})

describe('policy cell decisions', () => {
  test('read_only is readable and becomes editable only with the edit feature in that company', () => {
    const rules = policy('probability', { defaultAccess: 'read_only' })
    expect(decidePolicyCell(rules, LOCKED, NORTH).level).toBe('read_only')
    expect(decidePolicyCell(rules, { reveal: [], edit: [NORTH] }, NORTH).level).toBe('editable')
    expect(decidePolicyCell(rules, { reveal: [], edit: [NORTH] }, SOUTH).level).toBe('read_only')
  })

  test('masked and hidden unlock per company with the reveal feature', () => {
    const masked = policy('value_amount', { maskRule: { kind: 'keep_last', count: 2 } })
    const scopes: FieldUnlockScopes = { reveal: [NORTH], edit: [] }
    expect(decidePolicyCell(masked, scopes, NORTH)).toEqual({ level: 'read_only', mask: null })
    expect(decidePolicyCell(masked, scopes, SOUTH)).toEqual({ level: 'masked', mask: { kind: 'keep_last', count: 2 } })
    expect(decidePolicyCell(policy('description', { defaultAccess: 'hidden' }), scopes, SOUTH).level).toBe('hidden')
    expect(decidePolicyCell(masked, { reveal: null, edit: null }, null).level).toBe('editable')
  })

  test('a row without an organization is unlocked only by a tenant-wide grant', () => {
    const masked = policy('value_amount')
    expect(decidePolicyCell(masked, { reveal: [NORTH], edit: [] }, null).level).toBe('masked')
  })

  test('revealRequiresAction keeps the value masked even for holders', () => {
    const masked = policy('value_amount', { revealRequiresAction: true })
    expect(decidePolicyCell(masked, { reveal: null, edit: null }, NORTH).level).toBe('masked')
  })
})

describe('derived fields', () => {
  test('a derived field takes the strictest policy of its sources', () => {
    const governed = governedFields(index, new Map([
      ['value_amount', policy('value_amount', { defaultAccess: 'hidden' })],
      ['probability', policy('probability', { defaultAccess: 'read_only' })],
    ]))
    expect([...governed.keys()].sort()).toEqual(['probability', 'value_amount', 'weighted_value'])
    const row = projectFieldRow(
      { id: 'd1', organization_id: NORTH, value_amount: '100', probability: 50, weighted_value: 50 },
      governed,
      (rules, organizationId) => decidePolicyCell(rules, LOCKED, organizationId),
    )
    expect(row).not.toHaveProperty('weighted_value')
    expect(row).not.toHaveProperty('value_amount')
    expect(row._access).toEqual({ fields: { value_amount: 'hidden', valueAmount: 'hidden', probability: 'read_only', weighted_value: 'hidden', weightedValue: 'hidden' } })
  })

  test('a derived field masked through a source uses the default mask, not the source rule', () => {
    const governed = governedFields(index, new Map([
      ['value_amount', policy('value_amount', { maskRule: { kind: 'keep_last', count: 2 } })],
    ]))
    const row = projectFieldRow(
      { organization_id: NORTH, value_amount: '123456789', weighted_value: '987654321' },
      governed,
      (rules, organizationId) => decidePolicyCell(rules, LOCKED, organizationId),
    )
    expect(row.value_amount).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}89`)
    expect(row.weighted_value).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('a derived field is visible only where every source is unlocked', () => {
    const governed = governedFields(index, new Map([
      ['value_amount', policy('value_amount')],
      ['probability', policy('probability')],
    ]))
    const scopes = new Map<string, FieldUnlockScopes>([
      ['value_amount', { reveal: [NORTH, SOUTH], edit: [] }],
      ['probability', { reveal: [NORTH], edit: [] }],
    ])
    const project = (organizationId: string) => projectFieldRow(
      { organization_id: organizationId, weighted_value: 42 },
      governed,
      (rules, organization) => decidePolicyCell(rules, scopes.get(rules.field) ?? LOCKED, organization),
    )
    expect(project(NORTH).weighted_value).toBe(42)
    expect(project(SOUTH).weighted_value).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('a derived field reads as read-only where its sources are editable', () => {
    const governed = governedFields(index, new Map([['value_amount', policy('value_amount')]]))
    const editable = (rules: FieldPolicyRules, organization: string | null) =>
      decidePolicyCell(rules, { reveal: [NORTH], edit: [NORTH] }, organization)
    const plain = projectFieldRow({ organization_id: NORTH, value_amount: '5', weighted_value: 42 }, governed, editable)
    expect(plain._access).toEqual({ fields: { value_amount: 'editable', valueAmount: 'editable', weighted_value: 'editable', weightedValue: 'editable' } })
    const capped = projectFieldRow(
      { organization_id: NORTH, value_amount: '5', weighted_value: 42 },
      governed,
      editable,
      { derived: new Set(['weighted_value']) },
    )
    expect(capped._access).toEqual({ fields: { value_amount: 'editable', valueAmount: 'editable', weighted_value: 'read_only', weightedValue: 'read_only' } })
    expect(capped.weighted_value).toBe(42)
  })
})

describe('row projection and _access', () => {
  const plainIndex = buildFieldBindingIndex([defineFieldBinding({ entityId: DEAL, fields: ['value_amount'] })])
  const governed = governedFields(plainIndex, new Map([['value_amount', policy('value_amount', { maskRule: { kind: 'fixed', text: '***' } })]]))
  const cell = (rules: FieldPolicyRules, organizationId: string | null) => decidePolicyCell(rules, { reveal: [NORTH], edit: [] }, organizationId)

  test('masks per row organization and reports every key form of the field', () => {
    const [north, south] = [
      projectFieldRow({ id: 'a', organization_id: NORTH, value_amount: '10' }, governed, cell),
      projectFieldRow({ id: 'b', organizationId: SOUTH, valueAmount: '20' }, governed, cell),
    ]
    expect(north).toEqual({ id: 'a', organization_id: NORTH, value_amount: '10', _access: { fields: { value_amount: 'read_only', valueAmount: 'read_only' } } })
    expect(south).toEqual({ id: 'b', organizationId: SOUTH, valueAmount: '***', _access: { fields: { value_amount: 'masked', valueAmount: 'masked' } } })
  })

  test('is idempotent', () => {
    const once = projectFieldRow({ organization_id: SOUTH, value_amount: 'abc' }, governed, cell)
    expect(projectFieldRow(once, governed, cell)).toEqual(once)
  })

  test('keeps other _access keys and the stricter earlier level', () => {
    const row = projectFieldRow(
      { organization_id: NORTH, value_amount: '10', _access: { canEdit: false, fields: { value_amount: 'hidden' } } },
      governed,
      cell,
    )
    expect(row._access).toEqual({ canEdit: false, fields: { value_amount: 'hidden', valueAmount: 'hidden' } })
    expect(row).not.toHaveProperty('value_amount')
  })

  test('a stricter earlier level under another key form wins for every form', () => {
    const row = projectFieldRow(
      { organization_id: NORTH, value_amount: '10', _access: { fields: { valueAmount: 'hidden' } } },
      governed,
      cell,
    )
    expect(row._access).toEqual({ fields: { value_amount: 'hidden', valueAmount: 'hidden' } })
    expect(row).not.toHaveProperty('value_amount')
  })

  test('reports a governed field absent from the row under its policy name and camelCase form', () => {
    expect(projectFieldRow({ organization_id: SOUTH, title: 'x' }, governed, cell)._access).toEqual({ fields: { value_amount: 'masked', valueAmount: 'masked' } })
  })

  test('returns the row untouched when nothing is governed', () => {
    const row = { id: 'x', value_amount: '1' }
    expect(projectFieldRow(row, new Map(), cell)).toBe(row)
  })
})

describe('field keys', () => {
  test('cover columns, camelCase and custom field forms', () => {
    expect(fieldKeyVariants('value_amount')).toEqual(['value_amount', 'valueAmount'])
    expect(fieldKeyVariants('title')).toEqual(['title'])
    expect(fieldKeyVariants('cf:secret')).toEqual(['cf:secret', 'cf_secret'])
  })

  test('resolve query keys, including qualified ones', () => {
    const governed = new Map([['value_amount', []], ['cf:secret', []]])
    expect(resolveGovernedField('valueAmount', governed)).toBe('value_amount')
    expect(resolveGovernedField('customer_deal.value_amount', governed)).toBe('value_amount')
    expect(resolveGovernedField('cf_secret', governed)).toBe('cf:secret')
    expect(resolveGovernedField('title', governed)).toBeNull()
  })
})

describe('custom-field containers', () => {
  const customIndex = buildFieldBindingIndex([defineFieldBinding({ entityId: DEAL, fields: ['cf:margin', 'cf:notes'] })])
  const governed = governedFields(customIndex, new Map([
    ['cf:margin', policy('cf:margin', { maskRule: { kind: 'keep_last', count: 1 } })],
    ['cf:notes', policy('cf:notes', { defaultAccess: 'hidden' })],
  ]))
  const locked = (rules: FieldPolicyRules, organizationId: string | null) => decidePolicyCell(rules, LOCKED, organizationId)

  test('masks or drops governed entries of customValues and customFields next to the cf_ keys', () => {
    const row = projectFieldRow({
      id: 'd1',
      organization_id: NORTH,
      cf_margin: '12345',
      cf_notes: 'secret',
      cf_color: 'red',
      customValues: { margin: '12345', notes: 'secret', color: 'red' },
      customFields: [
        { key: 'margin', label: 'Margin', value: '12345', kind: 'text', multi: false },
        { key: 'notes', label: 'Notes', value: 'secret', kind: 'text', multi: false },
        { key: 'color', label: 'Color', value: 'red', kind: 'text', multi: false },
      ],
    }, governed, locked)
    expect(row.cf_margin).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}5`)
    expect(row).not.toHaveProperty('cf_notes')
    expect(row.customValues).toEqual({ margin: `${ACCESS_SCOPE_DEFAULT_MASK}5`, color: 'red' })
    expect(row.customFields).toEqual([
      { key: 'margin', label: 'Margin', value: `${ACCESS_SCOPE_DEFAULT_MASK}5`, kind: 'text', multi: false },
      { key: 'color', label: 'Color', value: 'red', kind: 'text', multi: false },
    ])
  })

  test('projecting twice does not mask a container value again', () => {
    const doubling = governedFields(customIndex, new Map([
      ['cf:margin', policy('cf:margin', { maskRule: { kind: 'regex', pattern: '.', replacement: '##' } })],
    ]))
    const once = projectFieldRow({ organization_id: NORTH, customValues: { margin: '12' } }, doubling, locked)
    expect(once.customValues).toEqual({ margin: '####' })
    const twice = projectFieldRow(once, doubling, locked)
    expect(twice.customValues).toEqual({ margin: '####' })
  })
})
