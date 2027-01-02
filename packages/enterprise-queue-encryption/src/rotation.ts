import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rename, rmdir, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, resolve, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { queueProtection, type QueueProtection } from '@open-mercato/queue-provider-kit/payload-encryption'
import type { MaintenanceHold } from '@open-mercato/shared/lib/maintenance/types'

type Scope = { tenantId: string | null; organizationId: string | null }
type Input = Scope & {
  dryRun: boolean
  queueHold?: MaintenanceHold | null
  discardQueueStdin?: boolean
  previousKey?: string | null
  signal?: AbortSignal
}
type RecordJob = {
  id: string
  payload: { tenantId: string; organizationId: string | null }
  sealedPayload: string
  coalesceNext?: RecordJob
  availableAt?: string
  attemptCount?: number
}
const fence = '.rotation'
function unknown(): never { throw new Error('QUEUE_COVERAGE_UNKNOWN') }

// Create the reader ticket BEFORE checking for the writer. A concurrent writer
// must see the ticket or this reader must see the exclusive directory.
export async function admitLocal<R>(baseDir: string, operation: () => Promise<R>): Promise<R> {
  const root = resolve(baseDir)
  if (root !== resolve(process.env.QUEUE_BASE_DIR || '.mercato/queue')) unknown()
  await mkdir(root, { recursive: true })
  const ticket = join(root, '.admission-' + randomUUID())
  await mkdir(ticket)
  try {
    if ((await readdir(root)).includes(fence)) throw new Error('QUEUE_MAINTENANCE')
    return await operation()
  } finally { await rmdir(ticket) }
}

async function inventory(root: string, scope: Scope, policy: QueueProtection, locked: boolean) {
  const hash = createHash('sha256')
  const routes = []
  const changes = []
  let count = 0
  const entries = await readdir(root, { withFileTypes: true })
  if (locked && !entries.some(entry => entry.name === fence && entry.isDirectory())) unknown()
  for (const dir of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const queue = dir.name
    if (locked && queue === fence) continue
    if (!dir.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(queue)) unknown()
    const files = await readdir(join(root, queue), { withFileTypes: true })
    if (files.some(file => !file.isFile() || !['queue.json', 'state.json'].includes(file.name))) unknown()
    const file = join(root, queue, 'queue.json')
    const raw = await readFile(file, 'utf8')
    hash.update(JSON.stringify([queue, raw]))
    const jobs: RecordJob[] = JSON.parse(raw)
    if (!Array.isArray(jobs)) unknown()
    const retained = []
    const counts = { waiting: 0, delayed: 0, retry: 0, parked: 0 }
    async function affected(job: RecordJob) {
      if (!job || !job.id || typeof job.id !== 'string' || typeof job.sealedPayload !== 'string') unknown()
      await policy.open({ provider: 'local', queue, id: job.id }, job.payload, job.sealedPayload)
      // A DEK belongs to the whole tenant. Never discard a sibling organization's
      // work to satisfy a narrower request, or count that sibling as unaffected.
      if (scope.organizationId && job.payload.tenantId === scope.tenantId
        && job.payload.organizationId !== scope.organizationId) unknown()
      return job.payload.tenantId !== 'system:queue'
        && (scope.tenantId === null || job.payload.tenantId === scope.tenantId)
        && (scope.organizationId === null || job.payload.organizationId === scope.organizationId)
    }
    for (const job of jobs) {
      const match = await affected(job)
      if (job.coalesceNext) {
        if (job.coalesceNext.coalesceNext || await affected(job.coalesceNext) !== match) unknown()
        if (match) { counts.parked++; count++ }
      }
      if (!match) { retained.push(job); continue }
      count++
      if (job.attemptCount) counts.retry++
      else if (job.availableAt) counts.delayed++
      else counts.waiting++
    }
    if (retained.length !== jobs.length) changes.push({ file, retained, raw, removed: jobs.length - retained.length + counts.parked })
    routes.push({ provider: 'local', queue, ...counts })
  }
  return { digest: hash.digest('hex'), count, routes, changes }
}

async function confirm(input: Input, challenge: string) {
  const interactive = process.stdin.isTTY && process.stderr.isTTY && !process.env.CI && process.env.OM_ROTATION_PROGRESS !== 'json'
  if (!interactive && !input.discardQueueStdin) return false
  const reader = createInterface({ input: process.stdin, output: process.stderr, terminal: Boolean(interactive) })
  try {
    const timeout = AbortSignal.timeout(60000)
    const answer = await reader.question(interactive ? 'Permanently discard exactly these jobs? Type DISCARD to continue [No] ' : '',
      { signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout })
    return answer === (interactive ? 'DISCARD' : 'DISCARD ' + challenge)
  } catch { return false } finally { reader.close() }
}

