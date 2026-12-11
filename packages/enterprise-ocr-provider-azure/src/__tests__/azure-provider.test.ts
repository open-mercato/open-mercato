/** @jest-environment node */

import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { CONFORMANCE_SAMPLE_PNG, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/enterprise-ocr-provider-azure', () => {
  it('passes shared conformance in vision-read mode', async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 405 })
      return new Response(
        JSON.stringify({
          readResult: {
            blocks: [{ lines: [{ text: 'Azure Vision Line 1' }, { text: 'Line 2' }] }],
          },
        }),
        { status: 200 },
      )
    }

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        mode: 'vision-read' as const,
        endpoint: 'https://contoso.cognitiveservices.azure.com',
        apiKey: 'az-key',
        pollIntervalMs: 50,
        maxPollAttempts: 5,
        maxOutputTokens: 4096,
        allowPrivate: true,
        fetchImpl,
      }),
      invalidSettings: { mode: 'vision-read' },
      expectedTextSubstring: 'Azure Vision Line 1',
    })
  })

  it('supports document-intelligence async polling and rejects cross-origin Operation-Location', async () => {
    let pollCalls = 0
    const parsed = ocrProvider.settingsSchema.safeParse({
      mode: 'document-intelligence',
      endpoint: 'https://contoso.cognitiveservices.azure.com',
      apiKey: 'di-key',
      pollIntervalMs: 50,
      maxPollAttempts: 5,
      allowPrivate: true,
      fetchImpl: async (url, init) => {
        if (init?.method === 'POST') {
          return new Response(null, {
            status: 202,
            headers: {
              'operation-location':
                'https://contoso.cognitiveservices.azure.com/documentintelligence/documentModels/prebuilt-read/analyzeResults/op-1',
            },
          })
        }
        pollCalls += 1
        expect(String(url)).toContain('/analyzeResults/op-1')
        return new Response(
          JSON.stringify(
            pollCalls === 1
              ? { status: 'running' }
              : { status: 'succeeded', analyzeResult: { content: '  Azure DI Content  ' } },
          ),
          { status: 200 },
        )
      },
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    const instance = await ocrProvider.create(parsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      enterpriseEnabled: true,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const result = await instance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 1000,
    })
    expect(result.text).toBe('Azure DI Content')
    expect(pollCalls).toBe(2)

    // Cross-origin SSRF check
    const evilParsed = ocrProvider.settingsSchema.safeParse({
      mode: 'document-intelligence',
      endpoint: 'https://contoso.cognitiveservices.azure.com',
      apiKey: 'di-key',
      allowPrivate: true,
      fetchImpl: async () =>
        new Response(null, {
          status: 202,
          headers: { 'operation-location': 'https://evil.attacker.test/steal-key' },
        }),
    })
    expect(evilParsed.success).toBe(true)
    if (!evilParsed.success) return
    const evilInstance = await ocrProvider.create(evilParsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      enterpriseEnabled: true,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    await expect(
      evilInstance.recognizePage({
        image: CONFORMANCE_SAMPLE_PNG,
        mediaType: 'image/png',
        signal: new AbortController().signal,
        maxOutputChars: 1000,
      }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })
  })

  it('supports openai-vision mode with Azure OpenAI v1 base URL', async () => {
    const parsed = ocrProvider.settingsSchema.safeParse({
      openaiBaseUrl: 'https://contoso.openai.azure.com/openai/v1',
      openaiApiKey: 'aoai-key',
      model: 'gpt-4o',
      allowPrivate: true,
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe('https://contoso.openai.azure.com/openai/v1/chat/completions')
        expect(new Headers(init?.headers).get('api-key')).toBe('aoai-key')
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Azure OpenAI OCR' } }] }),
          { status: 200 },
        )
      },
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    const instance = await ocrProvider.create(parsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      enterpriseEnabled: true,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const result = await instance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 1000,
    })
    expect(result.text).toBe('Azure OpenAI OCR')
  })
})
