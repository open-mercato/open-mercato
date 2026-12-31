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
import {
  deleteIntegrationCredentialsInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createDiscordSigner,
  freshTimestamp,
  INTERACTIONS_PATH,
  staleTimestamp,
} from './helpers/discordSignature'

export const integrationMeta = {
  description: 'Discord interactions signed request body-limit HTTP coverage (issue #8362)',
  dependsOnModules: ['communication_channels', 'channel_discord', 'integrations'],
}

/**
 * TC-CHANNEL-DISCORD-017: Signed Discord interactions body-limit HTTP hardening.
 * Source: https://github.com/open-mercato/open-mercato/issues/8362 (follow-up from #8361)
 *
 * Exercises `POST /api/channel_discord/interactions` over real HTTP against an
 * isolated production app configured with `OM_WEBHOOK_MAX_BODY_BYTES=1024`,
 * a fresh scoped organization/operator, API-saved encrypted Ed25519 credentials,
 * and a disposable Discord channel row (no external Discord REST traffic):
 *
 *  1. Valid signed Discord PING returns synchronous 200 PONG (`{ type: 1 }`).
 *  2. Signature header screening precedes the body cap: absent, malformed, and
 *     stale signature headers with a 2048-byte body all return 401, never 413.
 *  3. Exact 1024-byte multibyte UTF-8 signed PING succeeds with 200 PONG for
 *     both declared `Content-Length: 1024` and live `Transfer-Encoding: chunked`
 *     requests split mid-UTF-8 character.
 *  4. 1025-byte multibyte overflow is rejected with 413 `payload_too_large` for
 *     both declared `Content-Length: 1025` and live `Transfer-Encoding: chunked`
 *     requests with no `Content-Length`.
 *  5. Cryptographic rejection stays fail-closed for valid-sized requests signed
 *     with an unrelated Ed25519 key or tampered after signing (401).
 */

const CONFIGURED_LIMIT_BYTES = 1024
const unavailable = isolatedAppInstanceUnavailableReason()

type RawHttpResponse = {
  status: number
  headers: http.IncomingHttpHeaders
  text: string
  json: unknown
}

