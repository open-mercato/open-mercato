import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import commands from '../cli'
import { diagnoseCollaboration } from '../lib/collabDoctor'

const ready = { service: 'documents-collab', status: 'ok', capabilityTokenVersion: 2 }
const persistentKey = 'doctor-test'.repeat(4)

async function withServer(handler: RequestListener, test: (port: number) => Promise<void>) {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('[internal] Missing test port')
    await test(address.port)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function external(port: number) {
  return {
    DOCUMENTS_COLLAB_URL: `ws://127.0.0.1:${port}/tenant/private?token=redact-me`,
    DOCUMENTS_COLLAB_JWT_SECRET_V2: persistentKey,
  }
}

async function invokeDoctor(env: Record<string, string>) {
  const previousExit = process.exitCode
  const stdout = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  const stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', ...env })
  try {
    process.exitCode = 0
    const doctor = commands.find(({ command }) => command === 'doctor')
    if (!doctor) throw new Error('[internal] Missing doctor command')
    await doctor.run([])
    return { exit: process.exitCode, output: [...stdout.mock.calls, ...stderr.mock.calls].flat().join(' ') }
  } finally {
    process.exitCode = previousExit
    jest.restoreAllMocks()
  }
}

it('reports intentional off and rejects invalid settings without echoing inputs', async () => {
  const disabled = await invokeDoctor({ ...external(4101), DOCUMENTS_COLLAB_MODE: 'off' })
  expect(disabled).toMatchObject({ exit: 0, output: expect.stringContaining('mode=off status=disabled') })
  const invalid = await invokeDoctor({ ...external(4101), DOCUMENTS_COLLAB_MODE: 'redact-me' })
  expect(invalid).toMatchObject({ exit: 1, output: expect.stringContaining('DOCUMENTS_COLLAB_MODE') })
  const missingSecret = await invokeDoctor({ ...external(4101), DOCUMENTS_COLLAB_JWT_SECRET_V2: '' })
  expect(missingSecret).toMatchObject({ exit: 1, output: expect.stringContaining('DOCUMENTS_COLLAB_JWT_SECRET_V2') })
  expect(JSON.stringify({ disabled, invalid, missingSecret })).not.toMatch(/redact-me|doctor-test/)
})

it('probes the external health contract with a clean GET and leaves socket routing and sync unverified', async () => {
  const requests: string[] = []
  await withServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    response.end(JSON.stringify(ready))
  }, async (port) => {
    const { exit, output } = await invokeDoctor(external(port))
    expect(exit).toBe(0)
    expect(output).toContain('mode=external status=ready')
    expect(output).toContain('Verify public WebSocket routing and document sync')
    expect(output).not.toMatch(/doctor-test|redact-me|tenant|127\.0\.0\.1/)
    expect(requests).toEqual(['GET /healthz'])
  })
})

it('detects an active supervisor-selected port without reading the ephemeral signing key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'documents-collab-doctor-'))
  try {
    await mkdir(join(root, '.mercato'))
    await withServer((_request, response) => response.end(JSON.stringify(ready)), async (port) => {
      await writeFile(join(root, '.mercato', 'documents-collab.json'), JSON.stringify({ pid: process.pid, port }))
      const { exit, output } = await invokeDoctor({
        DOCUMENTS_COLLAB_DEV_AUTO: 'true',
        DOCUMENTS_COLLAB_APP_ROOT: root,
      })
      expect(exit).toBe(0)
      expect(output).toContain(`mode=managed status=ready port=${port}`)
      expect(output).toContain('temporary signing key')
    })
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

it('checks the private service for managed production without requiring a public health route', async () => {
  await withServer((_request, response) => response.end(JSON.stringify(ready)), async (port) => {
    const result = await diagnoseCollaboration({
      NODE_ENV: 'production',
      APP_URL: 'https://app.example.test',
      DOCUMENTS_COLLAB_MODE: 'managed',
      DOCUMENTS_COLLAB_PORT: String(port),
      DOCUMENTS_COLLAB_JWT_SECRET_V2: persistentKey,
    })
    expect(result).toMatchObject({ mode: 'managed', status: 'ready', needsDevSecret: false })
  })
})

it.each([
  [503, JSON.stringify(ready)],
  [302, JSON.stringify(ready)],
  [200, JSON.stringify({ ...ready, service: 'different' })],
  [200, JSON.stringify({ ...ready, status: 'unavailable' })],
  [200, JSON.stringify({ ...ready, capabilityTokenVersion: '2' })],
  [200, 'redact-me'],
  [200, ' '.repeat(4096) + JSON.stringify(ready)],
] as const)('rejects invalid health response %#', async (status, body) => {
  let requests = 0
  await withServer((_request, response) => {
    requests += 1
    response.writeHead(status, { Location: '/private' })
    response.end(body)
  }, async (port) => {
    const { exit, output } = await invokeDoctor(external(port))
    expect(exit).toBe(1)
    expect(output).toContain('status=unavailable')
    expect(output).not.toMatch(/doctor-test|redact-me|private/)
    expect(requests).toBe(1)
  })
})

it('bounds a stalled response body and classifies a closed endpoint without logging the cause', async () => {
  let closedPort = 0
  await withServer((_request, response) => response.write('{'), async (port) => {
    closedPort = port
    expect(await diagnoseCollaboration(external(port), 80)).toMatchObject({ status: 'unreachable' })
  })
  const { exit, output } = await invokeDoctor(external(closedPort))
  expect(exit).toBe(1)
  expect(output).toContain('status=unreachable')
  expect(output).not.toMatch(/ECONNREFUSED|doctor-test|redact-me|127\.0\.0\.1/)
})
