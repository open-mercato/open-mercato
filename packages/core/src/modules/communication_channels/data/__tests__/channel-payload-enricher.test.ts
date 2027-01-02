import type { EnricherContext, ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'
import { MAX_INBOUND_EMAIL_HTML_BODY_CHARS } from '../../lib/email-mime'

const findWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: jest.fn(),
}))

const { enrichers } = require('../enrichers') as typeof import('../enrichers')

const PAYLOAD_ENRICHER_ID = 'communication_channels.message-channel'

function getPayloadEnricher(): ResponseEnricher {
  const enricher = enrichers.find((e) => e.id === PAYLOAD_ENRICHER_ID)
  if (!enricher) throw new Error('[internal] payload enricher not registered')
  return enricher
}

function makeContext(messageId: string, senderUserId = 'author-1'): EnricherContext {
  const joinBuilder: any = {
    onRef: jest.fn(() => joinBuilder),
    on: jest.fn(() => joinBuilder),
  }
  const participantQuery: any = {
    selectFrom: jest.fn(() => participantQuery),
    leftJoin: jest.fn((_table: string, join: (builder: any) => unknown) => {
      join(joinBuilder)
      return participantQuery
    }),
    select: jest.fn(() => participantQuery),
    distinct: jest.fn(() => participantQuery),
    where: jest.fn(() => participantQuery),
    execute: jest.fn(async () => [{ id: messageId, sender_user_id: senderUserId }]),
  }
  return {
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    em: { getKysely: () => participantQuery },
    container: {},
  }
}

async function enrichOne(record: Record<string, unknown>, senderUserId?: string): Promise<Record<string, unknown>> {
  const enricher = getPayloadEnricher()
  const [out] = await enricher.enrichMany!([record], makeContext(String(record.id), senderUserId))
  return out as Record<string, unknown>
}

