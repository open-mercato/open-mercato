import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test } from '@playwright/test'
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
} from './helpers/discordSignature'

export const integrationMeta = {
  description: 'Discord interactions rate-limit bucket isolation when proxy depth is unset (issue #14664)',
  dependsOnModules: ['communication_channels', 'channel_discord', 'integrations'],
}

/**
 * TC-CHANNEL-DISCORD-018: Discord interactions shared-bucket isolation at default proxy depth.
 * Source: https://github.com/open-mercato/open-mercato/issues/14664
 *
 * Exercises `POST /api/channel_discord/interactions` over real HTTP against an
 * isolated production app with rate limiting enabled and `RATE_LIMIT_TRUST_PROXY_DEPTH`
 * unset (default 0), a fresh scoped organization/operator, API-saved encrypted Ed25519
 * credentials, and a disposable Discord channel row (no external Discord REST traffic):
 *
 *  1. Send 125 unsigned requests (body `{}` with no signature headers and rotating
 *     spoofed `X-Forwarded-For` values): first 120 answer 401, last 5 answer 429.
 *  2. Send a validly Ed25519-signed PING: must answer 200 `{ type: 1 }`, never 429.
 *  3. Send one more unsigned request and one wrong-key signed request: both answer 429
 *     while a subsequent validly signed PING still answers 200 `{ type: 1 }`.
 */

const unavailable = isolatedAppInstanceUnavailableReason()

test.describe('TC-CHANNEL-DISCORD-018: interactions shared-bucket isolation at default proxy depth', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        RATE_LIMIT_ENABLED: 'true',
        OM_RATE_LIMIT_PROVIDER: '',
        RATE_LIMIT_STRATEGY: 'memory',
        RATE_LIMIT_KEY_PREFIX: `rl_discord_14664_${randomUUID().slice(0, 8)}`,
        RATE_LIMIT_TRUST_PROXY_DEPTH: '',
        OM_TEST_MODE: '1',
        OM_TEST_RATE_LIMIT_MODE: 'enabled',
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('keeps valid signed PING answering 200 after 125 unsigned requests exhaust the unverified bucket', async ({
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    const anonRequest = await playwrightRequest.newContext()

    let orgId: string | null = null
    let roleId: string | null = null
    let operatorId: string | null = null
    let channelId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Discord Rate Limit ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa_discord_14664_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['integrations.credentials.manage'],
        organizations: [orgId],
      })

      const operatorEmail = `qa-discord-14664-${stamp}@acme.com`
      const operatorPassword = `Qa14664!${stamp}`
      operatorId = await createUserFixture(request, superadminToken, {
        email: operatorEmail,
        password: operatorPassword,
        organizationId: orgId,
        roles: [roleId],
        name: 'QA Discord 14664 Operator',
      })
      const operatorToken = await getAuthToken(request, operatorEmail, operatorPassword)

      const signer = createDiscordSigner()
      const wrongSigner = createDiscordSigner()
      const applicationId = `qa-discord-rl-${stamp}`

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
          [channelId, `QA Discord Rate Limit ${stamp}`, credentialRowId, tenantId, orgId],
        )
      })

      const targetUrl = `${app.baseUrl}${INTERACTIONS_PATH}`

      // 1. Send 125 unsigned requests with rotating spoofed X-Forwarded-For values.
      for (let attempt = 0; attempt < 125; attempt += 1) {
        const res = await anonRequest.post(targetUrl, {
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `198.51.100.${(attempt % 200) + 1}`,
          },
          data: '{}',
        })
        if (attempt < 120) {
          expect(res.status(), `unsigned request ${attempt + 1} should return 401`).toBe(401)
        } else {
          expect(res.status(), `unsigned request ${attempt + 1} should hit unverified bucket 429`).toBe(429)
          expect(res.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
          expect(res.headers()['x-ratelimit-limit']).toBe('120')
          expect(res.headers()['x-ratelimit-remaining']).toBe('0')
        }
      }

      // 2. Valid signed PING must still return 200 { type: 1 } even with the unverified bucket exhausted.
      const validPingBody = JSON.stringify({
        type: 1,
        id: `ping-${randomUUID()}`,
        application_id: applicationId,
      })
      const validTs = freshTimestamp()
      const validRes = await anonRequest.post(targetUrl, {
        headers: {
          'Content-Type': 'application/json',
          'x-signature-timestamp': validTs,
          'x-signature-ed25519': signer.sign(validTs, validPingBody),
        },
        data: validPingBody,
      })
      expect(validRes.status(), await validRes.text()).toBe(200)
      expect(await readJsonSafe(validRes)).toEqual({ type: 1 })

      // 3. Another unsigned request and a forged signed request both remain throttled (429).
      const extraUnsignedRes = await anonRequest.post(targetUrl, {
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.77',
        },
        data: '{}',
      })
      expect(extraUnsignedRes.status(), 'subsequent unsigned request must remain 429').toBe(429)

      const forgedTs = freshTimestamp()
      const forgedRes = await anonRequest.post(targetUrl, {
        headers: {
          'Content-Type': 'application/json',
          'x-signature-timestamp': forgedTs,
          'x-signature-ed25519': wrongSigner.sign(forgedTs, validPingBody),
        },
        data: validPingBody,
      })
      expect(forgedRes.status(), 'forged signed request while unverified bucket is full must return 429').toBe(429)

      // 4. Another valid signed PING still succeeds (verified calls refund admission tokens).
      const secondPingBody = JSON.stringify({
        type: 1,
        id: `ping-${randomUUID()}`,
        application_id: applicationId,
      })
      const secondTs = freshTimestamp()
      const secondValidRes = await anonRequest.post(targetUrl, {
        headers: {
          'Content-Type': 'application/json',
          'x-signature-timestamp': secondTs,
          'x-signature-ed25519': signer.sign(secondTs, secondPingBody),
        },
        data: secondPingBody,
      })
      expect(secondValidRes.status(), await secondValidRes.text()).toBe(200)
      expect(await readJsonSafe(secondValidRes)).toEqual({ type: 1 })
    } finally {
      await anonRequest.dispose()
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
