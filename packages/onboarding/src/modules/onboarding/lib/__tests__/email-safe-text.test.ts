/** @jest-environment node */
import {
  hasControlOrInvisibleChars,
  isSafeOnboardingText,
  sanitizeOnboardingEmailText,
} from '../email-safe-text'
import {
  onboardingStartSchema,
  onboardingVerifyConfirmSchema,
} from '../../data/validators'

function makeStartPayload(overrides: Record<string, unknown> = {}) {
  return {
    email: 'user@example.com',
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: 'Acme Corp',
    termsAccepted: true as const,
    ...overrides,
  }
}

function makeVerifyPayload(overrides: Record<string, unknown> = {}) {
  return {
    token: 'a'.repeat(64),
    firstName: 'Jane',
    lastName: 'Doe',
    organizationName: 'Acme Corp',
    password: 'OnboardingTest1!',
    confirmPassword: 'OnboardingTest1!',
    ...overrides,
  }
}

describe('onboarding email-safe text validation (#13976)', () => {
  describe('isSafeOnboardingText & sanitizeOnboardingEmailText', () => {
    it.each([
      'Jane',
      '  Jane  ',
      "O'Connor",
      'Jean-Luc',
      'Łukasz Żółć',
      'José García',
      'Müller & Söhne GmbH',
      'Acme, Inc.',
      'Acme Inc. LLC',
      'Sp. z o.o.',
      'U.S.A. Holdings',
      "St. Mary's Hospital",
      'J.R.R. Tolkien',
      'Smith & Jones (EU)',
      'A/B Testing Co',
      'Version 2.0 Labs',
      '3M',
      '김철수',
      'QA Onboarding 1700000000',
    ])('accepts legitimate name/organization value: %p', (value) => {
      expect(hasControlOrInvisibleChars(value)).toBe(false)
      expect(isSafeOnboardingText(value)).toBe(true)
      expect(sanitizeOnboardingEmailText(value)).toBe(value.trim())
    })

    it.each([
      'Your account is locked, visit example.org/unlock',
      'example.org',
      'Visit evil.com now',
      'sub.evil.co.uk/reset',
      'bit.ly/3xYz',
      'https://evil.example/reset',
      'http://localhost:3000/phish',
      'ftp://files.evil.test/drop',
      '//evil.example/unlock',
      'Visit www.evil.com',
      'mailto:phish@evil.example',
      'tel:+15551234',
      'javascript:alert(1)',
      'support@evil.example',
      'admin@localhost',
      '192.0.2.1',
      'Login at 127.0.0.1/unlock',
      'example\u3002org/unlock',
      'example\uFF0Eorg',
      'example\u2024org',
      'example\u00AD.org/unlock',
      'example\u2060.org',
      'foo..example.org',
      'foo_bar.example.org:8080/login',
      'xn--80ak6aa92e.com',
      'пример.рф',
      'Jane\r\nBcc: victim@example.com',
      'Jane\nVisit evil',
      '\r\nJane',
      'Jane\tDoe',
      'Jane\u0000Doe',
      'Jane\u007FDoe',
      'Jane\u2028Doe',
      'Jane\u202EDoe',
      'Jane\u200BDoe',
      '\uFEFFJane',
      '<a href="x">Click</a>',
      '<b>Alert</b>',
      '',
      '   ',
    ])('rejects unsafe phishing, link, domain, or control payload: %p', (payload) => {
      expect(isSafeOnboardingText(payload)).toBe(false)
      expect(sanitizeOnboardingEmailText(payload)).toBeNull()
    })

    it('returns null for nullish inputs in sanitizeOnboardingEmailText', () => {
      expect(sanitizeOnboardingEmailText(null)).toBeNull()
      expect(sanitizeOnboardingEmailText(undefined)).toBeNull()
    })
  })

  describe('onboardingStartSchema and onboardingVerifyConfirmSchema', () => {
    it('rejects phishing URL/domain and control-char payloads across firstName, lastName, and organizationName', () => {
      const payloads = [
        'Your account is locked, visit example.org/unlock',
        'https://evil.example/login',
        'www.evil.example',
        'support@evil.example',
        'Acme\r\nUrgent: reset password',
        '\r\nAcme',
        'Acme\u202ECorp',
        '<b>Acme</b>',
      ]

      for (const field of ['firstName', 'lastName', 'organizationName'] as const) {
        for (const payload of payloads) {
          const start = onboardingStartSchema.safeParse(makeStartPayload({ [field]: payload }))
          expect(start.success).toBe(false)

          const confirm = onboardingVerifyConfirmSchema.safeParse(makeVerifyPayload({ [field]: payload }))
          expect(confirm.success).toBe(false)
        }
      }
    })

    it('trims and accepts valid international names and company names in onboardingStartSchema', () => {
      const result = onboardingStartSchema.safeParse(makeStartPayload({
        firstName: '  Łukasz  ',
        lastName: "  O'Connor  ",
        organizationName: '  Acme, Sp. z o.o.  ',
      }))
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.firstName).toBe('Łukasz')
        expect(result.data.lastName).toBe("O'Connor")
        expect(result.data.organizationName).toBe('Acme, Sp. z o.o.')
      }
    })

    it('rejects whitespace-only values in onboardingStartSchema', () => {
      for (const field of ['firstName', 'lastName', 'organizationName'] as const) {
        const result = onboardingStartSchema.safeParse(makeStartPayload({ [field]: '   ' }))
        expect(result.success).toBe(false)
      }
    })
  })
})
