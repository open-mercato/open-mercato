import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { signTraceIngest, TRACE_INGEST_HEADERS } from '../lib/trace/ingestAuth'
import { deleteAgentRunsWithTraceByIds } from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-TRACE-011: Signed trace ingest body-limit and rate-limiter precedence HTTP coverage.
 * Source: https://github.com/open-mercato/open-mercato/issues/8362 (follow-up from #8361)
 *
 * Exercises `POST /api/agent_orchestrator/trace/ingest` over real HTTP against an
 * isolated production app configured with `OM_WEBHOOK_MAX_BODY_BYTES=1024`,
 * real rate limiting enabled (`RATE_LIMIT_ENABLED=true`, `RATE_LIMIT_STRATEGY=memory`,
 * `RATE_LIMIT_TRUST_PROXY_DEPTH=1`, `RATE_LIMIT_AGENT_ORCH_TRACE_INGEST_POINTS=6`),
 * a fresh scoped organization/operator, and tenant/org-derived Standard Webhooks HMAC:
 *
 *  1. Exact 1024-byte multibyte UTF-8 signed trace persists via declared
 *     `Content-Length: 1024` (202), replays idempotently on `(runtime, externalRunId)`
 *     returning the same `runId` with `created: false`, and is visible to the scoped
 *     operator via `GET /api/agent_orchestrator/runs/:id`.
 *  2. Exact 1024-byte multibyte UTF-8 signed trace persists via live
 *     `Transfer-Encoding: chunked` split mid-UTF-8 character with no `Content-Length`.
 *  3. 1025-byte multibyte overflow returns 413 `payload_too_large` for both declared
 *     `Content-Length: 1025` and live `Transfer-Encoding: chunked` streams, and
 *     persists zero rows in `agent_runs`.
 *  4. Body-limit precedes HMAC verification: an oversized unsigned 2048-byte request
 *     returns 413 (declared and chunked), while valid-sized tampered or unsigned
 *     requests return 401 and persist zero rows.
 *  5. Real configured rate limiter precedes both body cap and HMAC: exhausting the
 *     configured per-IP budget causes a subsequent oversized unsigned request (both
 *     declared and chunked) to return 429 with rate-limit headers rather than 413 or 401.
 */

const TRACE_INGEST_PATH = '/api/agent_orchestrator/trace/ingest'
const CONFIGURED_LIMIT_BYTES = 1024
const CONFIGURED_RATE_LIMIT_POINTS = 6
const TRACE_RUNTIME = 'integration-body-limit'
const unavailable = isolatedAppInstanceUnavailableReason()

type RawHttpResponse = {
  status: number
  headers: http.IncomingHttpHeaders
  text: string
  json: unknown
}

function buildMultibyteTraceBody(externalRunId: string, exactBytes?: number): string {
  const base = JSON.stringify({
    runtime: TRACE_RUNTIME,
    externalRunId,
    agentId: 'deals.health_check',
    status: 'ok',
    input: { note: '€€-multibyte' },
    spans: [
      {
        externalSpanId: 'root',
        sequence: 0,
        name: 'root',
        kind: 'system',
        startedAt: new Date().toISOString(),
      },
    ],
  })
  if (exactBytes === undefined) return base
  const baseBytes = Buffer.byteLength(base, 'utf8')
  if (baseBytes > exactBytes) {
    throw new Error(`[internal] Base trace payload (${baseBytes}B) already exceeds ${exactBytes}B`)
  }
  const padded = base + ' '.repeat(exactBytes - baseBytes)
  expect(Buffer.byteLength(padded, 'utf8')).toBe(exactBytes)
  expect(padded.length).toBeLessThan(exactBytes)
  return padded
}

