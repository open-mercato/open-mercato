import { defaultEncryptionMaps } from '../encryption'

describe('auth defaultEncryptionMaps', () => {
  it('encrypts user email with deterministic email_hash for lookup', () => {
    const entry = defaultEncryptionMaps.find((m) => m.entityId === 'auth:user')
    expect(entry).toBeDefined()
    expect(entry!.fields).toEqual(expect.arrayContaining([
      { field: 'email', hashField: 'email_hash' },
    ]))
  })

  it('encrypts user display name (PII alongside email)', () => {
    const entry = defaultEncryptionMaps.find((m) => m.entityId === 'auth:user')
    expect(entry).toBeDefined()
    expect(entry!.fields).toEqual(expect.arrayContaining([
      { field: 'name' },
    ]))
  })

  it('encrypts user_consent ip_address and source', () => {
    const entry = defaultEncryptionMaps.find((m) => m.entityId === 'auth:user_consent')
    expect(entry).toBeDefined()
    expect(entry!.fields).toEqual(expect.arrayContaining([
      { field: 'ip_address' },
      { field: 'source' },
    ]))
  })

  it('encrypts consent_event ip_address only (source is an unencrypted sealed tag)', () => {
    const entry = defaultEncryptionMaps.find((m) => m.entityId === 'auth:consent_event')
    expect(entry).toBeDefined()
    expect(entry!.fields).toEqual([{ field: 'ip_address' }])
  })

  it('encrypts consent_subject subject_salt', () => {
    const entry = defaultEncryptionMaps.find((m) => m.entityId === 'auth:consent_subject')
    expect(entry).toBeDefined()
    expect(entry!.fields).toEqual([{ field: 'subject_salt' }])
  })

  it('encrypts email_change_request new_email with deterministic new_email_hash', () => {
    const entry = defaultEncryptionMaps.find((m) => m.entityId === 'auth:email_change_request')
    expect(entry).toBeDefined()
    expect(entry!.fields).toEqual([{ field: 'new_email', hashField: 'new_email_hash' }])
  })
})
