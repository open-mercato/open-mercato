/** @jest-environment node */

import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/enterprise-ocr-provider-openrouter', () => {
  it('passes shared conformance with attribution headers and chat completions', async () => {
    const fetchImpl: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('Authorization')).toBe('Bearer or-test-key')
      expect(headers.get('X-Title')).toBe('Open Mercato')
      expect(headers.get('HTTP-Referer')).toBe('https://app.openmercato.com')
      if (String(url).endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'openai/gpt-4o-mini' }] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '  OpenRouter Extracted Text  ' } }] }),
        { status: 200 },
      )
    }

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        apiKey: 'or-test-key',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-4o-mini',
        httpReferer: 'https://app.openmercato.com',
        appTitle: 'Open Mercato',
        maxOutputTokens: 4096,
        allowPrivate: true,
        fetchImpl,
      }),
      invalidSettings: { apiKey: '' },
      expectedTextSubstring: 'OpenRouter Extracted Text',
    })
  })
})