function splitChunksAcrossMultibyte(rawBody: string): Buffer[] {
  const bytes = Buffer.from(rawBody, 'utf8')
  // '€' encodes as 0xE2 0x82 0xAC; split directly inside the 3-byte sequence.
  const euroStart = bytes.indexOf(0xe2)
  if (euroStart <= 0 || euroStart + 2 >= bytes.byteLength) {
    const mid = Math.max(1, Math.floor(bytes.byteLength / 2))
    return [bytes.subarray(0, mid), bytes.subarray(mid)]
  }
  const firstSplit = euroStart + 1
  const secondSplit = Math.min(
    bytes.byteLength - 1,
    Math.max(firstSplit + 1, Math.floor(bytes.byteLength * 0.7)),
  )
  return [
    bytes.subarray(0, firstSplit),
    bytes.subarray(firstSplit, secondSplit),
    bytes.subarray(secondSplit),
  ]
}

function buildSignedTraceHeaders(
  scope: { tenantId: string; organizationId: string },
  rawBody: string,
  options?: { clientIp?: string; tamperSignature?: boolean },
): Record<string, string> {
  const msgId = `msg_${randomUUID()}`
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signedPayload = options?.tamperSignature ? `${rawBody}tampered` : rawBody
  const headers: Record<string, string> = {
    [TRACE_INGEST_HEADERS.tenant]: scope.tenantId,
    [TRACE_INGEST_HEADERS.organization]: scope.organizationId,
    [TRACE_INGEST_HEADERS.id]: msgId,
    [TRACE_INGEST_HEADERS.timestamp]: timestamp,
    [TRACE_INGEST_HEADERS.signature]: signTraceIngest(
      scope.tenantId,
      scope.organizationId,
      msgId,
      timestamp,
      signedPayload,
    ),
  }
  if (options?.clientIp) headers['x-forwarded-for'] = options.clientIp
  return headers
}

async function sendRawHttpPost(
  targetUrl: string,
  options: {
    rawBody: string
    headers: Record<string, string>
    mode: 'content-length' | 'chunked'
  },
): Promise<RawHttpResponse> {
  const url = new URL(targetUrl)
  const bodyBuffer = Buffer.from(options.rawBody, 'utf8')
  const requestHeaders: Record<string, string> = {
    'content-type': 'application/json',
    ...options.headers,
  }
  if (options.mode === 'content-length') {
    requestHeaders['content-length'] = String(bodyBuffer.byteLength)
  } else {
    requestHeaders['transfer-encoding'] = 'chunked'
  }

  return new Promise<RawHttpResponse>((resolve, reject) => {
    let settled = false
    let responseStarted = false

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: requestHeaders,
        timeout: 15_000,
      },
      (res) => {
        responseStarted = true
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        })
        res.on('end', () => {
          if (settled) return
          settled = true
          const text = Buffer.concat(chunks).toString('utf8')
          let json: unknown = null
          try {
            json = text ? JSON.parse(text) : null
          } catch {
            json = null
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
          })
        })
        res.on('error', (err) => {
          if (settled) return
          settled = true
          reject(err)
        })
        res.on('close', () => {
          if (settled || res.complete) return
          settled = true
          reject(new Error(`[internal] HTTP response closed before completing for ${targetUrl}`))
        })
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error(`[internal] HTTP POST timed out for ${targetUrl}`))
    })

    req.on('error', (err) => {
      // A server returning 413/429 mid-stream may close the socket while the client
      // finishes flushing chunks; once response headers arrived, let `res` finish.
      if (settled || responseStarted) return
      settled = true
      reject(err)
    })

    if (options.mode === 'content-length') {
      req.end(bodyBuffer)
      return
    }

    const chunks = splitChunksAcrossMultibyte(options.rawBody)
    for (const chunk of chunks) {
      if (req.destroyed) break
      req.write(chunk)
    }
    if (!req.destroyed) req.end()
  })
}

