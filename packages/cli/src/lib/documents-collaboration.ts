import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

const startupTimeoutMs = 30_000
const shutdownTimeoutMs = 10_000
const maxRestarts = 3
const readyMessage = z.object({
  service: z.literal('documents-collab'),
  port: z.number().int().min(1).max(65535),
})

type CollaborationRuntime = {
  mode: 'off' | 'external' | 'managed' | 'invalid'
  port: number
  error: string | null
  needsDevSecret: boolean
}

type DocumentsPackage = {
  resolveDocumentsCollaborationRuntime: (env: NodeJS.ProcessEnv, production: boolean) => CollaborationRuntime
}

function documentsEnabled(appDir: string): boolean {
  try {
    const source = fs.readFileSync(path.join(appDir, '.mercato/generated/enabled-module-ids.generated.ts'), 'utf8')
    return /["']documents["']/.test(source)
  } catch {
    return false
  }
}

function publishDevelopmentPort(appDir: string, port: number, pid: number, signal: AbortSignal): () => void {
  const marker = path.join(appDir, '.mercato/documents-collab.json')
  const contents = JSON.stringify({ port, pid })
  const temporary = `${marker}.${pid}`
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, marker)
  } catch {
    console.warn('[documents-collab] Could not publish the development port for documents doctor.')
  }
  function unpublish() {
    signal.removeEventListener('abort', unpublish)
    process.off('exit', unpublish)
    try {
      if (fs.readFileSync(marker, 'utf8') === contents) fs.unlinkSync(marker)
    } catch {
      // The app directory or the port marker may already be gone.
    }
  }
  signal.addEventListener('abort', unpublish, { once: true })
  process.once('exit', unpublish)
  return unpublish
}

function launchChild(entry: string, appDir: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const child = spawn(process.execPath, [entry], {
    cwd: appDir,
    env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const startup = Promise.withResolvers<number | 'occupied' | 'timeout' | 'failed'>()
  const deadline = setTimeout(() => startup.resolve('timeout'), startupTimeoutMs)
  let forceStop: NodeJS.Timeout | undefined
  function stop() {
    if (forceStop || child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    forceStop = setTimeout(() => {
      console.warn('[documents-collab] Timed out draining document stores. Forcing shutdown.')
      child.kill('SIGKILL')
    }, shutdownTimeoutMs)
  }
  signal.addEventListener('abort', stop, { once: true })
  child.on('error', () => startup.resolve('failed'))
  child.on('message', (message) => {
    if (message === 'documents-collab:port-in-use') return startup.resolve('occupied')
    const result = readyMessage.safeParse(message)
    if (result.success) startup.resolve(result.data.port)
  })
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      signal.removeEventListener('abort', stop)
      clearTimeout(forceStop)
      startup.resolve('failed')
      resolve()
    })
  })
  return { pid: child.pid, startup: startup.promise.finally(() => clearTimeout(deadline)), stop, closed }
}

export function startDocumentsCollaboration(appDir: string, webEnv: NodeJS.ProcessEnv) {
  if (!webEnv.DOCUMENTS_COLLAB_MODE && !webEnv.DOCUMENTS_COLLAB_DEV_AUTO) return null
  if (!documentsEnabled(appDir)) return null

  const production = webEnv.NODE_ENV === 'production'
  const requireFromApp = createRequire(path.join(appDir, 'package.json'))
  let runtime: CollaborationRuntime
  let entry: string
  try {
    const documents: DocumentsPackage = requireFromApp('@open-mercato/documents/collab-runtime')
    runtime = documents.resolveDocumentsCollaborationRuntime(webEnv, production)
    if (runtime.error) {
      console.warn(`[documents-collab] Invalid collaboration ${runtime.error}. Run yarn mercato documents doctor.`)
      return null
    }
    if (runtime.mode !== 'managed') return null
    entry = requireFromApp.resolve('@open-mercato/documents/collab-server')
  } catch {
    console.warn('[documents-collab] Unable to load the app’s compiled Documents package. Check installed versions.')
    webEnv.DOCUMENTS_COLLAB_MODE = 'invalid'
    return null
  }

  const autoPort = !production && !webEnv.DOCUMENTS_COLLAB_PORT?.trim()
    && !webEnv.DOCUMENTS_COLLAB_URL && !webEnv.NEXT_PUBLIC_DOCUMENTS_COLLAB_URL
  const webPort = Number(webEnv.PORT || 3000)
  if (webPort === runtime.port && !autoPort) {
    console.warn('[documents-collab] DOCUMENTS_COLLAB_PORT conflicts with the web server port.')
    webEnv.DOCUMENTS_COLLAB_MODE = 'invalid'
    return null
  }
  const env: NodeJS.ProcessEnv = {
    ...webEnv,
    DOCUMENTS_COLLAB_APP_ROOT: appDir,
    OM_MANAGED_DOCUMENTS_COLLAB: '1',
  }
  if (!production) {
    if (runtime.needsDevSecret) env.DOCUMENTS_COLLAB_JWT_SECRET_V2 = randomBytes(32).toString('base64url')
    if (!env.DOCUMENTS_COLLAB_ALLOWED_ORIGINS?.trim()) {
      env.DOCUMENTS_COLLAB_ALLOWED_ORIGINS = `http://localhost:${webPort},http://127.0.0.1:${webPort}`
    }
  }

  const controller = new AbortController()
  const { signal } = controller
  const ready = Promise.withResolvers<void>()
  async function supervise() {
    let port = webPort === runtime.port ? 0 : runtime.port
    let restarts = 0
    while (!signal.aborted) {
      const child = launchChild(entry, appDir, { ...env, DOCUMENTS_COLLAB_PORT: String(port) }, signal)
      const result = await child.startup
      if (typeof result !== 'number' || (port !== 0 && result !== port)) {
        child.stop()
        await child.closed
        if (signal.aborted) return
        if (result === 'occupied' && autoPort && restarts === 0 && port !== 0) {
          console.warn(`[documents-collab] Port ${port} is occupied. Trying a free loopback port.`)
          port = 0
          continue
        }
        const reason = result === 'occupied' ? `port ${port} is occupied` : result === 'timeout' ? 'readiness timed out' : 'startup failed'
        console.warn(`[documents-collab] ${reason}. Check configuration with yarn mercato documents doctor.`)
        webEnv.DOCUMENTS_COLLAB_MODE = 'invalid'
        return
      }
      port = result
      webEnv.DOCUMENTS_COLLAB_PORT = String(port)
      webEnv.DOCUMENTS_COLLAB_JWT_SECRET_V2 = env.DOCUMENTS_COLLAB_JWT_SECRET_V2
      const unpublish = autoPort && child.pid ? publishDevelopmentPort(appDir, port, child.pid, signal) : undefined
      console.log(`[documents-collab] Ready on 127.0.0.1:${port}.`)
      ready.resolve()
      await child.closed
      unpublish?.()
      if (signal.aborted) return
      if (restarts >= maxRestarts) {
        console.warn('[documents-collab] Restart limit reached. Restart the app to restore collaboration.')
        return
      }
      console.warn('[documents-collab] Unexpected exit. Restarting on the same port.')
      await delay(250 * 2 ** restarts++, undefined, { signal })
    }
  }
  const done = supervise().catch(() => {
    if (signal.aborted) return
    console.warn('[documents-collab] Failed to launch the managed server. Run yarn mercato documents doctor.')
    webEnv.DOCUMENTS_COLLAB_MODE = 'invalid'
  }).finally(ready.resolve)

  return {
    ready: ready.promise,
    close: () => {
      controller.abort()
      return done
    },
  }
}
