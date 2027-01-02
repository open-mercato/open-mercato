import { normalizeInboundImapMessage } from '../normalize-inbound'

function buildMimeMessage(parts: {
  messageId?: string
  inReplyTo?: string
  references?: string
  subject?: string
  from?: string
  to?: string
  date?: string
  text?: string
  html?: string
}): Buffer {
  const headers: string[] = []
  if (parts.messageId) headers.push(`Message-ID: ${parts.messageId}`)
  if (parts.inReplyTo) headers.push(`In-Reply-To: ${parts.inReplyTo}`)
  if (parts.references) headers.push(`References: ${parts.references}`)
  if (parts.subject) headers.push(`Subject: ${parts.subject}`)
  if (parts.from) headers.push(`From: ${parts.from}`)
  if (parts.to) headers.push(`To: ${parts.to}`)
  if (parts.date) headers.push(`Date: ${parts.date}`)
  headers.push('MIME-Version: 1.0')
  if (parts.html && parts.text) {
    headers.push('Content-Type: multipart/alternative; boundary="alt-boundary"')
    const body = [
      '',
      '--alt-boundary',
      'Content-Type: text/plain; charset=utf-8',
      '',
      parts.text,
      '--alt-boundary',
      'Content-Type: text/html; charset=utf-8',
      '',
      parts.html,
      '--alt-boundary--',
      '',
    ].join('\r\n')
    return Buffer.from(headers.join('\r\n') + body, 'utf-8')
  }
  if (parts.html) {
    headers.push('Content-Type: text/html; charset=utf-8')
    return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + parts.html, 'utf-8')
  }
  headers.push('Content-Type: text/plain; charset=utf-8')
  return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + (parts.text ?? ''), 'utf-8')
}

describe('normalizeInboundImapMessage', () => {
  it('uses the Message-ID header as externalMessageId', async () => {
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        messageId: '<root@example.com>',
        from: '"Alice" <alice@example.com>',
        to: 'bob@example.com',
        subject: 'Greetings',
        text: 'Hello world',
        date: 'Wed, 21 May 2026 10:00:00 +0000',
      }),
      uid: 42,
      accountIdentifier: 'bob@example.com',
    })
    expect(result.externalMessageId).toBe('root@example.com')
    expect(result.externalConversationId).toBe('root@example.com')
    expect(result.senderIdentifier).toBe('alice@example.com')
    expect(result.senderDisplayName).toBe('Alice')
    expect(result.subject).toBe('Greetings')
    expect(result.body).toContain('Hello world')
    expect(result.bodyFormat).toBe('text')
    expect(result.channelContentType).toBe('email/mime')
  })

  it('dates the message with INTERNALDATE, not the sender-written Date header (#6095)', async () => {
    const receivedAt = new Date('2026-05-21T10:00:07.000Z')
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        messageId: '<skewed@example.com>',
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'skewed',
        text: 'hi',
        date: 'Tue, 01 Jan 2030 00:00:00 +0000',
      }),
      uid: 43,
      accountIdentifier: 'bob@example.com',
      receivedAt,
    })
    expect(result.timestamp).toEqual(receivedAt)
  })

  it('synthesises a deterministic fallback message id when missing', async () => {
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        from: 'eve@example.com',
        to: 'bob@example.com',
        subject: 'no id',
        text: 'hi',
      }),
      uid: 7,
      accountIdentifier: 'bob@example.com',
    })
    expect(result.externalMessageId).toBe('imap:7@bob@example.com')
    expect(result.externalConversationId).toBe('imap:7@bob@example.com')
  })

  it('threads replies via In-Reply-To and root References', async () => {
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        messageId: '<reply@example.com>',
        inReplyTo: '<parent@example.com>',
        references: '<root@example.com> <parent@example.com>',
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'Re: original',
        text: 'replying',
      }),
      uid: 100,
      accountIdentifier: 'bob@example.com',
    })
    expect(result.externalMessageId).toBe('reply@example.com')
    expect(result.replyToExternalId).toBe('parent@example.com')
    expect(result.externalConversationId).toBe('root@example.com')
    expect((result.channelMetadata as { references: string[] }).references).toEqual([
      'root@example.com',
      'parent@example.com',
    ])
  })

  it('prefers html body when both html and text are present', async () => {
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        messageId: '<html@example.com>',
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'rich',
        text: 'plain',
        html: '<p><b>rich</b></p>',
      }),
      uid: 1,
      accountIdentifier: 'bob@example.com',
    })
    expect(result.bodyFormat).toBe('html')
    expect(result.body).toContain('<b>rich</b>')
  })

  it('uses IMAP INTERNALDATE when the MIME Date header is missing', async () => {
    const fallbackDate = new Date('2026-05-29T10:00:00.000Z')
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        messageId: '<fallback-date@example.com>',
        from: 'alice@example.com',
        to: 'bob@example.com',
        text: 'hi',
      }),
      uid: 101,
      accountIdentifier: 'bob@example.com',
      fallbackDate,
    })
    expect(result.timestamp).toEqual(fallbackDate)
    expect(result.providerTimestamp).toEqual(fallbackDate)
  })

  it('normalizes 10,000 nested <div> HTML without throwing Failed to parse HTML', async () => {
    const html = `${'<div>'.repeat(10_000)}Deep IMAP message${'</div>'.repeat(10_000)}`
    const start = performance.now()
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        messageId: '<deep-divs@example.com>',
        from: 'attacker@example.com',
        to: 'bob@example.com',
        subject: 'Deep HTML',
        html,
      }),
      uid: 10,
      accountIdentifier: 'bob@example.com',
    })
    expect(performance.now() - start).toBeLessThan(500)
    expect(result.bodyFormat).toBe('html')
    expect(result.channelPayload.text).toBe('Deep IMAP message')
  })

  it('normalizes 2 MB of 100 nested blockquotes quickly without blocking the event loop', async () => {
    const body = 'quote word '.repeat(180_000)
    const html = `${'<blockquote>'.repeat(100)}${body}${'</blockquote>'.repeat(100)}`
    const start = performance.now()
    const result = await normalizeInboundImapMessage({
      rawMessage: buildMimeMessage({
        messageId: '<deep-quotes@example.com>',
        from: 'attacker@example.com',
        to: 'bob@example.com',
        subject: 'Nested quotes',
        html,
      }),
      uid: 11,
      accountIdentifier: 'bob@example.com',
    })
    expect(performance.now() - start).toBeLessThan(1000)
    expect(result.bodyFormat).toBe('html')
    expect(result.channelPayload.text).toBeNull()
  })

  it('keeps both text and HTML parts for multipart/mixed emails with a text part next to an HTML part', async () => {
    const mixedMime = Buffer.from(
      [
        'Message-ID: <mixed-1@example.com>',
        'From: alice@example.com',
        'To: bob@example.com',
        'Subject: Mixed parts',
        'Date: Wed, 21 May 2026 10:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="mix-boundary"',
        '',
        '--mix-boundary',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'First plain part',
        '--mix-boundary',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>Second HTML part</p>',
        '--mix-boundary--',
        '',
      ].join('\r\n'),
      'utf-8',
    )

    const result = await normalizeInboundImapMessage({
      rawMessage: mixedMime,
      uid: 12,
      accountIdentifier: 'bob@example.com',
    })

    expect(result.bodyFormat).toBe('html')
    expect(result.body).toContain('First plain part')
    expect(result.body).toContain('Second HTML part')
    expect(result.channelPayload.text).toContain('First plain part')
    expect(result.channelPayload.text).toContain('Second HTML part')
  })
})
