import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { startDocumentsCollaboration } from '../documents-collaboration'

const childScript = `
const fs = require('node:fs')
const { createServer } = require('node:net')
const env = process.env
if (env.DOCUMENTS_COLLAB_APP_ROOT !== process.cwd() || env.OM_MANAGED_DOCUMENTS_COLLAB !== '1') process.exit(1)
if (env.NODE_ENV === 'development' && env.DOCUMENTS_COLLAB_ALLOWED_ORIGINS !== 'http://localhost:7123,http://127.0.0.1:7123') process.exit(1)
if (env.DATABASE_URL !== 'app-fixture' || env.DOCUMENTS_COLLAB_JWT_SECRET_V2?.length < 32) process.exit(1)
if (process.argv.length !== 2) process.exit(1)
const server = createServer()
process.on('disconnect', () => process.exit(1))
process.on('SIGTERM', () => {
  fs.appendFileSync('drains', 'drained')
  server.close(() => process.exit(0))
})
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') process.send('documents-collab:port-in-use', () => process.exit(1))
  else process.exit(1)
})
server.listen(Number(env.DOCUMENTS_COLLAB_PORT), '127.0.0.1', () => {
  process.send({ service: 'documents-collab', port: server.address().port })
  if (env.CRASH === '1') process.exit(1)
})
`

