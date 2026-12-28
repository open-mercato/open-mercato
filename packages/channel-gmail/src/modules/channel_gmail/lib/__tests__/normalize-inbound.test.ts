import { classifyOutboundError } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import { isMimeParseError, type MimeParseError } from '@open-mercato/core/modules/communication_channels/lib/parse-mime'
import { normalizeInboundGmailMessage } from '../normalize-inbound'

function buildMime(parts: {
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
  if (parts.html) {
    headers.push('Content-Type: text/html; charset=utf-8')
    return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + parts.html, 'utf-8')
  }
  headers.push('Content-Type: text/plain; charset=utf-8')
  return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + (parts.text ?? ''), 'utf-8')
}

describe('normalizeInboundGmailMessage', () => {
  it('uses Gmail threadId for externalConversationId, not the RFC2822 root', async () => {
    const result = await normalizeInboundGmailMessage({
      rawMessage: buildMime({
        messageId: '<reply@example.com>',
        inReplyTo: '<parent@example.com>',
        references: '<root@example.com> <parent@example.com>',
        from: '"Alice" <alice@gmail.com>',
        to: 'bob@example.com',
        subject: 'Re: original',
        text: 'replying',
      }),
      gmailMessageId: 'gm-msg-100',
      gmailThreadId: 'gm-thread-1',
      gmailLabelIds: ['INBOX', 'IMPORTANT'],
      accountIdentifier: 'bob@example.com',
    })
    expect(result.externalMessageId).toBe('reply@example.com')
    expect(result.externalConversationId).toBe('gmail-thread:gm-thread-1')
    expect(result.replyToExternalId).toBe('parent@example.com')
    expect((result.channelMetadata as { gmailLabelIds: string[] }).gmailLabelIds).toEqual(['INBOX', 'IMPORTANT'])
  })

  it('dates the message with Gmail internalDate, not the sender-written Date header (#6095)', async () => {
    const receivedAt = new Date('2026-05-28T10:00:07.000Z')
    const result = await normalizeInboundGmailMessage({
      rawMessage: buildMime({
        messageId: '<m@example.com>',
        from: 'alice@gmail.com',
        to: 'bob@example.com',
        subject: 'skewed',
        text: 'hi',
        date: 'Tue, 01 Jan 2030 00:00:00 +0000',
      }),
      gmailMessageId: 'gm-msg-101',
      gmailThreadId: 'gm-thread-1',
      accountIdentifier: 'bob@example.com',
      receivedAt,
    })
    expect(result.timestamp).toEqual(receivedAt)
  })

  it('synthesises a deterministic fallback message id when missing', async () => {
    const result = await normalizeInboundGmailMessage({
      rawMessage: buildMime({
        from: 'eve@example.com',
        to: 'bob@example.com',
        subject: 'no id',
        text: 'hi',
      }),
      gmailMessageId: 'gm-msg-7',
      gmailThreadId: 'gm-thread-2',
      accountIdentifier: 'bob@example.com',
    })
    expect(result.externalMessageId).toBe('gmail:gm-msg-7@bob@example.com')
    expect(result.externalConversationId).toBe('gmail-thread:gm-thread-2')
  })

  it('prefers html body when html is present', async () => {
    const result = await normalizeInboundGmailMessage({
      rawMessage: buildMime({
        messageId: '<html@example.com>',
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'rich',
        html: '<p><b>rich</b></p>',
      }),
      gmailMessageId: 'gm-msg-1',
      gmailThreadId: 'gm-thread-1',
      accountIdentifier: 'bob@example.com',
    })
    expect(result.bodyFormat).toBe('html')
    expect(result.body).toContain('<b>rich</b>')
  })

  it('exposes Gmail ids via channelPayload for downstream widgets', async () => {
    const result = await normalizeInboundGmailMessage({
      rawMessage: buildMime({
        messageId: '<msg@example.com>',
        from: 'alice@example.com',
        to: 'bob@example.com',
        subject: 'subj',
        text: 'hi',
      }),
      gmailMessageId: 'gm-msg-9',
      gmailThreadId: 'gm-thread-9',
      gmailLabelIds: ['INBOX'],
      accountIdentifier: 'bob@example.com',
    })
    const payload = result.channelPayload as Record<string, unknown>
    expect(payload.gmailMessageId).toBe('gm-msg-9')
    expect(payload.gmailThreadId).toBe('gm-thread-9')
    expect(payload.gmailLabelIds).toEqual(['INBOX'])
  })

  it('uses Gmail internalDate when the MIME Date header is missing', async () => {
    const fallbackDate = new Date('2026-05-29T10:00:00.000Z')
    const result = await normalizeInboundGmailMessage({
      rawMessage: buildMime({
        messageId: '<msg@example.com>',
        from: 'alice@example.com',
        to: 'bob@example.com',
        text: 'hi',
      }),
      gmailMessageId: 'gm-msg-10',
      gmailThreadId: 'gm-thread-10',
      accountIdentifier: 'bob@example.com',
      fallbackDate,
    })
    expect(result.timestamp).toEqual(fallbackDate)
    expect(result.providerTimestamp).toEqual(fallbackDate)
  })

  it.each([
    { labels: ['SENT'], expectedSentCopy: true },
    { labels: ['INBOX', 'SENT'], expectedSentCopy: true },
    { labels: ['INBOX'], expectedSentCopy: false },
  ])('exposes providerMessageId and isSentCopy for labels $labels (#9077)', async ({ labels, expectedSentCopy }) => {
    const result = await normalizeInboundGmailMessage({
      rawMessage: buildMime({
        messageId: '<gmail-minted@mail.gmail.com>',
        from: 'alice@gmail.com',
        to: 'bob@example.com',
        subject: 'Hello',
        text: 'hi',
      }),
      gmailMessageId: 'gm-msg-9077',
      gmailThreadId: 'gm-thread-9077',
      gmailLabelIds: labels,
      accountIdentifier: 'alice@gmail.com',
    })
    expect(result.channelMetadata).toMatchObject({
      gmailMessageId: 'gm-msg-9077',
      providerMessageId: 'gm-msg-9077',
      isSentCopy: expectedSentCopy,
    })
  })

  it('settles with a non-transient MimeParseError on a 1,100 image/png Content-ID email (#14650)', async () => {
    const parts: string[] = [
      'Message-ID: <poison-gmail-14650@example.com>',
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
      await normalizeInboundGmailMessage({
        rawMessage: poisonMime,
        gmailMessageId: 'gm-poison',
        gmailThreadId: 'gm-thread-poison',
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
})
