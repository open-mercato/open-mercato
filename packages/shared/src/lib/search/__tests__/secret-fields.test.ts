import { isSecretFieldName, withoutSecretFields } from '../secret-fields'

describe('isSecretFieldName', () => {
  it.each([
    'password', 'password_hash', 'passwordHash', 'userpassword', 'acceptance_token', 'accessTokens', 'refreshtoken',
    'client_secret', 'email_hash', 'contentHash', 'api_key', 'apiKey', 'apikey', 'private_key', 'signingKey',
    'encryption_key', 'credentials', 'password_salt', 'cf_portal_password', 'cf:api_token', 'otp', 'card-cvv',
    'digest', 'request_digest', 'contentDigest', 'cf:body_digest',
    'totp_seed', 'jwt', 'license_key', 'licenceKey', 'auth_key', 'recovery_codes', 'backupCode', 'verification_code',
  ])('recognises %s', (name) => {
    expect(isSecretFieldName(name)).toBe(true)
  })

  it.each([
    'name', 'hashtag', 'hashtags', 'secretary', 'passport_number', 'compass', 'salt_level', 'key_account', 'keyword',
    'idempotency_key', 'optional', 'tokenized_at', 'passed', 'cf_salary', 'description', 'digestive_notes', 'predigested',
    'country_code', 'license_number', 'author_key_points', 'backup_date', 'code',
  ])('leaves %s alone', (name) => {
    expect(isSecretFieldName(name)).toBe(false)
  })

  it('drops only the secret fields of a record', () => {
    expect(withoutSecretFields({ name: 'Ada', passwordHash: 'digest', note: null })).toEqual({ name: 'Ada', note: null })
  })
})