describe('managed Documents collaboration', () => {
  let appDir: string
  let packageDir: string
  let ids: string
  let marker: string
  let env: NodeJS.ProcessEnv
  let supervisor: ReturnType<typeof startDocumentsCollaboration>
  let warnings: jest.SpyInstance
  let logs: jest.SpyInstance

  beforeEach(() => {
    appDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mercato-collab-')))
    ids = path.join(appDir, '.mercato/generated/enabled-module-ids.generated.ts')
    marker = path.join(appDir, '.mercato/documents-collab.json')
    packageDir = path.join(appDir, 'node_modules/@open-mercato/documents')
    fs.mkdirSync(path.dirname(ids), { recursive: true })
    fs.mkdirSync(packageDir, { recursive: true })
    fs.writeFileSync(ids, 'export const enabledModuleIds = ["documents"] as const')
    fs.writeFileSync(path.join(packageDir, 'collab-runtime.js'), `
      exports.resolveDocumentsCollaborationRuntime = (env, production) => ({
        mode: env.DOCUMENTS_COLLAB_MODE || (production ? 'off' : 'managed'),
        port: Number(env.DOCUMENTS_COLLAB_PORT || env.DEFAULT_PORT || 7123),
        error: production && !env.DOCUMENTS_COLLAB_JWT_SECRET_V2 ? 'secret' : null,
        needsDevSecret: !env.DOCUMENTS_COLLAB_JWT_SECRET_V2,
      })
    `)
    fs.writeFileSync(path.join(packageDir, 'collab-server.js'), childScript)
    env = { NODE_ENV: 'development', PORT: '7123', DOCUMENTS_COLLAB_DEV_AUTO: 'true', DATABASE_URL: 'app-fixture' }
    warnings = jest.spyOn(console, 'warn').mockImplementation()
    logs = jest.spyOn(console, 'log').mockImplementation()
  })

  afterEach(async () => {
    await supervisor?.close()
    supervisor = null
    jest.restoreAllMocks()
    jest.useRealTimers()
    fs.rmSync(appDir, { recursive: true, force: true })
  })

  it('does not load Documents when disabled or without the new settings', () => {
    fs.rmSync(packageDir, { recursive: true })
    expect(startDocumentsCollaboration(appDir, {})).toBeNull()
    fs.writeFileSync(ids, 'export const enabledModuleIds = ["auth"] as const')
    expect(startDocumentsCollaboration(appDir, env)).toBeNull()
    expect(warnings).not.toHaveBeenCalled()
  })

  it.each(['external', 'off'])('does not resolve the server in %s mode', (mode) => {
    env.DOCUMENTS_COLLAB_MODE = mode
    fs.unlinkSync(path.join(packageDir, 'collab-server.js'))
    expect(startDocumentsCollaboration(appDir, env)).toBeNull()
    expect(warnings).not.toHaveBeenCalled()
  })

  it('preserves production configuration errors without generating secrets', () => {
    env.NODE_ENV = 'production'
    env.DOCUMENTS_COLLAB_MODE = 'managed'
    expect(startDocumentsCollaboration(appDir, env)).toBeNull()
    expect(env.DOCUMENTS_COLLAB_JWT_SECRET_V2).toBeUndefined()
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('secret'))
  })

  it('fails closed without disclosing configuration when the compiled entry cannot be resolved', () => {
    fs.unlinkSync(path.join(packageDir, 'collab-server.js'))
    expect(startDocumentsCollaboration(appDir, env)).toBeNull()
    expect(env.DOCUMENTS_COLLAB_MODE).toBe('invalid')
    expect(JSON.stringify(warnings.mock.calls)).not.toContain(env.DATABASE_URL)
  })

  it('publishes the owned port and pid, drains once and releases the socket before returning', async () => {
    supervisor = startDocumentsCollaboration(appDir, env)
    await supervisor?.ready
    expect(env.DOCUMENTS_COLLAB_JWT_SECRET_V2).toHaveLength(43)
    const port = Number(env.DOCUMENTS_COLLAB_PORT)
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ port, pid: expect.any(Number) })
    expect(JSON.stringify(logs.mock.calls)).not.toContain(env.DOCUMENTS_COLLAB_JWT_SECRET_V2)
    const draining = supervisor?.close()
    expect(fs.existsSync(marker)).toBe(false)
    await Promise.all([draining, supervisor?.close()])
    expect(fs.existsSync(marker)).toBe(false)
    if (process.platform !== 'win32') expect(fs.readFileSync(path.join(appDir, 'drains'), 'utf8')).toBe('drained')
    const replacement = createServer().listen(port, '127.0.0.1')
    try {
      await once(replacement, 'listening')
    } finally {
      replacement.close()
    }
  })

  it.each([true, false])('never adopts another listener with explicit port = %s', async (explicit) => {
    const other = createServer().listen(0, '127.0.0.1')
    try {
      await once(other, 'listening')
      const address = other.address()
      if (!address || typeof address === 'string') throw new Error('[internal] Missing test listener address')
      env.DEFAULT_PORT = String(address.port)
      if (explicit) env.DOCUMENTS_COLLAB_PORT = env.DEFAULT_PORT
      supervisor = startDocumentsCollaboration(appDir, env)
      await supervisor?.ready
      if (explicit) {
        expect(env.DOCUMENTS_COLLAB_MODE).toBe('invalid')
        expect(env.DOCUMENTS_COLLAB_JWT_SECRET_V2).toBeUndefined()
      } else {
        expect(env.DOCUMENTS_COLLAB_JWT_SECRET_V2).toBeDefined()
        expect(env.DOCUMENTS_COLLAB_PORT).not.toBe(env.DEFAULT_PORT)
      }
      await supervisor?.close()
      expect(other.listening).toBe(true)
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining('occupied'))
    } finally {
      other.close()
    }
  })

  it('stops a stalled child after the readiness deadline', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    fs.writeFileSync(path.join(packageDir, 'collab-server.js'), 'process.on("message", () => {})')
    supervisor = startDocumentsCollaboration(appDir, env)
    await jest.advanceTimersByTimeAsync(30_000)
    await supervisor?.ready
    expect(env.DOCUMENTS_COLLAB_MODE).toBe('invalid')
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('timed out'))
  })

  it('bounds crash recovery and reuses the same port', async () => {
    const stopped = Promise.withResolvers<void>()
    warnings.mockImplementation((message: string) => {
      if (message.includes('Restart limit')) stopped.resolve()
    })
    env.CRASH = '1'
    supervisor = startDocumentsCollaboration(appDir, env)
    await stopped.promise
    expect(logs).toHaveBeenCalledTimes(4)
    expect(new Set(logs.mock.calls.flat()).size).toBe(1)
    expect(fs.existsSync(marker)).toBe(false)
  }, 10_000)
})
