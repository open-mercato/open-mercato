/** @jest-environment node */

import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { CONFORMANCE_SAMPLE_PNG, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/enterprise-ocr-provider-google', () => {
  it('passes shared conformance in gemini-vision mode', async () => {
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('google-test-key')
      if (init?.method === 'GET') {
        expect(String(url)).toContain('/v1beta/models/gemini-2.5-flash')
        return new Response(JSON.stringify({ name: 'models/gemini-2.5-flash' }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '  Gemini Extracted Receipt  ' }] } }],
        }),
        { status: 200 },
      )
    }

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        mode: 'gemini-vision' as const,
        geminiApiKey: 'google-test-key',
        model: 'gemini-2.5-flash',
        allowPrivate: true,
        fetchImpl,
      }),
      invalidSettings: { mode: 'gemini-vision' },
      expectedTextSubstring: 'Gemini Extracted Receipt',
    })
  })

  it('supports cloud-vision DOCUMENT_TEXT_DETECTION mode', async () => {
    const parsed = ocrProvider.settingsSchema.safeParse({
      mode: 'cloud-vision',
      cloudVisionApiKey: 'cv-test-key',
      languageHints: ['en', 'pl'],
      allowPrivate: true,
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe('https://vision.googleapis.com/v1/images:annotate')
        expect(new Headers(init?.headers).get('X-Goog-Api-Key')).toBe('cv-test-key')
        return new Response(
          JSON.stringify({
            responses: [{ fullTextAnnotation: { text: 'Cloud Vision Document Text' } }],
          }),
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
    expect(result.text).toBe('Cloud Vision Document Text')
  })
})
