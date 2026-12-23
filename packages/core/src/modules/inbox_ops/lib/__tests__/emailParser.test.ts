/** @jest-environment node */

import { MAX_ADDRESS_FIELD_LENGTH, parseAddressListField, parseInboundEmail } from '../emailParser'

describe('parseInboundEmail', () => {
  it('parses basic email fields', () => {
    const result = parseInboundEmail({
      from: 'John Doe <john@example.com>',
      to: 'ops@inbox.mercato.local',
      subject: 'New order request',
      text: 'Please create an order for 10 widgets.',
      messageId: '<msg-001@example.com>',
    })

    expect(result.from).toEqual({ name: 'John Doe', email: 'john@example.com' })
    expect(result.subject).toBe('New order request')
    expect(result.messageId).toBe('<msg-001@example.com>')
    expect(result.cleanedText).toContain('Please create an order')
    expect(result.contentHash).toBeTruthy()
    expect(typeof result.contentHash).toBe('string')
  })

  it('handles missing subject with fallback', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Some text',
    })

    expect(result.subject).toBe('(no subject)')
  })

  it('parses email address without display name', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Hello',
    })

    expect(result.from).toEqual({ email: 'john@example.com' })
    expect(result.from.name).toBeUndefined()
  })

  it('strips HTML to extract text when no plain text provided', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      html: '<p>Hello <b>World</b></p><style>.foo{}</style><script>alert(1)</script>',
    })

    expect(result.cleanedText).toContain('Hello World')
    expect(result.cleanedText).not.toContain('<p>')
    expect(result.cleanedText).not.toContain('<style>')
    expect(result.cleanedText).not.toContain('alert')
  })

  it('strips signatures from email body', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Please place the order.\n\n--\nJohn Doe\nSales Manager',
    })

    expect(result.cleanedText).toContain('Please place the order')
    expect(result.cleanedText).not.toContain('Sales Manager')
  })

  it('strips "Sent from" signature patterns', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Order confirmed.\n\nSent from my iPhone',
    })

    expect(result.cleanedText).toContain('Order confirmed')
    expect(result.cleanedText).not.toContain('Sent from')
  })

  it('strips quoted replies', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Yes, confirmed.\n\nOn Jan 15, 2026, Alice wrote:\n> Please confirm your order.\n> Regards,\n> Alice',
    })

    expect(result.cleanedText).toContain('Yes, confirmed')
    expect(result.cleanedText).not.toContain('Please confirm your order')
  })

  it('generates consistent content hash for same input', () => {
    const payload = {
      from: 'john@example.com',
      subject: 'Order',
      text: 'Some content here',
    }

    const result1 = parseInboundEmail(payload)
    const result2 = parseInboundEmail(payload)

    expect(result1.contentHash).toBe(result2.contentHash)
    expect(result1.contentHash).toHaveLength(64) // SHA-256 hex
  })

  it('keeps display names containing commas together across recipient lists', () => {
    const { to } = parseInboundEmail({ to: ['"Doe, Alex" <alex@example.com>, <ops@EXAMPLE.COM>'] })
    expect(to).toEqual([{ name: 'Doe, Alex', email: 'alex@example.com' }, { name: '', email: 'ops@example.com' }])
  })

  it('includes the entire body and both alternatives even for long templates', () => {
    const prefix = 'Order terms '.repeat(100)
    const hash = (text: string, html?: string) => parseInboundEmail({ text, html }).contentHash
    expect(hash(prefix + '10 units')).not.toBe(hash(prefix + '20 units'))
    expect(hash(prefix, '<b>10 units</b>')).not.toBe(hash(prefix, '<b>20 units</b>'))
    expect(hash('a\r\nb')).toBe(hash('a\nb'))
  })

  it('generates different hashes for different content', () => {
    const result1 = parseInboundEmail({ from: 'a@b.com', subject: 'A', text: 'Hello' })
    const result2 = parseInboundEmail({ from: 'a@b.com', subject: 'B', text: 'Hello' })

    expect(result1.contentHash).not.toBe(result2.contentHash)
  })

  it('handles empty body gracefully', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      subject: 'Empty',
    })

    expect(result.cleanedText).toBe('')
    expect(result.threadMessages).toHaveLength(1)
    expect(result.rawText).toBeNull()
    expect(result.rawHtml).toBeNull()
  })

  it('parses multiple recipients', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      to: ['ops@inbox.mercato.local', 'Alice <alice@example.com>'],
      text: 'Hello',
    })

    expect(result.to).toHaveLength(2)
    expect(result.to[0].email).toBe('ops@inbox.mercato.local')
    expect(result.to[1]).toEqual({ name: 'Alice', email: 'alice@example.com' })
  })

  it('preserves raw text and html', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Raw text content',
      html: '<p>Raw HTML</p>',
    })

    expect(result.rawText).toBe('Raw text content')
    expect(result.rawHtml).toBe('<p>Raw HTML</p>')
  })

  it('parses references as array', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Hello',
      references: '<ref-1@example.com> <ref-2@example.com>',
      inReplyTo: '<ref-2@example.com>',
      replyTo: 'reply@example.com',
    })

    expect(result.references).toEqual(['<ref-1@example.com>', '<ref-2@example.com>'])
    expect(result.inReplyTo).toBe('<ref-2@example.com>')
    expect(result.replyTo).toBe('reply@example.com')
  })

  it('splits forwarded message threads', () => {
    const text = [
      'Please process this order.',
      '',
      '---------- Forwarded message ----------',
      'From: Alice <alice@example.com>',
      '',
      'We need 100 units of Widget A.',
    ].join('\n')

    const result = parseInboundEmail({
      from: 'john@example.com',
      text,
    })

    expect(result.threadMessages.length).toBeGreaterThanOrEqual(1)
    expect(result.threadMessages[0].from.email).toBe('john@example.com')
  })

  it('normalizes whitespace', () => {
    const result = parseInboundEmail({
      from: 'john@example.com',
      text: 'Line 1\r\nLine 2\r\n\r\n\r\n\r\nLine 3',
    })

    expect(result.cleanedText).not.toContain('\r')
    expect(result.cleanedText).not.toMatch(/\n{3,}/)
  })

  it('handles quoted display names', () => {
    const result = parseInboundEmail({
      from: '"Doe, John" <john@example.com>',
      text: 'Hello',
    })

    expect(result.from).toEqual({ name: 'Doe, John', email: 'john@example.com' })
  })

  it('preserves display names with single quotes or embedded angle brackets', () => {
    expect(parseAddressListField("'Alice Smith' <alice@example.com>")).toEqual([
      { name: 'Alice Smith', email: 'alice@example.com' },
    ])
    expect(parseAddressListField('Team <ops> <ops@example.com>')).toEqual([
      { name: 'Team <ops>', email: 'ops@example.com' },
    ])
  })

  it('rejects oversized address inputs including 32,000 spaces and 32,000 angle brackets in linear time', () => {
    const longSpaces = `a${' '.repeat(32_000)}b`
    const longOpenAngles = '<'.repeat(32_000)
    const longOpenAnglesClosed = `${'<'.repeat(32_000)}>`

    const startedAt = performance.now()
    expect(parseAddressListField(longSpaces)).toEqual([])
    expect(parseAddressListField(longOpenAngles)).toEqual([])
    expect(parseAddressListField(longOpenAnglesClosed)).toEqual([])
    expect(parseInboundEmail({ from: longSpaces, to: longOpenAngles }).from).toEqual({ email: '' })
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(100)
  })

  it('handles near-limit runs of spaces and angle brackets without quadratic backtracking', () => {
    const nearLimitSpaces = `a${' '.repeat(MAX_ADDRESS_FIELD_LENGTH - 2)}b`
    const nearLimitAngles = `${'<'.repeat(MAX_ADDRESS_FIELD_LENGTH - 1)}>`
    const validAtLimit = `${'A'.repeat(MAX_ADDRESS_FIELD_LENGTH - ' <ops@example.com>'.length)} <ops@example.com>`
    const overLimit = `${'A'.repeat(MAX_ADDRESS_FIELD_LENGTH - ' <ops@example.com>'.length + 1)} <ops@example.com>`

    expect(validAtLimit.length).toBe(MAX_ADDRESS_FIELD_LENGTH)
    expect(overLimit.length).toBe(MAX_ADDRESS_FIELD_LENGTH + 1)

    const startedAt = performance.now()
    expect(parseAddressListField(nearLimitSpaces)).toEqual([{ email: nearLimitSpaces }])
    expect(parseAddressListField(nearLimitAngles)).toEqual([{ email: nearLimitAngles }])
    expect(parseAddressListField(validAtLimit)).toEqual([
      { name: 'A'.repeat(MAX_ADDRESS_FIELD_LENGTH - ' <ops@example.com>'.length), email: 'ops@example.com' },
    ])
    expect(parseAddressListField(overLimit)).toEqual([])
    expect(parseAddressListField(['John Doe <john@example.com>', `a${' '.repeat(32_000)}b`])).toEqual([
      { name: 'John Doe', email: 'john@example.com' },
    ])
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(100)
  })

  it('caps parsed recipient count when maxItems is specified and ignores non-string from values', () => {
    const manyCommaAddresses = Array.from({ length: 5_000 }, (_, idx) => `u${idx}@example.com`).join(',')
    const manyArrayAddresses = Array.from({ length: 5_000 }, () => 'dup@example.com')

    expect(parseAddressListField(manyCommaAddresses, { maxItems: 1001 })).toHaveLength(1001)
    expect(parseAddressListField(manyArrayAddresses, { maxItems: 1001 })).toHaveLength(1001)
    expect(parseAddressListField(manyCommaAddresses, { maxItems: 0 })).toEqual([])
    expect(parseInboundEmail({ from: 12345 as unknown as string, text: 'hello' }).from).toEqual({ email: '' })
  })
})
