import { fetchWithTimeout } from '@open-mercato/shared/lib/http/fetchWithTimeout'
import { checkMcpHealth } from '../mcp-health'

jest.mock('@open-mercato/shared/lib/http/fetchWithTimeout', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/http/fetchWithTimeout'),
  fetchWithTimeout: jest.fn(),
}))

describe('checkMcpHealth', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('strips trailing slashes and returns healthy when status is ok', async () => {
    jest.mocked(fetchWithTimeout).mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'ok', tools: 18 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const result = await checkMcpHealth('http://localhost:3001///')

    expect(fetchWithTimeout).toHaveBeenCalledWith(
      'http://localhost:3001/health',
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    )
    expect(result).toEqual({ healthy: true, status: 'ok', tools: 18 })
  })

  it('returns healthy: false on non-2xx responses', async () => {
    jest.mocked(fetchWithTimeout).mockResolvedValueOnce(new Response('error', { status: 503 }))
    expect(await checkMcpHealth('http://localhost:3001')).toEqual({ healthy: false })
  })

  it('returns healthy: false on invalid JSON', async () => {
    jest.mocked(fetchWithTimeout).mockResolvedValueOnce(
      new Response('not-json', { status: 200, headers: { 'content-type': 'text/plain' } }),
    )
    expect(await checkMcpHealth('http://localhost:3001')).toEqual({ healthy: false })
  })

  it('returns healthy: false when status is not ok', async () => {
    jest.mocked(fetchWithTimeout).mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'degraded', tools: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    expect(await checkMcpHealth('http://localhost:3001')).toEqual({
      healthy: false,
      status: 'degraded',
      tools: 0,
    })
  })

  it('returns healthy: false on network or timeout errors', async () => {
    jest.mocked(fetchWithTimeout).mockRejectedValueOnce(new Error('ECONNREFUSED'))
    expect(await checkMcpHealth('http://localhost:3001')).toEqual({ healthy: false })
  })
})