describe('communication_channels message-channel-payload enricher', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('sanitizes email HTML on the server and exposes a sanitizedHtml field with scripts stripped', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        messageId: 'msg-1',
        channelContentType: 'email/rfc822',
        channelPayload: { html: '<p>Hello</p><script>alert(1)</script>' },
        interactiveState: null,
        channelMetadata: null,
      },
    ])

    const out = await enrichOne({ id: 'msg-1' })
    const payload = out._channelPayload as { sanitizedHtml?: unknown }

    expect(typeof payload.sanitizedHtml).toBe('string')
    expect(payload.sanitizedHtml as string).toContain('<p>Hello</p>')
    expect(payload.sanitizedHtml as string).not.toContain('<script>')
    expect(payload.sanitizedHtml as string).not.toContain('alert(1)')
  })

  it('strips classes from rendered email HTML while preserving the raw provider payload', async () => {
    const rawHtml = '<p class="email-body">Hello</p>'
    findWithDecryptionMock.mockResolvedValue([{
      messageId: 'msg-email-classes',
      channelContentType: 'email/rfc822',
      channelPayload: { html: rawHtml },
    }])

    const out = await enrichOne({ id: 'msg-email-classes' })
    const payload = out._channelPayload as { sanitizedHtml: string; channelPayload: { html: string } }

    expect(payload.sanitizedHtml).toBe('<p>Hello</p>')
    expect(payload.channelPayload.html).toBe(rawHtml)
  })

  it('returns bounded email formatting in the enriched message detail', async () => {
    const rawHtml = '<p style="font-size:125%;padding:100px">Hello</p>'
    findWithDecryptionMock.mockResolvedValue([{
      messageId: 'msg-email-formatting',
      channelContentType: 'email/rfc822',
      channelPayload: { html: rawHtml },
    }])

    const out = await enrichOne({ id: 'msg-email-formatting' })
    expect(out._channelPayload).toMatchObject({
      sanitizedHtml: '<p style="font-size:125%">Hello</p>',
      channelPayload: { html: rawHtml },
    })
  })

  it('sanitizes an inbound email with a 125,000-character unclosed color value without stalling (#14950)', async () => {
    const rawHtml = `<p style="color:rgb(${' '.repeat(125_000)}">Safe text</p>`
    findWithDecryptionMock.mockResolvedValue([{
      messageId: 'msg-email-color-redos',
      channelContentType: 'email/rfc822',
      channelPayload: { html: rawHtml },
    }])

    const startMs = performance.now()
    const out = await enrichOne({ id: 'msg-email-color-redos' })
    const elapsedMs = performance.now() - startMs

    expect(elapsedMs).toBeLessThan(500)
    expect(out._channelPayload).toMatchObject({
      sanitizedHtml: '<p>Safe text</p>',
    })
  })

  it('bounds legacy stored HTML exceeding the inbound cap during sanitization (#14950)', async () => {
    const legacyHtml = `<p>Legacy start</p><p>${'y'.repeat(MAX_INBOUND_EMAIL_HTML_BODY_CHARS + 4_096)}</p><p>LEGACY-TAIL</p>`
    findWithDecryptionMock.mockResolvedValue([{
      messageId: 'msg-email-legacy-oversized',
      channelContentType: 'email/rfc822',
      channelPayload: { html: legacyHtml },
    }])

    const startMs = performance.now()
    const out = await enrichOne({ id: 'msg-email-legacy-oversized' })
    const elapsedMs = performance.now() - startMs
    const payload = out._channelPayload as { sanitizedHtml: string }

    expect(elapsedMs).toBeLessThan(500)
    expect(payload.sanitizedHtml).toContain('<p>Legacy start</p>')
    expect(payload.sanitizedHtml).not.toContain('LEGACY-TAIL')
  })

  it('leaves sanitizedHtml null for non-email payloads', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        messageId: 'msg-2',
        channelContentType: 'slack/blocks',
        channelPayload: { blocks: [{ type: 'section' }] },
        interactiveState: null,
        channelMetadata: null,
      },
    ])

    const out = await enrichOne({ id: 'msg-2' })
    const payload = out._channelPayload as { sanitizedHtml?: unknown }

    expect(payload.sanitizedHtml).toBeNull()
  })

  it('defers remote images before returning email HTML to the browser', async () => {
    const rawHtml = '<img src="https://sender.example/pixel.gif" /><img src="data:image/png;base64,iVBORw0KGgo=" />'
    findWithDecryptionMock.mockResolvedValue([{
      messageId: 'msg-remote-image',
      channelContentType: 'email/rfc822',
      channelPayload: { html: rawHtml },
    }])

    const out = await enrichOne({ id: 'msg-remote-image' })
    const payload = out._channelPayload as { sanitizedHtml: string; channelPayload: { html: string } }

    expect(payload.sanitizedHtml).toContain('data-channel-remote-src="https://sender.example/pixel.gif"')
    expect(payload.sanitizedHtml).not.toMatch(/\ssrc="https?:/)
    expect(payload.sanitizedHtml).toContain('src="data:image/png;base64,iVBORw0KGgo="')
    expect(payload.channelPayload.html).toBe(rawHtml)
  })

  it('leaves sanitizedHtml null for email payloads without an html body', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        messageId: 'msg-3',
        channelContentType: 'email/rfc822',
        channelPayload: { text: 'plain only' },
        interactiveState: null,
        channelMetadata: null,
      },
    ])

    const out = await enrichOne({ id: 'msg-3' })
    const payload = out._channelPayload as { sanitizedHtml?: unknown }

    expect(payload.sanitizedHtml).toBeNull()
  })

  describe.each(['pending', 'failed'])('BCC in %s mailbox link metadata', (deliveryStatus) => {
    const legacyLink = () => ({
      messageId: 'msg-bcc',
      deliveryStatus,
      channelContentType: 'text/plain',
      channelPayload: { text: 'Hi' },
      channelMetadata: {
        to: ['a@example.com'], cc: ['c@example.com'], bcc: ['hidden@example.com'], subject: 'Quote',
        rejected: ['hidden@example.com'],
        lastErrorMetadata: { accepted: [], rejected: ['hidden@example.com'], rejectedTransient: ['hidden@example.com'] },
      },
    })

    it('hides BCC from a recipient who is not the author', async () => {
      findWithDecryptionMock.mockResolvedValue([legacyLink()])

      const out = await enrichOne({ id: 'msg-bcc' }, 'author-1')
      const payload = out._channelPayload as { channelMetadata: Record<string, unknown> }

      expect(payload.channelMetadata).toEqual({ to: ['a@example.com'], cc: ['c@example.com'], subject: 'Quote' })
      expect(JSON.stringify(out)).not.toContain('hidden@example.com')
    })

    it('keeps BCC for the author', async () => {
      findWithDecryptionMock.mockResolvedValue([legacyLink()])

      const out = await enrichOne({ id: 'msg-bcc' }, 'user-1')
      const payload = out._channelPayload as { channelMetadata: Record<string, unknown> }

      expect(payload.channelMetadata.bcc).toEqual(['hidden@example.com'])
    })

    it('redacts case-variant BCC keys and nested headers.Bcc for non-authors', async () => {
      findWithDecryptionMock.mockResolvedValue([{
        ...legacyLink(),
        channelMetadata: {
          to: ['a@example.com'],
          Bcc: ['upper@example.com'],
          headers: { Subject: 'Quote', Bcc: 'header-bcc@example.com', 'X-Trace': 'ok' },
        },
      }])

      const out = await enrichOne({ id: 'msg-bcc' }, 'author-1')
      const payload = out._channelPayload as { channelMetadata: Record<string, unknown> }

      expect(payload.channelMetadata).toEqual({
        to: ['a@example.com'],
        headers: { Subject: 'Quote', 'X-Trace': 'ok' },
      })
      expect(JSON.stringify(out)).not.toContain('upper@example.com')
      expect(JSON.stringify(out)).not.toContain('header-bcc@example.com')
    })

    it('redacts array-formatted BCC headers and nested bcc fields for non-authors', async () => {
      findWithDecryptionMock.mockResolvedValue([{
        ...legacyLink(),
        channelMetadata: {
          to: ['a@example.com'],
          envelope: { to: ['a@example.com'], bcc: ['nested-bcc@example.com'] },
          headers: [
            { name: 'Subject', value: 'Quote' },
            { name: 'Bcc', value: 'array-bcc@example.com' },
            ['BCC', 'tuple-bcc@example.com'],
          ],
        },
      }])

      const out = await enrichOne({ id: 'msg-bcc' }, 'author-1')
      const payload = out._channelPayload as { channelMetadata: Record<string, unknown> }

      expect(payload.channelMetadata).toEqual({
        to: ['a@example.com'],
        envelope: { to: ['a@example.com'] },
        headers: [{ name: 'Subject', value: 'Quote' }],
      })
      expect(JSON.stringify(out)).not.toContain('nested-bcc@example.com')
      expect(JSON.stringify(out)).not.toContain('array-bcc@example.com')
      expect(JSON.stringify(out)).not.toContain('tuple-bcc@example.com')
    })

    it('redacts BCC on inbound links even when sender_user_id matches the viewer (technical sender)', async () => {
      findWithDecryptionMock.mockResolvedValue([{
        ...legacyLink(),
        direction: 'inbound',
        channelPayload: { text: 'Hi', bcc: [{ address: 'payload-bcc@example.com' }] },
      }])

      const out = await enrichOne({ id: 'msg-bcc' }, 'user-1')
      const payload = out._channelPayload as {
        channelMetadata: Record<string, unknown>
        channelPayload: Record<string, unknown>
      }

      expect(payload.channelMetadata).toEqual({ to: ['a@example.com'], cc: ['c@example.com'], subject: 'Quote' })
      expect(payload.channelPayload).toEqual({ text: 'Hi' })
      expect(JSON.stringify(out)).not.toContain('hidden@example.com')
      expect(JSON.stringify(out)).not.toContain('payload-bcc@example.com')
    })
  })
})
