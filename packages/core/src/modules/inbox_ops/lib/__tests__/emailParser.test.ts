/** @jest-environment node */

import { parseInboundEmail } from '../emailParser'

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

  it('preserves pre-header lines, inner headers, and separator lines in splitThread', () => {
    const text = [
      'Please review this forwarded thread.',
      '',
      '---------- Forwarded message ----------',
      'PRE_HEADER_MARKER_14658',
      'From: Alice Buyer <alice@buyer.example>',
      'To: Bob Sales <bob@sales.example>',
      'CC: Carol Audit <carol@audit.example>',
      'Date: Mon, 15 Jan 2026 10:00:00 +0000',
      'Subject: INNER_SUBJECT_MARKER_14658',
      '',
      'We would like to proceed with the order.',
      '',
      'On Jan 14, 2026, SEPARATOR_MARKER_14658 wrote:',
      '> Earlier quoted reply text.',
    ].join('\n')

    const result = parseInboundEmail({
      from: 'forwarder@company.example',
      to: 'ops@inbox.example',
      subject: 'Fwd: Order request',
      text,
    })

    expect(result.threadMessages).toHaveLength(3)
    expect(result.threadMessages[0]).toMatchObject({
      from: { email: 'forwarder@company.example' },
      to: [{ email: 'ops@inbox.example' }],
      subject: 'Fwd: Order request',
      isForwarded: false,
    })
    expect(result.threadMessages[1]).toMatchObject({
      from: { name: 'Alice Buyer', email: 'alice@buyer.example' },
      to: [{ name: 'Bob Sales', email: 'bob@sales.example' }],
      cc: [{ name: 'Carol Audit', email: 'carol@audit.example' }],
      subject: 'INNER_SUBJECT_MARKER_14658',
      isForwarded: true,
    })
    expect(result.threadMessages[1].body).toContain('---------- Forwarded message ----------')
    expect(result.threadMessages[1].body).toContain('PRE_HEADER_MARKER_14658')
    expect(result.threadMessages[1].body).toContain('We would like to proceed with the order.')

    expect(result.threadMessages[2].isForwarded).toBe(true)
    expect(result.threadMessages[2].body).toContain('On Jan 14, 2026, SEPARATOR_MARKER_14658 wrote:')
    expect(result.threadMessages[2].body).toContain('> Earlier quoted reply text.')
  })

  it('preserves duplicate headers, commented Date headers, and inner subjects when mail starts with a forwarded block', () => {
    const text = [
      '---------- Forwarded message ----------',
      'From: Alice <alice@example.com>',
      'Date: Mon, 15 Jan 2026 10:00:00 +0000 (COMMENTED_DATE_MARKER)',
      'Subject: FIRST_INNER_SUBJECT',
      'Subject: SECOND_INNER_SUBJECT',
      '',
      'Body content.',
    ].join('\n')

    const result = parseInboundEmail({
      from: 'outer@example.com',
      subject: 'Outer subject',
      text,
    })

    expect(result.threadMessages).toHaveLength(1)
    expect(result.threadMessages[0].isForwarded).toBe(true)
    expect(result.threadMessages[0].subject).toBe('FIRST_INNER_SUBJECT')
    expect(result.threadMessages[0].body).toContain('COMMENTED_DATE_MARKER')
    expect(result.threadMessages[0].body).toContain('SECOND_INNER_SUBJECT')
    expect(result.threadMessages[0].body).toContain('Body content.')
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
})
