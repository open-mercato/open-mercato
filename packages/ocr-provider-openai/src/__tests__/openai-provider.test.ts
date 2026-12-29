/** @jest-environment node */

import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { CONFORMANCE_SAMPLE_PNG, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/ocr-provider-openai', () => {
  it('passes the shared OCR provider conformance suite', async () => {
    const fetchImpl: typeof fetch = async (url) => {
      if (String(url).endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '  Invoice #2026-001 Total $99.00  ' } }],
        }),
        { status: 200 },
      )
    }

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        apiKey: 'sk-test-key',
        baseUrl: 'https://api.openai.com/v1',
        allowPrivate: true,
        fetchImpl,
      }),
      invalidSettings: { apiKey: '' },
      expectedTextSubstring: 'Invoice #2026-001',
    })
  })

  it('honors partition modelOverride and maps HTTP 401 without echoing secrets', async () => {
    const seenModels: string[] = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
      seenModels.push(String(body.model))
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    }

    const parsed = ocrProvider.settingsSchema.safeParse({
      apiKey: 'sk-super-secret-value',
      model: 'gpt-4o',
      allowPrivate: true,
      fetchImpl,
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const instance = await ocrProvider.create(parsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })

    await instance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 1000,
    })
    await instance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 1000,
      modelOverride: 'gpt-4o-mini',
    })
    expect(seenModels).toEqual(['gpt-4o', 'gpt-4o-mini'])

    const authFailParsed = ocrProvider.settingsSchema.safeParse({
      apiKey: 'sk-secret-do-not-leak',
      allowPrivate: true,
      fetchImpl: async () => new Response('{"error":"sk-secret-do-not-leak"}', { status: 401 }),
    })
    expect(authFailParsed.success).toBe(true)
    if (!authFailParsed.success) return
    const authFailInstance = await ocrProvider.create(authFailParsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const err = await authFailInstance
      .recognizePage({
        image: CONFORMANCE_SAMPLE_PNG,
        mediaType: 'image/png',
        signal: new AbortController().signal,
        maxOutputChars: 1000,
      })
      .catch((e) => e)
    expect(err).toMatchObject({ code: 'invalid_settings', status: 401 })
    expect(String(err.message)).not.toContain('sk-secret-do-not-leak')
  })
})