export async function withQueueRotation(input: Input, rotate: () => Promise<void>): Promise<void> {
  const root = process.env.QUEUE_BASE_DIR
  const hold = input.queueHold
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const run = randomUUID()
  let locked = false
  let deleted = 0
  let mutating = false
  let started = false
  const audit = (code: string, details: object = {}) => console.warn(JSON.stringify({
    code, run, scope, operator: userInfo().username, at: new Date().toISOString(), deleted, ...details,
  }))
  try {
    input.signal?.throwIfAborted()
    if (input.organizationId && !input.tenantId) unknown()
    const installed = await queueProtection()
    if (!installed) unknown()
    // CLI serving configuration can already point at the target. Only the
    // explicit derived rotation source may authenticate the old spool here.
    let reader: QueueProtection | undefined
    const policy = { ...installed, async open(...args: Parameters<QueueProtection['open']>) {
      if (!input.previousKey) return installed.open(...args)
      if (!reader) {
        if ((process.env.OM_ROTATION_SOURCE_PROVIDER ?? 'derived').trim() !== 'derived') unknown()
        const { createDerivedKeyKmsService } = await import('@open-mercato/shared/lib/encryption/kms')
        const { createProtection } = await import('./index')
        const previous = createDerivedKeyKmsService(input.previousKey)
        reader = createProtection(async () => ({
          getCurrentReadDek: id => id ? previous.getTenantDek(id) : Promise.resolve(null),
          getReadDeks: async () => [],
          requireWriteDek: async () => unknown(),
        }))
      }
      return reader.open(...args)
    } }
    if (!root || !isAbsolute(root) || await realpath(root) !== root
      || process.env.QUEUE_STRATEGY !== 'local' || process.env.QUEUE_ROUTES?.trim()) unknown()
    if (!input.dryRun) {
      if (!hold?.windowId || !hold.drainReport.drained) unknown()
      await hold.assertLive()
      await mkdir(join(root, fence))
      locked = true
    }
    const before = await inventory(root, scope, policy, locked)
    if (!before.routes.length) unknown()
    if (input.dryRun) {
      audit('QUEUE_PREVIEW', { routes: before.routes, count: before.count, fenced: false })
      return
    }
    if (!hold) unknown()
    if (before.count) {
      const expires = Date.now() + 60000
      const challenge = createHash('sha256').update(JSON.stringify([run, scope, hold.windowId, hold.id, before.digest, expires])).digest('hex')
      audit('QUEUE_NOT_EMPTY', { count: before.count, routes: before.routes, challenge, expires,
        warning: 'Continuing permanently discards pending jobs including delayed work and retries. Business actions may never happen.' })
      if (!await confirm(input, challenge)) throw new Error('QUEUE_NOT_EMPTY')
      await hold.assertLive()
      if ((await inventory(root, scope, policy, true)).digest !== before.digest || Date.now() >= expires) unknown()
      input.signal?.throwIfAborted()
      audit('QUEUE_DISCARD_APPROVED', { routes: before.routes })
      for (const change of before.changes) {
        await hold.assertLive()
        if (await readFile(change.file, 'utf8') !== change.raw || Date.now() >= expires) unknown()
        input.signal?.throwIfAborted()
        mutating = true
        const temp = change.file + '.' + randomUUID()
        await writeFile(temp, JSON.stringify(change.retained), { flag: 'wx', mode: 0o600 })
        input.signal?.throwIfAborted()
        await rename(temp, change.file)
        deleted += change.removed
        audit('QUEUE_DISCARDED')
      }
    }
    const after = await inventory(root, scope, policy, true)
    if (after.count || deleted !== before.count || (!deleted && before.digest !== after.digest)) unknown()
    await hold.assertLive()
    input.signal?.throwIfAborted()
    audit('QUEUE_VERIFIED_EMPTY', { remaining: 0 })
    started = true
    await rotate()
    await hold.assertLive()
    audit('QUEUE_ROTATION_COMPLETE')
  } catch (error) {
    if (started) { audit('QUEUE_ROTATION_FAILED'); throw error }
    const code = mutating ? 'QUEUE_PARTIAL_PURGE' : error instanceof Error && error.message === 'QUEUE_NOT_EMPTY'
      ? 'QUEUE_NOT_EMPTY' : 'QUEUE_COVERAGE_UNKNOWN'
    audit(code, { remaining: 'unknown' })
    throw new Error(code)
  } finally {
    if (locked && root) await rmdir(join(root, fence))
  }
}
