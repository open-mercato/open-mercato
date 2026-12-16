import { access, writeFile } from 'node:fs/promises'
import { verifyDeploymentHealth } from '../health'

const options = { url: new URL('https://store-123.vercel.app'), scope: 'store', cwd: '/linked' }
const protection = () => Response.redirect('https://vercel.com/sso-api?url=private', 302)

function setup() {
  const fetch = jest.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => Response.json({ status: 'ok' }))
  const run = jest.fn(async (_command: string, args: string[], _cwd: string, _input?: string, _signal?: AbortSignal) => {
    await writeFile(args[args.indexOf('--output') + 1], JSON.stringify({ status: 'ok' }))
    return '200'
  })
  const sleep = jest.fn(async (_milliseconds: number) => {})
  return { fetch, run, sleep }
}

it('retries transport, gateway and malformed health responses before accepting application health', async () => {
  const deps = setup()
  deps.fetch.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    .mockResolvedValueOnce(new Response('<html>loading</html>'))
  await verifyDeploymentHealth(options, deps)
  expect(deps.fetch).toHaveBeenCalledTimes(4)
  expect(deps.fetch).toHaveBeenCalledWith(new URL('/api/healthz', options.url), { redirect: 'manual', signal: expect.any(AbortSignal) })
  expect(deps.sleep.mock.calls).toEqual([[1000], [2000], [4000]])
  expect(deps.run).not.toHaveBeenCalled()
})

it('rejects explicit application failure on HTTP 200 without exposing the payload', async () => {
  const deps = setup()
  deps.fetch.mockResolvedValue(Response.json({ status: 'degraded', details: 'private' }))
  await expect(verifyDeploymentHealth(options, deps)).rejects.toThrow(/^Deployment .*app reported an unhealthy status \(HTTP 200\)\.$/)
  expect(deps.sleep).not.toHaveBeenCalled()
})

it('accepts a recovered application after a degraded 503', async () => {
  const deps = setup()
  deps.fetch.mockResolvedValueOnce(Response.json({ status: 'degraded' }, { status: 503 }))
  await verifyDeploymentHealth(options, deps)
  expect(deps.fetch).toHaveBeenCalledTimes(2)
  expect(deps.sleep).toHaveBeenCalledTimes(1)
})

it('reports the final degraded 503 when all attempts fail', async () => {
  const deps = setup()
  deps.fetch.mockRejectedValueOnce(new Error('initial network error'))
    .mockImplementation(async () => Response.json({ status: 'degraded' }, { status: 503 }))
  await expect(verifyDeploymentHealth(options, deps)).rejects.toThrow('The app reported an unhealthy status (HTTP 503). Verification stopped after 4 attempts.')
  expect(deps.fetch).toHaveBeenCalledTimes(4)
  expect(deps.sleep).toHaveBeenCalledTimes(3)
})

it.each([401, 403, 302])('requires explicit bypass permission for access protection (HTTP %s)', async status => {
  const deps = setup()
  deps.fetch.mockResolvedValue(status === 302 ? protection() : new Response(null, { status }))
  await expect(verifyDeploymentHealth(options, deps)).rejects.toThrow('--allow-protection-bypass')
  expect(deps.run).not.toHaveBeenCalled()
  expect(deps.sleep).not.toHaveBeenCalled()
})

it('asks once on a protected endpoint and uses a fresh timeout after approval', async () => {
  const deps = setup()
  deps.fetch.mockResolvedValue(protection())
  deps.run.mockRejectedValueOnce(new Error('temporary relay failure'))
  const approveProtectionBypass = jest.fn(async () => true)
  await verifyDeploymentHealth({ ...options, approveProtectionBypass }, deps)
  expect(approveProtectionBypass).toHaveBeenCalledTimes(1)
  expect(approveProtectionBypass).toHaveBeenCalledWith(options.url)
  expect(deps.fetch.mock.calls[0][1]?.signal).not.toBe(deps.run.mock.calls[0][4])
})

it('leaves the bypass disabled when the operator declines', async () => {
  const deps = setup()
  deps.fetch.mockResolvedValue(protection())
  await expect(verifyDeploymentHealth({ ...options, approveProtectionBypass: async () => false }, deps)).rejects.toThrow('protected')
  expect(deps.run).not.toHaveBeenCalled()
})

it.each([Response.redirect('https://store-123.vercel.app/login', 302), new Response(null, { status: 404 })])('rejects ordinary redirects and missing endpoints', async response => {
  const deps = setup()
  deps.fetch.mockResolvedValue(response)
  await expect(verifyDeploymentHealth({ ...options, allowProtectionBypass: true }, deps)).rejects.toThrow(`unexpected HTTP ${response.status}`)
  expect(deps.sleep).not.toHaveBeenCalled()
  expect(deps.run).not.toHaveBeenCalled()
})

it('retries a protected response with a malformed body, reads HTTP status separately, and removes probe files', async () => {
  const deps = setup()
  deps.fetch.mockResolvedValue(protection())
  deps.run.mockImplementationOnce(async (_command, args) => {
    await writeFile(args[args.indexOf('--output') + 1], '<html>starting</html>')
    return 'Vercel CLI notice\n200'
  })
  await verifyDeploymentHealth({ ...options, allowProtectionBypass: true }, deps)
  expect(deps.fetch).toHaveBeenCalledTimes(1)
  expect(deps.run).toHaveBeenCalledTimes(2)
  for (const [command, args, cwd, , signal] of deps.run.mock.calls) {
    expect([command, cwd]).toEqual(['vercel', options.cwd])
    expect(args).toEqual(expect.arrayContaining(['curl', '/api/healthz', '--deployment', options.url.origin, '--write-out', '%{http_code}\t%{redirect_url}']))
    expect(signal).toBeInstanceOf(AbortSignal)
    await expect(access(args[args.indexOf('--output') + 1])).rejects.toMatchObject({ code: 'ENOENT' })
  }
})

it('stops transient failures after four probes and keeps the URL in the error', async () => {
  const deps = setup()
  deps.fetch.mockResolvedValue(new Response(null, { status: 429 }))
  await expect(verifyDeploymentHealth(options, deps)).rejects.toThrow('https://store-123.vercel.app/api/healthz returned HTTP 429. Verification stopped after 4 attempts.')
  expect(deps.sleep).toHaveBeenCalledTimes(3)
})

it('distinguishes a protected relay challenge from an app redirect after bypass', async () => {
  const deps = setup()
  deps.fetch.mockResolvedValue(protection())
  deps.run.mockResolvedValueOnce('307\thttps://vercel.com/sso-api?private=test')
    .mockResolvedValueOnce('302\thttps://store-123.vercel.app/login')
  await expect(verifyDeploymentHealth({ ...options, allowProtectionBypass: true }, deps)).rejects.toThrow('unexpected HTTP 302')
  expect(deps.run).toHaveBeenCalledTimes(2)
  expect(deps.sleep).toHaveBeenCalledTimes(1)
})