function buildMultibytePingBody(applicationId: string, exactBytes?: number): string {
  const base = JSON.stringify({
    type: 1,
    id: `ping-${randomUUID()}`,
    application_id: applicationId,
    note: '€€-multibyte',
  })
  if (exactBytes === undefined) return base
  const baseBytes = Buffer.byteLength(base, 'utf8')
  if (baseBytes > exactBytes) {
    throw new Error(`[internal] Base Discord PING payload (${baseBytes}B) already exceeds ${exactBytes}B`)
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
      // A server returning 413 mid-stream may close the socket while the client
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

test.describe('TC-CHANNEL-DISCORD-017: signed interactions body-limit HTTP hardening', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        OM_WEBHOOK_MAX_BODY_BYTES: String(CONFIGURED_LIMIT_BYTES),
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('enforces header precedence, exact/overflow multibyte caps, live chunked bounds, and Ed25519 verification', async ({
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)

    let orgId: string | null = null
    let roleId: string | null = null
    let operatorId: string | null = null
    let channelId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Discord Body Limit ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_discord_8362_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['integrations.credentials.manage'],
        organizations: [orgId],
      })

      const operatorEmail = `qa-discord-8362-${stamp}@acme.com`
      const operatorPassword = `Qa8362!${stamp}`
      operatorId = await createUserFixture(request, superadminToken, {
        email: operatorEmail,
        password: operatorPassword,
        organizationId: orgId,
        roles: [roleId],
        name: 'QA Discord 8362 Operator',
      })
      const operatorToken = await getAuthToken(request, operatorEmail, operatorPassword)

      const signer = createDiscordSigner()
      const unrelatedSigner = createDiscordSigner()
      const applicationId = `qa-discord-app-${stamp}`

      // Persist disposable Ed25519 credentials through the real credentials API (no external Discord REST).
      const saveCredsResponse = await request.put(`${app.baseUrl}/api/integrations/channel_discord/credentials`, {
        headers: {
          Authorization: `Bearer ${operatorToken}`,
          'Content-Type': 'application/json',
          Cookie: `om_selected_org=${orgId}`,
        },
        data: {
          credentials: {
            botToken: `disposable-test-bot-token-${stamp}`,
            applicationId,
            publicKey: signer.publicKeyHex,
          },
        },
      })
      expect(saveCredsResponse.status(), await saveCredsResponse.text()).toBe(200)
      expect(await readJsonSafe(saveCredsResponse)).toEqual({ ok: true })

      const credentialRowId = await withClient(async (client) => {
        const result = await client.query<{ id: string }>(
          `select id from integration_credentials
           where integration_id = 'channel_discord'
             and tenant_id = $1
             and organization_id = $2
             and user_id is null
             and deleted_at is null
           order by updated_at desc
           limit 1`,
          [tenantId, orgId],
        )
        return result.rows[0]?.id ?? null
      })
      expect(credentialRowId, 'API-saved Discord credential row should exist in disposable DB').toBeTruthy()

      channelId = randomUUID()
      await withClient(async (client) => {
        await client.query(
          `insert into communication_channels
             (id, provider_key, channel_type, display_name, credentials_ref, is_active,
              user_id, is_primary, visibility, status, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'discord', 'discord', $2, $3, true, null, false, 'shared', 'connected', $4, $5, now(), now())`,
          [channelId, `QA Discord Body Limit ${stamp}`, credentialRowId, tenantId, orgId],
        )
      })

      const targetUrl = `${app.baseUrl}${INTERACTIONS_PATH}`

      // 1. Valid signed Discord PING returns synchronous 200 PONG.
      const baselineBody = buildMultibytePingBody(applicationId)
      const baselineTs = freshTimestamp()
      const baselineRes = await sendRawHttpPost(targetUrl, {
        rawBody: baselineBody,
        headers: {
          'x-signature-timestamp': baselineTs,
          'x-signature-ed25519': signer.sign(baselineTs, baselineBody),
        },
        mode: 'content-length',
      })
      expect(baselineRes.status, baselineRes.text).toBe(200)
      expect(baselineRes.json).toEqual({ type: 1 })

      // 2. Signature header screening precedes the body cap even on oversized 2048-byte bodies.
      const oversizedScreenBody = buildMultibytePingBody(applicationId, CONFIGURED_LIMIT_BYTES * 2)
      const screenTs = freshTimestamp()

      const missingSigRes = await sendRawHttpPost(targetUrl, {
        rawBody: oversizedScreenBody,
        headers: { 'x-signature-timestamp': screenTs },
        mode: 'content-length',
      })
      expect(missingSigRes.status, 'missing signature must return 401 before 413 body cap').toBe(401)
      expect(missingSigRes.json).toEqual({ error: 'invalid_signature' })

      const malformedSigRes = await sendRawHttpPost(targetUrl, {
        rawBody: oversizedScreenBody,
        headers: {
          'x-signature-timestamp': screenTs,
          'x-signature-ed25519': 'not-a-valid-ed25519-hex-signature',
        },
        mode: 'content-length',
      })
      expect(malformedSigRes.status, 'malformed signature must return 401 before 413 body cap').toBe(401)
      expect(malformedSigRes.json).toEqual({ error: 'invalid_signature' })

      const staleTs = staleTimestamp()
      const staleDeclaredRes = await sendRawHttpPost(targetUrl, {
        rawBody: oversizedScreenBody,
        headers: {
          'x-signature-timestamp': staleTs,
          'x-signature-ed25519': signer.sign(staleTs, oversizedScreenBody),
        },
        mode: 'content-length',
      })
      expect(staleDeclaredRes.status, 'stale timestamp must return 401 before 413 body cap').toBe(401)
      expect(staleDeclaredRes.json).toEqual({ error: 'stale_timestamp' })

      const staleChunkedRes = await sendRawHttpPost(targetUrl, {
        rawBody: oversizedScreenBody,
        headers: {
          'x-signature-timestamp': staleTs,
          'x-signature-ed25519': signer.sign(staleTs, oversizedScreenBody),
        },
        mode: 'chunked',
      })
      expect(staleChunkedRes.status, 'stale chunked request must return 401 before 413 body cap').toBe(401)
      expect(staleChunkedRes.json).toEqual({ error: 'stale_timestamp' })

      // 3. Exact 1024-byte multibyte boundary succeeds via both declared Content-Length and live chunked transfer.
      const exactBody = buildMultibytePingBody(applicationId, CONFIGURED_LIMIT_BYTES)
      for (const mode of ['content-length', 'chunked'] as const) {
        const ts = freshTimestamp()
        const res = await sendRawHttpPost(targetUrl, {
          rawBody: exactBody,
          headers: {
            'x-signature-timestamp': ts,
            'x-signature-ed25519': signer.sign(ts, exactBody),
          },
          mode,
        })
        expect(res.status, `exact ${CONFIGURED_LIMIT_BYTES}B multibyte PING (${mode}) should return 200: ${res.text}`).toBe(200)
        expect(res.json).toEqual({ type: 1 })
      }

      // 4. 1025-byte multibyte overflow returns 413 via both declared Content-Length and live chunked transfer.
      const overflowBody = buildMultibytePingBody(applicationId, CONFIGURED_LIMIT_BYTES + 1)
      for (const mode of ['content-length', 'chunked'] as const) {
        const ts = freshTimestamp()
        const res = await sendRawHttpPost(targetUrl, {
          rawBody: overflowBody,
          headers: {
            'x-signature-timestamp': ts,
            'x-signature-ed25519': signer.sign(ts, overflowBody),
          },
          mode,
        })
        expect(res.status, `overflow ${CONFIGURED_LIMIT_BYTES + 1}B multibyte PING (${mode}) should return 413`).toBe(413)
        expect(res.json).toEqual({ error: 'payload_too_large' })
      }

      // 5. Cryptographic verification stays fail-closed for valid-sized payloads.
      const wrongKeyTs = freshTimestamp()
      const wrongKeyRes = await sendRawHttpPost(targetUrl, {
        rawBody: exactBody,
        headers: {
          'x-signature-timestamp': wrongKeyTs,
          'x-signature-ed25519': unrelatedSigner.sign(wrongKeyTs, exactBody),
        },
        mode: 'content-length',
      })
      expect(wrongKeyRes.status, 'signature from unrelated Ed25519 key must be rejected').toBe(401)
      expect(wrongKeyRes.json).toEqual({ error: 'invalid_signature' })

      const tamperedTs = freshTimestamp()
      const tamperedBody = exactBody.replace('multibyte', 'tampered!')
      expect(Buffer.byteLength(tamperedBody, 'utf8')).toBe(CONFIGURED_LIMIT_BYTES)
      const tamperedRes = await sendRawHttpPost(targetUrl, {
        rawBody: tamperedBody,
        headers: {
          'x-signature-timestamp': tamperedTs,
          'x-signature-ed25519': signer.sign(tamperedTs, exactBody),
        },
        mode: 'content-length',
      })
      expect(tamperedRes.status, 'body altered after signing must be rejected').toBe(401)
      expect(tamperedRes.json).toEqual({ error: 'invalid_signature' })
    } finally {
      try {
        if (channelId) {
          await withClient(async (client) => {
            await client.query(
              'delete from communication_channels where id = $1 and tenant_id = $2',
              [channelId, tenantId],
            )
          })
        }
      } finally {
        try {
          if (orgId) {
            await deleteIntegrationCredentialsInDb(orgId)
          }
        } finally {
          try {
            if (orgId) {
              await withClient(async (client) => {
                await client.query(
                  'delete from encryption_maps where tenant_id = $1 and organization_id = $2',
                  [tenantId, orgId],
                )
              })
            }
          } finally {
            await deleteUserIfExists(request, superadminToken, operatorId)
            await deleteRoleIfExists(request, superadminToken, roleId)
            await deleteOrganizationIfExists(request, superadminToken, orgId)
          }
        }
      }
    }
  })
})
