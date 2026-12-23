import {
  CF_RL_HEADERS,
  CF_RL_MAX_BODY_BYTES,
  CF_RL_MAX_CLOCK_SKEW_MS,
  CF_RL_MIN_SECRET_LENGTH,
  CF_RL_PROTOCOL_VERSION,
  buildCanonicalSigningPayload,
  cfRateLimitOpRequestSchema,
  type CfRateLimitOpRequest,
  type CfRateLimitOpResponse,
} from '../src/protocol'

export interface WorkerSqlCursor<T = Record<string, unknown>> {
  toArray(): T[]
}

export interface WorkerSqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): WorkerSqlCursor<T>
}

export interface WorkerDurableObjectStorage {
  sql: WorkerSqlStorage
  transactionSync<T>(closure: () => T): T
  getAlarm(): Promise<number | null>
  setAlarm(scheduledTime: number | Date): Promise<void>
  deleteAlarm(): Promise<void>
  deleteAll(): Promise<void>
}

export interface WorkerDurableObjectState {
  storage: WorkerDurableObjectStorage
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
}

export interface WorkerDurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
}

export interface WorkerDurableObjectNamespace {
  idFromName(name: string): unknown
  get(id: unknown): WorkerDurableObjectStub
}

export interface RateLimitWorkerEnv {
  RATE_LIMIT_BUCKETS: WorkerDurableObjectNamespace
  OM_RATE_LIMIT_CF_SIGNING_SECRET?: string
  OM_RATE_LIMIT_CF_SIGNING_SECRET_PREVIOUS?: string
  OM_RATE_LIMIT_NAMESPACE?: string
}

type BucketRow = {
  consumed_points: number
  window_expires_at_ms: number | null
  blocked_until_ms: number | null
}

const ALARM_GRACE_MS = 1_000
const INDEFINITE_SENTINEL = -1

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function sha256Hex(input: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', input as BufferSource)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

async function verifyHmacSha256(secret: string, payload: string, signatureHex: string): Promise<boolean> {
  const sigBytes = hexToBytes(signatureHex)
  if (!sigBytes) return false
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify('HMAC', key, sigBytes as BufferSource, encoder.encode(payload) as BufferSource)
}

/**
 * Incrementally stream and cap the request body at `CF_RL_MAX_BODY_BYTES` (4 KiB)
 * without trusting `Content-Length`, preventing unauthenticated memory/DO floods.
 */
async function readBoundedBody(request: Request): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 413 }> {
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) }
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > CF_RL_MAX_BODY_BYTES) {
        try {
          await reader.cancel()
        } catch {
          // Stream may already be closed or errored by the peer
        }
        return { ok: false, status: 413 }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, bytes: combined }
}

/**
 * Per-bucket SQLite-backed Cloudflare Durable Object.
 * - Lazy `CREATE TABLE IF NOT EXISTS bucket_state` before every access (warm-DO safety after `deleteAll()`).
 * - Distinct non-colliding expiry encodings: `NULL` = unset, `-1` = indefinite, positive epoch ms = finite.
 * - `op: 'delete'` and `alarm()` run inside `blockConcurrencyWhile` to prevent interleaving races.
 */
export class MercatoRateLimitBucketDO {
  private readonly ctx: WorkerDurableObjectState
  private readonly now: () => number

