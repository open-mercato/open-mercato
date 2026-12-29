import { readFile } from 'node:fs/promises'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { join } from 'node:path'
import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveDocumentsCollaborationRuntime } from './collabEndpoint'

const managedProcess = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
})
const readyResponse = z.object({
  status: z.literal('ok'),
  service: z.literal('documents-collab'),
  capabilityTokenVersion: z.literal(2),
})
const MAX_HEALTH_BYTES = 4096
type Health = 'ready' | 'unavailable' | 'unreachable'

async function readManagedPort(appRoot: string): Promise<number | null> {
  const file = join(appRoot, '.mercato', 'documents-collab.json')
  try {
    const state = managedProcess.safeParse(await readJsonSafe(await readFile(file, 'utf8')))
    if (!state.success) return null
    process.kill(state.data.pid, 0)
    return state.data.port
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')) return null
    getTelemetryRuntime()?.reportError(new Error('[internal] Unable to read managed collaboration process state'), {
      module: 'documents', code: 'documents.collaboration_state_unreadable',
    })
    return null
  }
}

function probeHealth(target: URL, timeoutMs: number): Promise<Health> {
  return new Promise((resolve) => {
    const get = target.protocol === 'https:' ? httpsGet : httpGet
    const request = get(target, { agent: false, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      if (response.statusCode !== 200) {
        resolve('unavailable')
        response.destroy()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_HEALTH_BYTES) {
          resolve('unavailable')
          response.destroy()
          return
        }
        chunks.push(chunk)
      })
      response.once('error', () => resolve('unreachable'))
      response.once('end', async () => {
        const payload = await readJsonSafe(Buffer.concat(chunks).toString('utf8'))
        resolve(readyResponse.safeParse(payload).success ? 'ready' : 'unavailable')
      })
    })
    request.once('upgrade', (_response, socket) => {
      socket.destroy()
      resolve('unavailable')
    })
    request.once('error', () => resolve('unreachable'))
  })
}

export async function diagnoseCollaboration(env: Record<string, string | undefined>, timeoutMs = 3000) {
  const production = env.NODE_ENV === 'production'
  const { mode, error, endpoint, port, needsDevSecret } = resolveDocumentsCollaborationRuntime(env, production)
  if (mode === 'off') return { mode, status: 'disabled' } as const
  if (error || !endpoint) return { mode, status: 'invalid', error } as const

  const devPort = mode === 'managed' && !production && !env.DOCUMENTS_COLLAB_PORT?.trim()
    ? await readManagedPort(env.DOCUMENTS_COLLAB_APP_ROOT || process.cwd())
    : null
  const health = mode === 'managed'
    ? new URL(`http://127.0.0.1:${devPort ?? port}/healthz`)
    : new URL('/healthz', endpoint)
  if (mode === 'external') health.protocol = health.protocol === 'wss:' ? 'https:' : 'http:'
  const status = await probeHealth(health, timeoutMs)
  return { mode, status, needsDevSecret, port: health.port || (health.protocol === 'https:' ? '443' : '80') }
}
