import { reportAiAssistantError } from '../report-ai-assistant-error'
import {
  AiOutboundRedirectError,
  createHardenedAiFetch,
  UnsafeOutboundUrlError,
} from '../llm-fetch'

jest.mock('../report-ai-assistant-error', () => ({ reportAiAssistantError: jest.fn() }))

describe('createHardenedAiFetch (AI-12)', () => {
  it('blocks 307/308 redirects with redirect: manual so API keys are never forwarded', async () => {
    const cancel = jest.fn(async () => {})
    const fetchImpl = jest.fn(async () => ({
      status: 307,
      ok: false,
      body: { cancel },
    }) as unknown as Response)

    const hardened = createHardenedAiFetch({
      lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    await expect(
      hardened('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': 'sk-ant-secret' },
      }),
    ).rejects.toBeInstanceOf(AiOutboundRedirectError)

    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/messages',
      expect.objectContaining({ redirect: 'manual' }),
    )
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('reports a body cancellation failure without masking the original redirect', async () => {
    const error = new Error('Body cancellation failed')
    const hardened = createHardenedAiFetch({
      lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => ({
        status: 308,
        body: { cancel: jest.fn().mockRejectedValue(error) },
      }) as unknown as Response,
    })

    await expect(hardened('https://api.example.com/messages')).rejects.toMatchObject({
      name: 'AiOutboundRedirectError', status: 308,
    })
    expect(reportAiAssistantError).toHaveBeenCalledWith(
      error, 'ai_assistant.provider_redirect_body_cancel_failed', { status: 308 },
    )
  })

  it.each([
    ['169.254.169.254', 4],
    ['10.0.0.5', 4],
    ['127.0.0.1', 4],
    ['::1', 6],
    ['fc00::1', 6],
    ['::ffff:169.254.169.254', 6],
  ])('blocks DNS resolution to private/metadata IP %s', async (address, family) => {
    const fetchImpl = jest.fn()
    const hardened = createHardenedAiFetch({
      lookupHost: async () => [{ address, family }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    await expect(
      hardened('https://proxy.example.com/v1/chat/completions', { method: 'POST' }),
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects loopback URLs by default but allows explicit loopback allowlist rules', async () => {
    const fetchImpl = jest.fn(async () => new Response('{}', { status: 200 }))

    const defaultFetch = createHardenedAiFetch({
      allowlist: [],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    await expect(
      defaultFetch('http://127.0.0.1:11434/v1/chat/completions', { method: 'POST' }),
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError)

    const loopbackAllowed = createHardenedAiFetch({
      allowlist: ['http://127.0.0.1:11434'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const ok = await loopbackAllowed('http://127.0.0.1:11434/v1/chat/completions', { method: 'POST' })
    expect(ok.status).toBe(200)

    // Metadata IP remains blocked even when loopback is allowlisted
    await expect(
      loopbackAllowed('http://169.254.169.254/latest/meta-data', { method: 'GET' }),
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError)
  })
})