  constructor(ctx: WorkerDurableObjectState, _env: RateLimitWorkerEnv, now: () => number = Date.now) {
    this.ctx = ctx
    this.now = now
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS bucket_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        consumed_points INTEGER NOT NULL,
        window_expires_at_ms INTEGER,
        blocked_until_ms INTEGER
      )`,
    )
  }

  private readRow(): BucketRow | null {
    const rows = this.ctx.storage.sql
      .exec<BucketRow>('SELECT consumed_points, window_expires_at_ms, blocked_until_ms FROM bucket_state WHERE id = 1')
      .toArray()
    return rows.length > 0 ? rows[0] : null
  }

  private writeRow(consumedPoints: number, windowExpiresAtMs: number | null, blockedUntilMs: number | null): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO bucket_state (id, consumed_points, window_expires_at_ms, blocked_until_ms)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         consumed_points = excluded.consumed_points,
         window_expires_at_ms = excluded.window_expires_at_ms,
         blocked_until_ms = excluded.blocked_until_ms`,
      consumedPoints,
      windowExpiresAtMs,
      blockedUntilMs,
    )
  }

  private effectiveExpiry(row: BucketRow): number | null {
    if (row.window_expires_at_ms === INDEFINITE_SENTINEL || row.blocked_until_ms === INDEFINITE_SENTINEL) {
      return INDEFINITE_SENTINEL
    }
    const w = row.window_expires_at_ms ?? 0
    const b = row.blocked_until_ms ?? 0
    const maxExp = Math.max(w, b)
    return maxExp > 0 ? maxExp : null
  }

  private isExpired(row: BucketRow, nowMs: number): boolean {
    const exp = this.effectiveExpiry(row)
    if (exp === INDEFINITE_SENTINEL) return false
    if (exp === null) return true
    return nowMs >= exp
  }

  private msBeforeNext(row: BucketRow, nowMs: number): number {
    const exp = this.effectiveExpiry(row)
    if (exp === INDEFINITE_SENTINEL) return INDEFINITE_SENTINEL
    if (exp === null) return 0
    return Math.max(1, exp - nowMs)
  }

  private async syncAlarm(expiryMs: number | null): Promise<void> {
    if (expiryMs === INDEFINITE_SENTINEL || expiryMs === null) {
      await this.ctx.storage.deleteAlarm()
      return
    }
    const desired = expiryMs + ALARM_GRACE_MS
    const current = await this.ctx.storage.getAlarm()
    if (current === null || desired > current) {
      // Re-verify row state after async yield so a concurrent delete/indefinite block cannot be overwritten
      const latest = this.ctx.storage.transactionSync(() => {
        this.ensureSchema()
        return this.readRow()
      })
      if (!latest || this.effectiveExpiry(latest) !== expiryMs) {
        return
      }
      await this.ctx.storage.setAlarm(desired)
    }
  }

  async fetch(request: Request): Promise<Response> {
    let rawJson: unknown
    try {
      rawJson = await request.json()
    } catch {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400)
    }
    const parsed = cfRateLimitOpRequestSchema.safeParse(rawJson)
    if (!parsed.success) {
      return jsonResponse({ error: 'Invalid operation payload' }, 400)
    }
    const req: CfRateLimitOpRequest = parsed.data

    if (req.op === 'delete') {
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.ctx.storage.deleteAll()
        await this.ctx.storage.deleteAlarm()
      })
      const response: CfRateLimitOpResponse = { found: false }
      return jsonResponse(response)
    }

    const nowMs = this.now()
    let desiredAlarmExpiry: number | null | undefined = undefined

    const response: CfRateLimitOpResponse = this.ctx.storage.transactionSync(() => {
      this.ensureSchema()
      const existing = this.readRow()
      const active = existing && !this.isExpired(existing, nowMs) ? existing : null

      if (req.op === 'get') {
        if (!active) {
          return { found: false }
        }
        const remaining = Math.max(0, req.limit.points - active.consumed_points)
        return {
          found: true,
          allowed: remaining > 0,
          consumedPoints: active.consumed_points,
          remainingPoints: remaining,
          msBeforeNext: this.msBeforeNext(active, nowMs),
        }
      }

      if (req.op === 'consume') {
        const weight = req.weight
        let consumed: number
        let windowExp: number | null
        let blockExp: number | null

        if (!active) {
          consumed = weight
          windowExp = req.limit.durationSec > 0 ? nowMs + req.limit.durationSec * 1000 : INDEFINITE_SENTINEL
          blockExp = null
        } else {
          consumed = active.consumed_points + weight
          windowExp = active.window_expires_at_ms
          blockExp = active.blocked_until_ms
        }

        const crossing =
          req.limit.blockDurationSec > 0
          && consumed > req.limit.points
          && consumed <= req.limit.points + weight

        if (crossing) {
          windowExp = null
          blockExp = nowMs + req.limit.blockDurationSec * 1000
        }

        const nextRow: BucketRow = {
          consumed_points: consumed,
          window_expires_at_ms: windowExp,
          blocked_until_ms: blockExp,
        }
        this.writeRow(consumed, windowExp, blockExp)
        desiredAlarmExpiry = this.effectiveExpiry(nextRow)

        return {
          found: true,
          allowed: consumed <= req.limit.points,
          consumedPoints: consumed,
          remainingPoints: Math.max(0, req.limit.points - consumed),
          msBeforeNext: this.msBeforeNext(nextRow, nowMs),
        }
      }

      if (req.op === 'penalty') {
        const consumed = (active ? active.consumed_points : 0) + req.points
        const windowExp = active
          ? active.window_expires_at_ms
          : (req.limit.durationSec > 0 ? nowMs + req.limit.durationSec * 1000 : INDEFINITE_SENTINEL)
        const blockExp = active ? active.blocked_until_ms : null
        const nextRow: BucketRow = {
          consumed_points: consumed,
          window_expires_at_ms: windowExp,
          blocked_until_ms: blockExp,
        }
        this.writeRow(consumed, windowExp, blockExp)
        desiredAlarmExpiry = this.effectiveExpiry(nextRow)

        const remaining = Math.max(0, req.limit.points - consumed)
        return {
          found: true,
          allowed: remaining > 0,
          consumedPoints: consumed,
          remainingPoints: remaining,
          msBeforeNext: this.msBeforeNext(nextRow, nowMs),
        }
      }

      if (req.op === 'reward') {
        const consumed = Math.max(0, (active ? active.consumed_points : 0) - req.points)
        const windowExp = active
          ? active.window_expires_at_ms
          : (req.limit.durationSec > 0 ? nowMs + req.limit.durationSec * 1000 : INDEFINITE_SENTINEL)
        const blockExp = active ? active.blocked_until_ms : null
        const nextRow: BucketRow = {
          consumed_points: consumed,
          window_expires_at_ms: windowExp,
          blocked_until_ms: blockExp,
        }
        this.writeRow(consumed, windowExp, blockExp)
        desiredAlarmExpiry = this.effectiveExpiry(nextRow)

        return {
          found: true,
          allowed: consumed <= req.limit.points,
          consumedPoints: consumed,
          remainingPoints: Math.max(0, req.limit.points - consumed),
          msBeforeNext: this.msBeforeNext(nextRow, nowMs),
        }
      }

      // op === 'block'
      const consumed = req.limit.points + 1
      const blockExp = req.durationSec > 0 ? nowMs + req.durationSec * 1000 : INDEFINITE_SENTINEL
      const nextRow: BucketRow = {
        consumed_points: consumed,
        window_expires_at_ms: null,
        blocked_until_ms: blockExp,
      }
      this.writeRow(consumed, null, blockExp)
      desiredAlarmExpiry = this.effectiveExpiry(nextRow)

      return {
        found: true,
        allowed: false,
        consumedPoints: consumed,
        remainingPoints: 0,
        msBeforeNext: this.msBeforeNext(nextRow, nowMs),
      }
    })

    if (desiredAlarmExpiry !== undefined) {
      await this.syncAlarm(desiredAlarmExpiry)
    }

    return jsonResponse(response)
  }

  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema()
      const row = this.readRow()
      if (!row) return
      const exp = this.effectiveExpiry(row)
      if (exp === INDEFINITE_SENTINEL) return
      if (exp === null || this.now() >= exp) {
        await this.ctx.storage.deleteAll()
        return
      }
      await this.ctx.storage.setAlarm(exp + ALARM_GRACE_MS)
    })
  }
}

