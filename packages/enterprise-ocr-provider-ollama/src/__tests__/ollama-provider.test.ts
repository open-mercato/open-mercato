/** @jest-environment node */

import packageMetadata from '../../package.json'
import { ocrProvider } from '../index'
import { CONFORMANCE_SAMPLE_PNG, verifyOcrProviderConformance } from '@open-mercato/shared/lib/ocr/conformance'

describe('@open-mercato/enterprise-ocr-provider-ollama', () => {
  it('passes shared conformance with default ollama-chat driver and qwen4:latest', async () => {
    const fetchImpl: typeof fetch = async (url, init) => {
      const target = String(url)
      if (target.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen4:latest' }] }), { status: 200 })
      }
      expect(target).toBe('http://127.0.0.1:11434/api/chat')
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; think?: boolean; stream?: boolean }
      expect(body.model).toBe('qwen4:latest')
      expect(body.think).toBe(false)
      expect(body.stream).toBe(false)
      return new Response(
        JSON.stringify({ message: { role: 'assistant', content: '  Qwen OCR Result  ' } }),
        { status: 200 },
      )
    }

    await verifyOcrProviderConformance({
      packageMetadata,
      provider: ocrProvider,
      validSettings: () => ({
        baseUrl: 'http://127.0.0.1:11434',
        driver: 'ollama-chat' as const,
        model: 'qwen4:latest',
        think: false,
        allowPrivateHosts: false,
        fetchImpl,
      }),
      invalidSettings: { baseUrl: 'not-a-url', driver: 'unknown' },
      expectedTextSubstring: 'Qwen OCR Result',
    })
  })

  it('supports ollama-generate and openai-compatible drivers and dynamic on-host/external location', async () => {
    const genCalls: string[] = []
    const genParsed = ocrProvider.settingsSchema.safeParse({
      baseUrl: 'http://127.0.0.1:11434/v1',
      driver: 'ollama-generate',
      model: 'qwen3.8:27b-mlx',
      think: true,
      fetchImpl: async (url, init) => {
        genCalls.push(String(url))
        const body = JSON.parse(String(init?.body ?? '{}')) as { think?: boolean }
        expect(body.think).toBe(true)
        return new Response(JSON.stringify({ response: 'Generated OCR' }), { status: 200 })
      },
    })
    expect(genParsed.success).toBe(true)
    if (!genParsed.success) return
    const genInstance = await ocrProvider.create(genParsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      enterpriseEnabled: true,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    expect(genInstance.processingLocation).toBe('on-host')
    const genResult = await genInstance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 1000,
    })
    expect(genCalls).toEqual(['http://127.0.0.1:11434/api/generate'])
    expect(genResult.text).toBe('Generated OCR')

    const remoteParsed = ocrProvider.settingsSchema.safeParse({
      baseUrl: 'https://ollama.example.com',
      driver: 'openai-compatible',
      model: 'qwen4:latest',
      allowPrivateHosts: true,
      fetchImpl: async (url) => {
        expect(String(url)).toBe('https://ollama.example.com/v1/chat/completions')
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Remote OpenAI-compat OCR' } }] }),
          { status: 200 },
        )
      },
    })
    expect(remoteParsed.success).toBe(true)
    if (!remoteParsed.success) return
    const remoteInstance = await ocrProvider.create(remoteParsed.data, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      enterpriseEnabled: true,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    expect(remoteInstance.processingLocation).toBe('external')
    const remoteResult = await remoteInstance.recognizePage({
      image: CONFORMANCE_SAMPLE_PNG,
      mediaType: 'image/png',
      signal: new AbortController().signal,
      maxOutputChars: 1000,
    })
    expect(remoteResult.text).toBe('Remote OpenAI-compat OCR')
  })
})
