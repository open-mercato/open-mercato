/** @jest-environment node */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isolatedAppInstanceUnavailableReason, startIsolatedAppInstance } from '../appInstance'

const FAKE_NEXT_SERVER = `
const http = require('node:http')
const portIndex = process.argv.indexOf('--port')
const port = Number(process.argv[portIndex + 1])
if (process.env.FAKE_NEXT_CRASH === '1') {
  console.error('fake next refused to start')
  process.exit(3)
}
http.createServer((request, response) => {
  if (request.url === '/ready') {
    response.writeHead(200)
    response.end('ok')
    return
  }
  if (request.url === '/env') {
    console.log('fake next environment request')
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      allowList: process.env.OM_INTEGRATION_RESTRICT_LOCALES ?? null,
      autoSpawnWorkers: process.env.AUTO_SPAWN_WORKERS ?? null,
      appUrl: process.env.APP_URL ?? null,
      nodeEnv: process.env.NODE_ENV ?? null,
    }))
    return
  }
  response.writeHead(404)
  response.end()
}).listen(port, '127.0.0.1')
`

describe('isolated app instance', () => {
  const originalIntegrationFlag = process.env.OM_INTEGRATION_TEST
  let appRoot: string

  beforeEach(() => {
    appRoot = mkdtempSync(path.join(tmpdir(), 'om-isolated-app-'))
    writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'fake-app', private: true }))
    const nextBinDirectory = path.join(appRoot, 'node_modules', 'next', 'dist', 'bin')
    mkdirSync(nextBinDirectory, { recursive: true })
    writeFileSync(path.join(appRoot, 'node_modules', 'next', 'package.json'), JSON.stringify({ name: 'next' }))
    writeFileSync(path.join(nextBinDirectory, 'next'), FAKE_NEXT_SERVER)
    process.env.OM_INTEGRATION_TEST = 'true'
  })

  afterEach(() => {
    if (originalIntegrationFlag === undefined) delete process.env.OM_INTEGRATION_TEST
    else process.env.OM_INTEGRATION_TEST = originalIntegrationFlag
    rmSync(appRoot, { recursive: true, force: true })
  })

  it('is unavailable outside the ephemeral integration runtime', () => {
    expect(isolatedAppInstanceUnavailableReason({})).toMatch(/OM_INTEGRATION_TEST=true/)
    expect(isolatedAppInstanceUnavailableReason({ OM_INTEGRATION_TEST: 'true' })).toBeNull()
  })

  it('refuses to start outside the integration runtime', async () => {
    delete process.env.OM_INTEGRATION_TEST

    await expect(startIsolatedAppInstance({ env: {}, appRoot })).rejects.toThrow(/unavailable/)
  })

  it('serves its own environment on its own port until stopped', async () => {
    const output: string[] = []
    const instance = await startIsolatedAppInstance({
      onOutput: (chunk) => output.push(chunk),
      env: { OM_INTEGRATION_RESTRICT_LOCALES: 'en,pl' },
      appRoot,
      readyPath: '/ready',
      readyTimeoutMs: 20_000,
    })

    try {
      const response = await fetch(`${instance.baseUrl}/env`)
      expect(await response.json()).toEqual({
        allowList: 'en,pl',
        autoSpawnWorkers: 'false',
        appUrl: instance.baseUrl,
        nodeEnv: 'production',
      })
    } finally {
      await instance.stop()
    }

    expect(output.join('')).toContain('fake next environment request')
    await expect(fetch(`${instance.baseUrl}/ready`)).rejects.toThrow()
  })

  it('reports the server output when the instance dies before it is ready', async () => {
    await expect(
      startIsolatedAppInstance({ env: { FAKE_NEXT_CRASH: '1' }, appRoot, readyPath: '/ready', readyTimeoutMs: 20_000 }),
    ).rejects.toThrow(/exited before it was ready[\s\S]*fake next refused to start/)
  })
})
