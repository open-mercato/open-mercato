import { describe, expect, it } from '@jest/globals'
import {
  buildContactPointIdentity,
  canonicalizeEmail,
  canonicalizePhone,
  contactPointIdentityKey,
  projectionIdentityKey,
  projectionSpelling,
  trimContactValue,
  type ContactPointIdentity,
} from '../canonical'
import {
  contactTypeDefaultLabelKey,
  contactTypeDefaultsForParent,
  contactTypeDictionaryKindForParent,
  isReservedContactPointDictionaryKind,
} from '../constants'

const email: ContactPointIdentity = {
  value: 'A.Lice+Work@Example.com',
  normalizedValue: 'a.lice+work@example.com',
  normalizationState: 'valid',
}
const phone: ContactPointIdentity = { value: '+48123456789', normalizedValue: '+48123456789', normalizationState: 'valid' }
const legacy: ContactPointIdentity = { value: ' Raw Value ', normalizedValue: null, normalizationState: 'legacy_unparsed' }

describe('contact point identities', () => {
  it('trims surrounding Unicode whitespace and preserves internal spelling', () => {
    expect(trimContactValue('\u0085\u00a0\u200b A\u200b B \u3000\ufeff')).toBe('A\u200b B')
  })

  it('trims long whitespace runs correctly', () => {
    const padding = ' '.repeat(200_000)
    expect(trimContactValue(`${padding}x${padding}y${padding}`)).toBe(`x${padding}y`)
    expect(trimContactValue(padding)).toBe('')
  })

  it('inspects each surrounding character once, one character at a time', () => {
    const padding = '\u00a0'.repeat(10_000)
    const inspect = jest.spyOn(RegExp.prototype, 'test')
    let trimmed: string
    let blank: string
    let inspections: string[][]
    try {
      trimmed = trimContactValue(`${padding}x${padding}y${padding}`)
      const surrounded = inspect.mock.calls.length
      blank = trimContactValue(padding)
      inspections = [inspect.mock.calls.slice(0, surrounded).map(([input]) => String(input)),
        inspect.mock.calls.slice(surrounded).map(([input]) => String(input))]
    } finally {
      inspect.mockRestore()
    }
    expect(trimmed).toBe(`x${padding}y`)
    expect(blank).toBe('')
    expect(inspections.map(calls => calls.length)).toEqual([2 * padding.length + 2, padding.length])
    expect(inspections.flat().every(input => input.length === 1)).toBe(true)
  })

  it('preserves email display case, dots and plus tags while folding the identity', () => {
    const value = '\u200b\u00a0A.Lice+Work@Example.com\u3000\ufeff'
    expect(canonicalizeEmail(value)).toBe(email.normalizedValue)
    expect(buildContactPointIdentity({ kind: 'email', value })).toEqual(email)
  })

  it('requires a valid email of at most 320 characters', () => {
    const maxLength = 'x'.repeat(308) + '@example.com'
    expect(canonicalizeEmail(maxLength)).toBe(maxLength)
    expect(canonicalizeEmail('x' + maxLength)).toBeNull()
    expect(canonicalizeEmail('contact@example')).toBeNull()
    expect(canonicalizeEmail('\u200b')).toBeNull()
  })

  it('stores the same international digits for phone display and identity', () => {
    const value = '\u200b+48 123-456 (789)\ufeff'
    expect(canonicalizePhone(value)).toBe(phone.value)
    expect(buildContactPointIdentity({ kind: 'phone', value })).toEqual(phone)
  })

  it.each([
    '48123456789', '++48123456789', '+48 123 ext 456', '+123456', '+1234567890123456',
    '+0123456789', '+', ' \u200b ', '+1' + '-'.repeat(43) + '234567',
  ])('rejects invalid phone %j', (value) => {
    expect(canonicalizePhone(value)).toBeNull()
  })

  it('accepts phone boundaries at 7 and 15 digits and 50 characters', () => {
    expect(canonicalizePhone('+1' + '-'.repeat(42) + '234567')).toBe('+1234567')
    expect(canonicalizePhone('+123456789012345')).toBe('+123456789012345')
  })

  it.each(['email', 'phone'] as const)('keeps only nonblank unparseable legacy %s values on opt-in', (kind) => {
    expect(buildContactPointIdentity({ kind, value: legacy.value })).toBeNull()
    expect(buildContactPointIdentity({ kind, value: legacy.value, allowLegacyUnparsed: true })).toEqual({
      ...legacy, value: 'Raw Value',
    })
    expect(buildContactPointIdentity({ kind, value: ' \u200b ', allowLegacyUnparsed: true })).toBeNull()
  })

  it('compares valid identities by normalized spelling and legacy identities by trimmed raw spelling', () => {
    expect(contactPointIdentityKey(email)).toBe('a.lice+work@example.com')
    expect(contactPointIdentityKey(legacy)).toBe('Raw Value')
    expect(projectionIdentityKey('email', '  A.LICE+work@example.COM ')).toBe(contactPointIdentityKey(email))
    expect(projectionIdentityKey('phone', '+48 600 100 200')).toBe(contactPointIdentityKey({
      normalizationState: 'valid', value: '+48600100200', normalizedValue: '+48600100200',
    }))
    expect(projectionIdentityKey('phone', '\u3000Raw Value\u200b')).toBe(contactPointIdentityKey(legacy))
  })

  it.each([undefined, null, '', '\u00a0\u200b'])('treats an absent or blank projection as absent', (projection) => {
    expect(projectionIdentityKey('email', projection)).toBeNull()
  })

  it('chooses projection spelling by parent, kind and normalization state', () => {
    expect(projectionSpelling({ ...email, parentKind: 'person', kind: 'email' })).toBe(email.normalizedValue)
    expect(projectionSpelling({ ...legacy, parentKind: 'person', kind: 'email' })).toBe('Raw Value')
    expect(projectionSpelling({ ...email, parentKind: 'company', kind: 'email' })).toBe(email.value)
    expect(projectionSpelling({ ...phone, parentKind: 'person', kind: 'phone' })).toBe(phone.value)
    expect(projectionSpelling({ ...phone, parentKind: 'company', kind: 'phone' })).toBe(phone.value)
  })
})

describe('contact type dictionaries', () => {
  it('reserves the two stored kinds and resolves defaults by parent kind', () => {
    expect(contactTypeDictionaryKindForParent('person')).toBe('contact_points.person_type')
    expect(contactTypeDictionaryKindForParent('company')).toBe('contact_points.company_type')
    expect(isReservedContactPointDictionaryKind('contact_points.person_type')).toBe(true)
    expect(isReservedContactPointDictionaryKind('contact_points.company_type')).toBe(true)
    expect(isReservedContactPointDictionaryKind('person_contact_types')).toBe(false)
    expect(contactTypeDefaultsForParent('person')).toEqual(['work', 'mobile', 'private'])
    expect(contactTypeDefaultsForParent('company')).toEqual(['general', 'billing', 'switchboard'])
    expect(contactTypeDefaultLabelKey('work')).toBe('customers.contactPoints.defaultTypes.work')
  })
})
