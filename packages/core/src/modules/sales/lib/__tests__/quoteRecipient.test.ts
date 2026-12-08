/** @jest-environment node */
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { hashQuoteRecipientEmail, resolveQuoteEmail } from '../quoteRecipient'

describe('resolveQuoteEmail', () => {
  test('prefers the explicit Send to address, then the snapshot contact, then the customer email', () => {
    const snapshot = {
      contact: { email: 'contact@example.com' },
      customer: { primaryEmail: 'customer@example.com' },
    }
    expect(resolveQuoteEmail({ metadata: { customerEmail: ' chosen@example.com ' }, customerSnapshot: snapshot })).toBe(
      'chosen@example.com',
    )
    expect(resolveQuoteEmail({ metadata: { customerEmail: '  ' }, customerSnapshot: snapshot })).toBe('contact@example.com')
    expect(resolveQuoteEmail({ metadata: null, customerSnapshot: { customer: { primaryEmail: 'customer@example.com' } } })).toBe(
      'customer@example.com',
    )
  })

  test('reads JSON string snapshots and rejects invalid addresses', () => {
    expect(
      resolveQuoteEmail({ metadata: null, customerSnapshot: JSON.stringify({ customer: { primaryEmail: 'json@example.com' } }) as never }),
    ).toBe('json@example.com')
    expect(resolveQuoteEmail({ metadata: { customerEmail: 'not-an-email' }, customerSnapshot: null })).toBeNull()
    expect(resolveQuoteEmail({ metadata: null, customerSnapshot: null })).toBeNull()
  })
})

describe('sent_to_email_hash', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  test('with a pepper the send-route hash matches lookupHashCandidates of the portal user email', () => {
    process.env.LOOKUP_HASH_PEPPER = 'quote-recipient-pepper'
    const stored = hashQuoteRecipientEmail('Buyer@Example.com')
    expect(stored.startsWith('v2:')).toBe(true)
    expect(lookupHashCandidates('buyer@example.com ')).toContain(stored)
  })

  test('without a pepper the legacy digest still matches', () => {
    delete process.env.LOOKUP_HASH_PEPPER
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    const stored = hashQuoteRecipientEmail('buyer@example.com')
    expect(lookupHashCandidates('BUYER@example.com')).toContain(stored)
  })
})
