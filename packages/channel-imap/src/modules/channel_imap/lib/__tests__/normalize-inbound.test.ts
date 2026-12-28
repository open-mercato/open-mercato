import { classifyOutboundError } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import { isMimeParseError, type MimeParseError } from '@open-mercato/core/modules/communication_channels/lib/parse-mime'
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

  it('settles with a non-transient MimeParseError on a 1,100 image/png Content-ID email (#14650)', async () => {
    const parts: string[] = [
      'Message-ID: <poison-14650@example.com>',
      'From: attacker@example.com',
      'To: bob@example.com',
      'Subject: Many inline images',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b"',
      '',
    ]
    for (let index = 0; index < 1100; index += 1) {
      parts.push(
        '--b',
        'Content-Type: image/png',
        `Content-ID: <img${index}@example.com>`,
        '',
        'x',
      )
    }
    parts.push('--b--', '')
    const poisonMime = Buffer.from(parts.join('\r\n'), 'utf-8')

    let caught: unknown
    try {
      await normalizeInboundImapMessage({
        rawMessage: poisonMime,
        uid: 10,
        accountIdentifier: 'bob@example.com',
        parseTimeoutMs: 250,
      })
    } catch (error) {
      caught = error
    }

    expect(isMimeParseError(caught)).toBe(true)
    const mimeError = caught as MimeParseError
    expect(mimeError.transient).toBe(false)
    expect(['mime_parse_failed', 'mime_parse_timeout']).toContain(mimeError.code)
    expect(classifyOutboundError(mimeError).transient).toBe(false)
  })

  it('preserves simpleParser parity for inline cid images, regular attachments, and zero-byte attachments', async () => {
    const pngBase64 = Buffer.from('PNGDATA', 'utf-8').toString('base64')
    const txtBase64 = Buffer.from('hello attachment', 'utf-8').toString('base64')
    const rawMime = Buffer.from(
      [
        'Message-ID: <attachments-parity@example.com>',
        'From: "Alice" <alice@example.com>',
        'To: bob@example.com',
        'Subject: With inline CID and attachments',
        'Date: Wed, 21 May 2026 10:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="outer"',
        '',
        '--outer',
        'Content-Type: multipart/related; boundary="rel"',
        '',
        '--rel',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>Hello <img src="cid:logo@example.com"></p>',
        '--rel',
        'Content-Type: image/png; name="logo.png"',
        'Content-Disposition: inline; filename="logo.png"',
        'Content-ID: <logo@example.com>',
        'Content-Transfer-Encoding: base64',
        '',
        pngBase64,
        '--rel--',
        '--outer',
        'Content-Type: text/plain; name="note.txt"',
        'Content-Disposition: attachment; filename="note.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        txtBase64,
        '--outer',
        'Content-Type: application/octet-stream; name="empty.bin"',
        'Content-Disposition: attachment; filename="empty.bin"',
        'Content-Transfer-Encoding: base64',
        '',
        '',
        '--outer--',
        '',
      ].join('\r\n'),
      'utf-8',
    )

    const result = await normalizeInboundImapMessage({
      rawMessage: rawMime,
      uid: 99,
      accountIdentifier: 'bob@example.com',
    })

    expect(result.bodyFormat).toBe('html')
    expect(result.body).toContain(`data:image/png;base64,${pngBase64}`)
    expect(result.attachments).toHaveLength(3)
    expect(result.attachments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fileName: 'logo.png', mimeType: 'image/png', inline: true }),
        expect.objectContaining({ fileName: 'note.txt', mimeType: 'text/plain', inline: false }),
        expect.objectContaining({ fileName: 'empty.bin', mimeType: 'application/octet-stream' }),
      ]),
    )
  })
})
