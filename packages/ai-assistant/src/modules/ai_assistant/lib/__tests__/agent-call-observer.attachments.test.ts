import { createHash } from 'node:crypto'
import type { LanguageModelCallStartEvent } from 'ai'
import {
  createSynthesizedModelCall,
  summarizeObservedMessages,
  toModelCallStartEvent,
} from '../agent-call-observer'

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

describe('agent-call-observer pre-clone attachment summarization', () => {
  it('summarizes all AI SDK v7 file and image shapes before cloneForObserver in toModelCallStartEvent', () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    const abBytes = new Uint8Array([1, 2, 3, 4]).buffer
    const signedUrl = new URL('https://storage.example.com/private/secret?sig=abc123')
    const dataUri = `data:image/webp;base64,${Buffer.from('webp-bytes').toString('base64')}`
    const textPayload = 'hello utf8 text'
    const refPayload = { fileId: 'file_abc', provider: 'openai' }
    const existingSummary = {
      type: 'file',
      mediaType: 'application/pdf',
      bytes: 99,
      sha256: 'a'.repeat(64),
    }

    const cloneSpy = jest.spyOn(globalThis, 'structuredClone')
    try {
      const startEvent = toModelCallStartEvent(
        {
          callId: 'call-v7',
          provider: 'anthropic',
          modelId: 'claude-sonnet-4-6',
          instructions: 'Analyze carefully.',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Inspect all files' },
                { type: 'file', mediaType: 'application/pdf', data: pdfBytes },
                { type: 'file', mediaType: 'application/pdf', data: { type: 'data', data: pdfBytes } },
                { type: 'image', mediaType: 'image/png', image: pngBytes },
                { type: 'file', mediaType: 'application/octet-stream', data: abBytes },
                { type: 'file', mediaType: 'application/pdf', data: { type: 'url', url: signedUrl } },
                { type: 'file', mediaType: 'image/png', url: signedUrl.href },
                { type: 'file', data: dataUri },
                { type: 'file', mediaType: 'text/plain', data: { type: 'text', text: textPayload } },
                { type: 'file', mediaType: 'application/pdf', data: { type: 'reference', reference: refPayload } },
                { type: 'file', mediaType: 'application/pdf', data: refPayload },
                existingSummary,
              ],
            },
          ],
          tools: [],
        } as unknown as LanguageModelCallStartEvent,
        { stepNumber: 0, startedAtMs: 1000 },
      )

      // Verify structuredClone NEVER received raw Uint8Array / Buffer / ArrayBuffer / signed URL
      for (const call of cloneSpy.mock.calls) {
        const serialized = JSON.stringify(call[0])
        expect(serialized).not.toContain('sig=abc123')
        expect(serialized).not.toContain('webp-bytes')
      }

      const content = (startEvent.messages[0] as { content: unknown[] }).content
      expect(content[0]).toEqual({ type: 'text', text: 'Inspect all files' })
      expect(content[1]).toEqual({ type: 'file', mediaType: 'application/pdf', bytes: 8, sha256: sha256(pdfBytes) })
      expect(content[2]).toEqual({ type: 'file', mediaType: 'application/pdf', bytes: 8, sha256: sha256(pdfBytes) })
      expect(content[3]).toEqual({ type: 'file', mediaType: 'image/png', bytes: 4, sha256: sha256(pngBytes) })
      expect(content[4]).toEqual({
        type: 'file',
        mediaType: 'application/octet-stream',
        bytes: 4,
        sha256: sha256(new Uint8Array([1, 2, 3, 4])),
      })
      expect(content[5]).toEqual({
        type: 'file',
        mediaType: 'application/pdf',
        bytes: Buffer.byteLength(signedUrl.href, 'utf8'),
        sha256: sha256(signedUrl.href),
      })
      expect(content[6]).toEqual({
        type: 'file',
        mediaType: 'image/png',
        bytes: Buffer.byteLength(signedUrl.href, 'utf8'),
        sha256: sha256(signedUrl.href),
      })
      expect(content[7]).toEqual({
        type: 'file',
        mediaType: 'image/webp',
        bytes: Buffer.byteLength('webp-bytes', 'utf8'),
        sha256: sha256('webp-bytes'),
      })
      expect(content[8]).toEqual({
        type: 'file',
        mediaType: 'text/plain',
        bytes: Buffer.byteLength(textPayload, 'utf8'),
        sha256: sha256(textPayload),
      })
      const expectedRefHash = sha256(JSON.stringify({ fileId: 'file_abc', provider: 'openai' }))
      expect(content[9]).toEqual({
        type: 'file',
        mediaType: 'application/pdf',
        bytes: 0,
        sha256: expectedRefHash,
      })
      expect(content[10]).toEqual({
        type: 'file',
        mediaType: 'application/pdf',
        bytes: 0,
        sha256: expectedRefHash,
      })
      expect(content[11]).toEqual(existingSummary)
    } finally {
      cloneSpy.mockRestore()
    }
  })

  it('summarizes file parts before cloneForObserver in createSynthesizedModelCall().start() (toolless path)', async () => {
    const rawBytes = new Uint8Array(64).fill(0x42)
    const onModelCallStart = jest.fn()
    const cloneSpy = jest.spyOn(globalThis, 'structuredClone')

    try {
      const call = createSynthesizedModelCall(
        { onModelCallStart },
        {
          agentId: 'support.doc_reader',
          provider: 'anthropic',
          modelId: 'claude-sonnet-4-6',
          system: 'System prompt',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Check PDF' },
                { type: 'file', mediaType: 'application/pdf', filename: 'invoice.pdf', data: rawBytes },
              ],
            },
          ],
          responseFormat: { type: 'json' },
          callSettings: {},
        },
      )

      await call?.start()

      expect(onModelCallStart).toHaveBeenCalledTimes(1)
      const received = onModelCallStart.mock.calls[0][0]
      expect(received.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Check PDF' },
            {
              type: 'file',
              mediaType: 'application/pdf',
              bytes: 64,
              sha256: sha256(rawBytes),
            },
          ],
        },
      ])
      // Verify structuredClone never saw the Uint8Array
      const clonedMessagesCalls = cloneSpy.mock.calls.filter((args) => Array.isArray(args[0]))
      for (const [arg] of clonedMessagesCalls) {
        const parts = (arg as Array<{ content?: unknown[] }>)[0]?.content ?? []
        for (const part of parts) {
          expect((part as { data?: unknown }).data).toBeUndefined()
        }
      }
    } finally {
      cloneSpy.mockRestore()
    }
  })

  it('leaves non-file messages untouched', () => {
    const messages = [{ role: 'user', content: 'plain text' }]
    expect(summarizeObservedMessages(messages)).toEqual(messages)
  })
})