export async function handleRateLimitWorkerRequest(
  request: Request,
  env: RateLimitWorkerEnv,
  now: () => number = Date.now,
): Promise<Response> {
  const primarySecret = env.OM_RATE_LIMIT_CF_SIGNING_SECRET
  const previousSecret = env.OM_RATE_LIMIT_CF_SIGNING_SECRET_PREVIOUS
  const expectedNamespace = env.OM_RATE_LIMIT_NAMESPACE

  // Fail closed when Worker secrets or namespace are missing/short
  if (!primarySecret || primarySecret.length < CF_RL_MIN_SECRET_LENGTH || !expectedNamespace) {
    return jsonResponse({ error: 'Worker rate-limit configuration missing' }, 503)
  }

  const url = new URL(request.url)
  const pathWithQuery = `${url.pathname}${url.search}`
  if (url.pathname !== '/v1/health' && url.pathname !== '/v1/ops') {
    return jsonResponse({ error: 'Not found' }, 404)
  }

  // Enforce streaming 4 KiB cap before auth/JSON parse/DO routing
  const bodyRead = await readBoundedBody(request)
  if (!bodyRead.ok) {
    return jsonResponse({ error: 'Payload too large' }, 413)
  }

  const protocol = request.headers.get(CF_RL_HEADERS.protocol) ?? ''
  if (protocol !== CF_RL_PROTOCOL_VERSION) {
    return jsonResponse({ error: 'Unsupported protocol version' }, 426)
  }

  const namespace = request.headers.get(CF_RL_HEADERS.namespace) ?? ''
  if (namespace !== expectedNamespace) {
    return jsonResponse({ error: 'Namespace mismatch' }, 403)
  }

  const timestampHeader = request.headers.get(CF_RL_HEADERS.timestamp) ?? ''
  const signatureHeader = request.headers.get(CF_RL_HEADERS.signature) ?? ''
  const timestampMs = /^\d+$/.test(timestampHeader) ? Number(timestampHeader) : Number.NaN
  if (!Number.isSafeInteger(timestampMs) || Math.abs(now() - timestampMs) > CF_RL_MAX_CLOCK_SKEW_MS) {
    return jsonResponse({ error: 'Unauthorized: timestamp outside allowed skew' }, 401)
  }

  const bodyHashHex = await sha256Hex(bodyRead.bytes)
  const canonicalPayload = buildCanonicalSigningPayload({
    protocolVersion: protocol,
    timestampMs: timestampHeader,
    method: request.method,
    pathWithQuery,
    namespace,
    bodySha256Hex: bodyHashHex,
  })

  const validPrimary = await verifyHmacSha256(primarySecret, canonicalPayload, signatureHeader)
  const validPrevious =
    !validPrimary && typeof previousSecret === 'string' && previousSecret.length >= CF_RL_MIN_SECRET_LENGTH
      ? await verifyHmacSha256(previousSecret, canonicalPayload, signatureHeader)
      : false

  if (!validPrimary && !validPrevious) {
    return jsonResponse({ error: 'Unauthorized: invalid signature' }, 401)
  }

  // Signed healthcheck returns without instantiating any Durable Object
  if (url.pathname === '/v1/health' && request.method === 'GET') {
    return jsonResponse({ ok: true, protocolVersion: 1, namespaceMatch: true }, 200)
  }

  if (url.pathname !== '/v1/ops' || request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405)
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(bodyRead.bytes))
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400)
  }

  const opResult = cfRateLimitOpRequestSchema.safeParse(parsedJson)
  if (!opResult.success) {
    return jsonResponse({ error: 'Invalid rate-limit operation payload' }, 400)
  }

  const doId = env.RATE_LIMIT_BUCKETS.idFromName(`${namespace}:${opResult.data.bucketKey}`)
  const stub = env.RATE_LIMIT_BUCKETS.get(doId)
  return stub.fetch('https://bucket.internal/v1/ops', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(opResult.data),
  })
}

export default {
  fetch(request: Request, env: RateLimitWorkerEnv): Promise<Response> {
    return handleRateLimitWorkerRequest(request, env)
  },
}
