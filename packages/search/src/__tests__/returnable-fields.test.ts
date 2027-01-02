import { extractSearchableFields } from '../lib/field-policy'
import { isReturnableSearchField, pickReturnableSearchFields } from '../lib/returnable-fields'

describe('pickReturnableSearchFields', () => {
  const identity = { id: 'record-1', tenant_id: 'tenant-1', organizationId: 'organization-1', created_at: 'now' }

  it('returns only the identity of a record whose module declares no searchable field', () => {
    const record = { ...identity, name: 'Ada', cf_note: 'custom', password_hash: 'digest' }
    expect(pickReturnableSearchFields(record, undefined)).toEqual(identity)
    expect(pickReturnableSearchFields(record, {})).toEqual(identity)
    expect(pickReturnableSearchFields(record, { searchable: [] })).toEqual(identity)
    expect(pickReturnableSearchFields(record, { excluded: ['name'] })).toEqual(identity)
  })

  it('returns declared fields and custom fields, keeping empty values', () => {
    const record = { ...identity, name: 'Ada', phone: null, hourly_rate: 120, cf_note: 'custom', 'cf:level': 0 }
    expect(pickReturnableSearchFields(record, { searchable: ['name', 'phone'] })).toEqual({
      ...identity, name: 'Ada', phone: null, cf_note: 'custom', 'cf:level': 0,
    })
  })

  it('returns declared returnable fields next to the searchable ones', () => {
    const record = { ...identity, order_number: 'SO-1', placedAt: 'now', name: 'Ada', comments: 'note', cf_note: 'custom' }
    expect(pickReturnableSearchFields(record, { returnable: ['order_number', 'placed_at'] })).toEqual({
      ...identity, order_number: 'SO-1', placedAt: 'now', cf_note: 'custom',
    })
    expect(pickReturnableSearchFields(record, { searchable: ['name'], returnable: ['order_number'] })).toEqual({
      ...identity, name: 'Ada', order_number: 'SO-1', cf_note: 'custom',
    })
  })

  it('gives exclusions and secret names precedence over a returnable field', () => {
    expect(isReturnableSearchField('comments', { returnable: ['comments'], excluded: ['comments'] })).toBe(false)
    expect(isReturnableSearchField('email', { returnable: ['email'], hashOnly: ['email'] })).toBe(false)
    expect(isReturnableSearchField('acceptance_token', { returnable: ['acceptance_token'] })).toBe(false)
  })

  it('does not change which fields are indexed', () => {
    const record = { order_number: 'SO-1', status: 'open' }
    expect(extractSearchableFields(record, { fieldPolicy: { returnable: ['order_number'] } })).toEqual(record)
    expect(extractSearchableFields(record, { fieldPolicy: { searchable: ['status'], returnable: ['order_number'] } }))
      .toEqual({ status: 'open' })
  })

  it.each([
    ['internalNote', 'internal_note'],
    ['gateway_settings', 'gatewaySettings'],
    ['cf_grade', 'cf:grade'],
    ['grade', 'cf_grade'],
  ])('matches the excluded name %s to the record field %s', (excluded, field) => {
    expect(isReturnableSearchField(field, { searchable: [field], excluded: [excluded] })).toBe(false)
    expect(isReturnableSearchField(field, { searchable: [field], hashOnly: [excluded] })).toBe(false)
    expect(isReturnableSearchField(field, { searchable: [field] })).toBe(true)
  })

  it('never returns a secret-looking field, even when it is declared searchable', () => {
    expect(isReturnableSearchField('acceptance_token', { searchable: ['acceptance_token'] })).toBe(false)
    expect(isReturnableSearchField('cf_api_key', { searchable: ['name', 'cf_api_key'] })).toBe(false)
  })

  it('lets an exclusion hide an identity field', () => {
    expect(isReturnableSearchField('tenant_id', { searchable: ['name'], excluded: ['tenant_id'] })).toBe(false)
  })
})