test.describe('TC-AGENT-TRACE-011: signed trace ingest body-limit and rate-limiter precedence', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        OM_WEBHOOK_MAX_BODY_BYTES: String(CONFIGURED_LIMIT_BYTES),
        RATE_LIMIT_ENABLED: 'true',
        RATE_LIMIT_STRATEGY: 'memory',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_KEY_PREFIX: `rl_trace_8362_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '1',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
        RATE_LIMIT_AGENT_ORCH_TRACE_INGEST_POINTS: String(CONFIGURED_RATE_LIMIT_POINTS),
        RATE_LIMIT_AGENT_ORCH_TRACE_INGEST_DURATION: '60',
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('enforces exact/overflow multibyte caps, live chunked bounds, HMAC/body/limiter precedence, and scoped DB persistence', async ({
    request,
  }, testInfo) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    const retryIpOffset = (testInfo.retry % 10) * 20
    const clientIpFor = (slot: number) => `198.51.100.${10 + retryIpOffset + slot}`

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)

    let orgId: string | null = null
    let roleId: string | null = null
    let operatorId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Trace Body Limit ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_trace_8362_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['agent_orchestrator.trace.view'],
        organizations: [orgId],
      })

      const operatorEmail = `qa-trace-8362-${stamp}@acme.com`
      const operatorPassword = `Qa8362!${stamp}`
      operatorId = await createUserFixture(request, superadminToken, {
        email: operatorEmail,
        password: operatorPassword,
        organizationId: orgId,
        roles: [roleId],
        name: 'QA Trace 8362 Operator',
      })
      const operatorToken = await getAuthToken(request, operatorEmail, operatorPassword)

      const scope = { tenantId, organizationId: orgId }
      const targetUrl = `${app.baseUrl}${TRACE_INGEST_PATH}`

      // 1. Exact 1024-byte multibyte trace (Content-Length) persists and replays idempotently.
      const declaredRunKey = `trace-exact-cl-${stamp}`
      const declaredExactBody = buildMultibyteTraceBody(declaredRunKey, CONFIGURED_LIMIT_BYTES)

      const firstIngest = await sendRawHttpPost(targetUrl, {
        rawBody: declaredExactBody,
        headers: buildSignedTraceHeaders(scope, declaredExactBody, { clientIp: clientIpFor(1) }),
        mode: 'content-length',
      })
      expect(firstIngest.status, firstIngest.text).toBe(202)
      const firstJson = firstIngest.json as {
        ok: boolean
        runId: string
        created: boolean
        spansAppended: number
        toolCallsAppended: number
      }
      expect(firstJson).toMatchObject({
        ok: true,
        created: true,
        spansAppended: 1,
        toolCallsAppended: 0,
      })
      expect(typeof firstJson.runId).toBe('string')

      const replayIngest = await sendRawHttpPost(targetUrl, {
        rawBody: declaredExactBody,
        headers: buildSignedTraceHeaders(scope, declaredExactBody, { clientIp: clientIpFor(1) }),
        mode: 'content-length',
      })
      expect(replayIngest.status, replayIngest.text).toBe(202)
      expect(replayIngest.json).toMatchObject({
        ok: true,
        runId: firstJson.runId,
        created: false,
        spansAppended: 0,
        toolCallsAppended: 0,
      })

      // Verify scoped operator can read the persisted trace through the real API.
      const runDetailRes = await request.get(`${app.baseUrl}/api/agent_orchestrator/runs/${firstJson.runId}`, {
        headers: {
          Authorization: `Bearer ${operatorToken}`,
          Cookie: `om_selected_org=${orgId}`,
        },
      })
      expect(runDetailRes.status(), await runDetailRes.text()).toBe(200)
      const runDetail = await readJsonSafe<{
        run?: { id?: string; externalRunId?: string; external_run_id?: string }
        spans?: Array<{ externalSpanId?: string }>
      }>(runDetailRes)
      expect(runDetail?.run?.id).toBe(firstJson.runId)
      expect(runDetail?.spans).toHaveLength(1)

      // 2. Exact 1024-byte multibyte trace via live chunked stream (no Content-Length) persists.
      const chunkedRunKey = `trace-exact-chunked-${stamp}`
      const chunkedExactBody = buildMultibyteTraceBody(chunkedRunKey, CONFIGURED_LIMIT_BYTES)
      const chunkedIngest = await sendRawHttpPost(targetUrl, {
        rawBody: chunkedExactBody,
        headers: buildSignedTraceHeaders(scope, chunkedExactBody, { clientIp: clientIpFor(2) }),
        mode: 'chunked',
      })
      expect(chunkedIngest.status, chunkedIngest.text).toBe(202)
      const chunkedJson = chunkedIngest.json as { ok: boolean; runId: string; created: boolean; spansAppended: number }
      expect(chunkedJson).toMatchObject({ ok: true, created: true, spansAppended: 1 })
      expect(typeof chunkedJson.runId).toBe('string')

      // 3. 1025-byte multibyte overflow is rejected with 413 for both Content-Length and chunked streams.
      const overflowDeclaredKey = `trace-overflow-cl-${stamp}`
      const overflowDeclaredBody = buildMultibyteTraceBody(overflowDeclaredKey, CONFIGURED_LIMIT_BYTES + 1)
      const overflowDeclaredRes = await sendRawHttpPost(targetUrl, {
        rawBody: overflowDeclaredBody,
        headers: buildSignedTraceHeaders(scope, overflowDeclaredBody, { clientIp: clientIpFor(3) }),
        mode: 'content-length',
      })
      expect(overflowDeclaredRes.status, 'declared 1025B overflow must return 413').toBe(413)
      expect(overflowDeclaredRes.json).toEqual({ error: 'payload_too_large' })

      const overflowChunkedKey = `trace-overflow-chunked-${stamp}`
      const overflowChunkedBody = buildMultibyteTraceBody(overflowChunkedKey, CONFIGURED_LIMIT_BYTES + 1)
      const overflowChunkedRes = await sendRawHttpPost(targetUrl, {
        rawBody: overflowChunkedBody,
        headers: buildSignedTraceHeaders(scope, overflowChunkedBody, { clientIp: clientIpFor(3) }),
        mode: 'chunked',
      })
      expect(overflowChunkedRes.status, 'chunked 1025B overflow must return 413').toBe(413)
      expect(overflowChunkedRes.json).toEqual({ error: 'payload_too_large' })

      // 4. Body cap precedes HMAC verification; valid-sized tampered/unsigned requests still return 401.
      const oversizedUnsignedKey = `trace-oversized-unsigned-${stamp}`
      const oversizedUnsignedBody = buildMultibyteTraceBody(oversizedUnsignedKey, CONFIGURED_LIMIT_BYTES * 2)
      for (const mode of ['content-length', 'chunked'] as const) {
        const res = await sendRawHttpPost(targetUrl, {
          rawBody: oversizedUnsignedBody,
          headers: { 'x-forwarded-for': clientIpFor(4) },
          mode,
        })
        expect(res.status, `oversized unsigned (${mode}) must return 413 before HMAC 401`).toBe(413)
        expect(res.json).toEqual({ error: 'payload_too_large' })
      }

      const tamperedKey = `trace-tampered-${stamp}`
      const tamperedBody = buildMultibyteTraceBody(tamperedKey)
      const tamperedRes = await sendRawHttpPost(targetUrl, {
        rawBody: tamperedBody,
        headers: buildSignedTraceHeaders(scope, tamperedBody, {
          clientIp: clientIpFor(5),
          tamperSignature: true,
        }),
        mode: 'content-length',
      })
      expect(tamperedRes.status, 'tampered HMAC must return 401').toBe(401)
      expect(tamperedRes.json).toEqual({ error: 'Trace ingest verification failed' })

      const unsignedSmallKey = `trace-unsigned-small-${stamp}`
      const unsignedSmallBody = buildMultibyteTraceBody(unsignedSmallKey)
      const unsignedSmallRes = await sendRawHttpPost(targetUrl, {
        rawBody: unsignedSmallBody,
        headers: {
          'x-forwarded-for': clientIpFor(5),
          [TRACE_INGEST_HEADERS.tenant]: scope.tenantId,
          [TRACE_INGEST_HEADERS.organization]: scope.organizationId,
        },
        mode: 'content-length',
      })
      expect(unsignedSmallRes.status, 'missing HMAC signature must return 401').toBe(401)
      expect(unsignedSmallRes.json).toEqual({ error: 'Trace ingest verification failed' })

      // 5. Real configured rate limiter precedes both body cap (413) and HMAC (401).
      const rateLimitedIp = clientIpFor(9)
      for (let attempt = 0; attempt < CONFIGURED_RATE_LIMIT_POINTS; attempt += 1) {
        const probeBody = buildMultibyteTraceBody(`trace-rl-probe-${attempt}-${stamp}`)
        const probeRes = await sendRawHttpPost(targetUrl, {
          rawBody: probeBody,
          headers: { 'x-forwarded-for': rateLimitedIp },
          mode: 'content-length',
        })
        expect(
          probeRes.status,
          `rate-limit budget probe ${attempt + 1}/${CONFIGURED_RATE_LIMIT_POINTS} should reach HMAC check (401)`,
        ).toBe(401)
      }

      const rateLimitedOversizedKey = `trace-rl-oversized-${stamp}`
      const rateLimitedOversizedBody = buildMultibyteTraceBody(
        rateLimitedOversizedKey,
        CONFIGURED_LIMIT_BYTES * 2,
      )
      for (const mode of ['content-length', 'chunked'] as const) {
        const throttledRes = await sendRawHttpPost(targetUrl, {
          rawBody: rateLimitedOversizedBody,
          headers: { 'x-forwarded-for': rateLimitedIp },
          mode,
        })
        expect(
          throttledRes.status,
          `exhausted limiter must return 429 before 413 body cap and 401 HMAC (${mode})`,
        ).toBe(429)
        expect(throttledRes.headers['x-ratelimit-limit']).toBe(String(CONFIGURED_RATE_LIMIT_POINTS))
        expect(throttledRes.headers['x-ratelimit-remaining']).toBe('0')
        expect(Number(throttledRes.headers['retry-after'])).toBeGreaterThan(0)
      }

      // 6. Assert DB persistence for accepted runs and total absence of rejected/oversized rows.
      await withClient(async (client) => {
        const rows = await client.query<{ id: string; external_run_id: string }>(
          `select id, external_run_id from agent_runs
           where tenant_id = $1 and organization_id = $2`,
          [tenantId, orgId],
        )
        expect(rows.rows).toHaveLength(2)
        expect(rows.rows).toEqual(
          expect.arrayContaining([
            { id: firstJson.runId, external_run_id: declaredRunKey },
            { id: chunkedJson.runId, external_run_id: chunkedRunKey },
          ]),
        )

        const rejectedKeys = [
          overflowDeclaredKey,
          overflowChunkedKey,
          oversizedUnsignedKey,
          tamperedKey,
          unsignedSmallKey,
          rateLimitedOversizedKey,
        ]
        const rejectedRows = await client.query<{ id: string }>(
          `select id from agent_runs
           where tenant_id = $1 and external_run_id = any($2::text[])`,
          [tenantId, rejectedKeys],
        )
        expect(rejectedRows.rows, 'rejected/oversized traces must never persist rows').toHaveLength(0)

        const spanCount = await client.query<{ count: string }>(
          `select count(*)::text as count from agent_spans
           where agent_run_id = $1`,
          [firstJson.runId],
        )
        expect(Number(spanCount.rows[0]?.count), 'idempotent replay must not duplicate spans').toBe(1)
      })
    } finally {
      try {
        if (orgId) {
          const runIds = await withClient(async (client) => {
            const rows = await client.query<{ id: string }>(
              'select id from agent_runs where tenant_id = $1 and organization_id = $2',
              [tenantId, orgId],
            )
            return rows.rows.map((row) => row.id)
          })
          if (runIds.length > 0) {
            await deleteAgentRunsWithTraceByIds(runIds)
            await withClient(async (client) => {
              await client.query(
                'delete from action_logs where tenant_id = $1 and resource_id = any($2::text[])',
                [tenantId, runIds],
              )
            })
          }
        }
      } finally {
        await deleteUserIfExists(request, superadminToken, operatorId)
        await deleteRoleIfExists(request, superadminToken, roleId)
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
    }
  })
})
