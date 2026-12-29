import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import path from 'node:path'
import { resolveAppRoot } from './appRoot'

export type IsolatedAppInstance = {
  baseUrl: string
  stop: () => Promise<void>
}

export type IsolatedAppInstanceOptions = {
  /** Extra environment for this instance only, layered over the integration runtime's own. */
  env: Record<string, string>
  onOutput?: (chunk: string) => void
  /**
   * Path polled until it answers 200. Prefer a static asset when a spec needs the first request it
   * makes to be the first one that loads app code (e.g. to prove an API route bootstraps a setting on
   * its own): rendering a page as the readiness check would initialize the app before the spec runs.
   */
  readyPath?: string
  appRoot?: string
  readyTimeoutMs?: number
}

const DEFAULT_READY_PATH = '/login'
const DEFAULT_READY_TIMEOUT_MS = 180_000
const STOP_GRACE_MS = 10_000
const OUTPUT_TAIL_LIMIT = 8_000

/**
 * Runtime settings the integration runner gives its own app server but not the Playwright process,
 * so the dedicated instance behaves like the shared one: no demo feedback button over the UI, fresh
 * feature-toggle reads, and a small connection pool next to the shared server's.
 */
const INSTANCE_RUNTIME_DEFAULTS: Record<string, string> = {
  DEMO_MODE: 'false',
  OM_FEATURE_TOGGLES_CACHE_DISABLED: '1',
  DB_POOL_MIN: '0',
  DB_POOL_MAX: '5',
  AUTO_SPAWN_WORKERS: 'false',
  AUTO_SPAWN_SCHEDULER: 'false',
}

/**
 * Why a dedicated instance cannot start here, or `null` when it can.
 *
 * It needs the ephemeral integration runtime, which hands the Playwright process the same
 * environment it starts the shared app with (database, secrets, cache, queue dir) and leaves a
 * production build behind. Against a plain `yarn dev` server neither holds. Inside that runtime a
 * missing prerequisite is a failure, not a skip, so coverage cannot disappear silently.
 */
export function isolatedAppInstanceUnavailableReason(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.OM_INTEGRATION_TEST !== 'true') {
    return 'needs the ephemeral integration runtime (OM_INTEGRATION_TEST=true); run via yarn test:integration:ephemeral'
  }
  return null
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port)
        else reject(new Error('[internal] could not allocate a port for the isolated app instance'))
      })
    })
  })
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || hasExited(child)) return
  try {
    if (process.platform === 'win32') child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return true
  return Promise.race([
    new Promise<boolean>((resolve) => child.once('exit', () => resolve(true))),
    delay(timeoutMs).then(() => hasExited(child)),
  ])
}

async function waitForReady(readyUrl: string, child: ChildProcess, timeoutMs: number, outputTail: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (hasExited(child)) {
      throw new Error(`[internal] isolated app instance exited before it was ready (code ${child.exitCode}).\n${outputTail()}`)
    }
    const ready = await fetch(readyUrl, { signal: AbortSignal.timeout(5_000) })
      .then((response) => response.status === 200)
      .catch(() => false)
    if (ready) return
    await delay(1_000)
  }
  throw new Error(`[internal] isolated app instance at ${readyUrl} was not ready within ${timeoutMs}ms.\n${outputTail()}`)
}

/**
 * Start a second, dedicated instance of the app under test, for behavior that is fixed at server
 * bootstrap and therefore cannot be toggled per spec on the shared instance (e.g. a locale
 * allow-list). It serves the same production build against the same database, with `env` layered
 * on top.
 *
 * Only the Next.js web server is started — not `mercato server start` — so the instance runs no
 * queue workers or scheduler that would compete with the shared instance for jobs, and does not
 * contend for the per-app server start lock.
 *
 * Always `stop()` it in `afterAll`. The process group is also killed when the test process exits, so
 * a worker that is torn down before `afterAll` runs does not leave the server behind.
 */
export async function startIsolatedAppInstance(options: IsolatedAppInstanceOptions): Promise<IsolatedAppInstance> {
  const unavailable = isolatedAppInstanceUnavailableReason()
  if (unavailable) throw new Error(`[internal] isolated app instance unavailable: ${unavailable}`)

  const appRoot = resolveAppRoot(options.appRoot)
  const nextBin = createRequire(path.join(appRoot, 'package.json')).resolve('next/dist/bin/next')
  const port = await findFreePort()
  const baseUrl = `http://127.0.0.1:${port}`

  let output = ''
  const appendOutput = (chunk: Buffer) => {
    const text = chunk.toString()
    output = (output + text).slice(-OUTPUT_TAIL_LIMIT)
    options.onOutput?.(text)
  }

  const child = spawn(process.execPath, [nextBin, 'start', '--port', String(port), '--hostname', '127.0.0.1'], {
    cwd: appRoot,
    env: {
      ...process.env,
      ...INSTANCE_RUNTIME_DEFAULTS,
      NODE_ENV: 'production',
      PORT: String(port),
      BASE_URL: baseUrl,
      APP_URL: baseUrl,
      NEXT_PUBLIC_APP_URL: baseUrl,
      PLATFORM_PORTAL_BASE_URL: baseUrl,
      ...options.env,
    },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', appendOutput)
  child.stderr?.on('data', appendOutput)

  const killOnExit = () => signalProcessGroup(child, 'SIGKILL')
  process.once('exit', killOnExit)

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    process.removeListener('exit', killOnExit)
    signalProcessGroup(child, 'SIGTERM')
    if (!(await waitForExit(child, STOP_GRACE_MS))) {
      signalProcessGroup(child, 'SIGKILL')
      await waitForExit(child, STOP_GRACE_MS)
    }
  }

  try {
    await waitForReady(
      `${baseUrl}${options.readyPath ?? DEFAULT_READY_PATH}`,
      child,
      options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      () => output,
    )
  } catch (error) {
    await stop()
    throw error
  }

  return { baseUrl, stop }
}
