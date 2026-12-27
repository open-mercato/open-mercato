/** @jest-environment node */

import {
  formatExternalEmailDisplayName,
  formatExternalEmailSender,
  MAX_EXTERNAL_SENDER_NAME_LENGTH,
} from '../externalSender'

describe('externalSender formatting', () => {
  describe('formatExternalEmailSender', () => {
    it('returns the email address when no display name is provided', () => {
      expect(formatExternalEmailSender(null, 'outside@vendor.example')).toBe('outside@vendor.example')
      expect(formatExternalEmailSender('   ', '  outside@vendor.example  ')).toBe('outside@vendor.example')
    })

    it('returns both display name and external address so forged display names cannot hide the address', () => {
      expect(formatExternalEmailSender('Admin User', 'attacker@evil.example')).toBe(
        'Admin User <attacker@evil.example>',
      )
    })

    it('avoids duplicating the email when the display name equals the email or already ends with <email>', () => {
      expect(formatExternalEmailSender('outside@vendor.example', 'OUTSIDE@vendor.example')).toBe(
        'OUTSIDE@vendor.example',
      )
      expect(formatExternalEmailSender('<outside@vendor.example>', 'outside@vendor.example')).toBe(
        'outside@vendor.example',
      )
      expect(
        formatExternalEmailSender('Vendor Support <outside@vendor.example>', 'outside@vendor.example'),
      ).toBe('Vendor Support <outside@vendor.example>')
    })

    it('appends the real external address even if the display name contains a different bracketed address', () => {
      expect(
        formatExternalEmailSender('CEO <ceo@company.example>', 'attacker@evil.example'),
      ).toBe('CEO <ceo@company.example> <attacker@evil.example>')
    })

    it('strips control characters and collapses whitespace', () => {
      expect(formatExternalEmailSender('Alice\r\n\tSender', 'alice@vendor.example')).toBe(
        'Alice Sender <alice@vendor.example>',
      )
    })

    it('truncates long display names while preserving the trailing <email> address within maxLength', () => {
      const email = 'outside@vendor.example'
      const longName = 'A'.repeat(300)
      const result = formatExternalEmailSender(longName, email, MAX_EXTERNAL_SENDER_NAME_LENGTH)

      expect(result).not.toBeNull()
      expect(result!.length).toBeLessThanOrEqual(MAX_EXTERNAL_SENDER_NAME_LENGTH)
      expect(result!.endsWith(` <${email}>`)).toBe(true)

      const alreadyTaggedLongName = `${'İ'.repeat(120)}${'B'.repeat(200)} <${email}>`
      const taggedResult = formatExternalEmailSender(alreadyTaggedLongName, email, MAX_EXTERNAL_SENDER_NAME_LENGTH)
      expect(taggedResult).not.toBeNull()
      expect(taggedResult!.length).toBeLessThanOrEqual(MAX_EXTERNAL_SENDER_NAME_LENGTH)
      expect(taggedResult!.endsWith(` <${email}>`)).toBe(true)
    })

    it('returns null when both inputs are empty', () => {
      expect(formatExternalEmailSender(null, null)).toBeNull()
      expect(formatExternalEmailSender('  ', '')).toBeNull()
    })
  })

  describe('formatExternalEmailDisplayName', () => {
    it('returns undefined when no distinct display name exists so callers fall back to externalEmail', () => {
      expect(formatExternalEmailDisplayName(null, 'outside@vendor.example')).toBeUndefined()
      expect(formatExternalEmailDisplayName('  ', 'outside@vendor.example')).toBeUndefined()
      expect(
        formatExternalEmailDisplayName('outside@vendor.example', 'OUTSIDE@vendor.example'),
      ).toBeUndefined()
      expect(
        formatExternalEmailDisplayName('<outside@vendor.example>', 'outside@vendor.example'),
      ).toBeUndefined()
    })

    it('returns the formatted display name with <email> bounded to 255 characters', () => {
      expect(formatExternalEmailDisplayName('Admin User', 'attacker@evil.example')).toBe(
        'Admin User <attacker@evil.example>',
      )

      const longFormatted = formatExternalEmailDisplayName('B'.repeat(300), 'outside@vendor.example')
      expect(longFormatted).toBeDefined()
      expect(longFormatted!.length).toBeLessThanOrEqual(MAX_EXTERNAL_SENDER_NAME_LENGTH)
      expect(longFormatted!.endsWith(' <outside@vendor.example>')).toBe(true)
    })

    it('returns undefined when the email alone leaves no room for a display name within 255 characters', () => {
      const veryLongEmail = `${'x'.repeat(245)}@example.com`
      expect(formatExternalEmailDisplayName('Alice', veryLongEmail)).toBeUndefined()
    })
  })
})
