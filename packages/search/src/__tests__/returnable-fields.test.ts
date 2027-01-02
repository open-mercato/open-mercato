import { isReturnableSearchField, pickReturnableSearchFields } from '../lib/returnable-fields'
import { isSecretFieldName, withoutSecretFields } from '../lib/secret-fields'

describe('isSecretFieldName', () => {
  it.each([
    'password', 'password_hash', 'passwordHash', 'userpassword', 'acceptance_token', 'accessTokens', 'refreshtoken',
    'client_secret', 'email_hash', 'contentHash', 'api_key', 'apiKey', 'apikey', 'private_key', 'signingKey',
    'encryption_key', 'credentials', 'password_salt', 'cf_portal_password', 'cf:api_token', 'otp', 'card-cvv',
  ])('recognises %s', (name) => {
    expect(isSecretFieldName(name)).toBe(true)
  })

  it.each([
    'name', 'hashtag', 'hashtags', 'secretary', 'passport_number', 'compass', 'salt_level', 'key_account', 'keyword',
    'idempotency_key', 'optional', 'tokenized_at', 'passed', 'cf_salary', 'description',
  ])('leaves %s alone', (name) => {
    expect(isSecretFieldName(name)).toBe(false)
  })

  it('drops only the secret fields of a record', () => {
    expect(withoutSecretFields({ name: 'Ada', passwordHash: 'digest', note: null })).toEqual({ name: 'Ada', note: null })
  })
})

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
