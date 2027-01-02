import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  buildWebhookHeaders,
  generateMessageId,
  generateWebhookSecret,
} from '@open-mercato/shared/lib/webhooks'

export const integrationMeta = { dependsOnModules: ['integrations', 'channel_resend'] }

const WEBHOOK_PATH = '/api/communication_channels/webhook/resend'
const CREDENTIALS_PATH = '/api/integrations/channel_resend/credentials'

type WebhookBody = { received?: boolean; queued?: boolean; kind?: string; error?: string }

/**
 * TC-CHANNEL-RESEND-WEBHOOK-001 — Resend delivery webhooks are verified with the signing
 * secret saved through the integrations API (#13025).
 *
 * Covers the runtime wiring that unit tests mock: the real route, DI container and encrypted
 * credentials of a shared channel (`user_id = NULL`).
 *
 * 1. Signed `email.bounced` (`svix-*` headers) and `email.delivered` (`webhook-*` headers)
 *    return 202 and are queued as a delivery status.
 * 2. Signed `email.opened` returns 202 and is not queued.
 * 3. An unsigned request, a signature made with another secret, a stale timestamp and an event
 *    tagged with another tenant all return 401.
 *
 * Runs in a throwaway organization, so it never overwrites real Resend credentials. No request
 * leaves the app: the channel is a relabelled test-seed stub and nothing is sent through it.
 */
test.describe('TC-CHANNEL-RESEND-WEBHOOK-001: Resend delivery webhook verification', () => {
  test('accepts signed delivery events and refuses requests it cannot verify', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'superadmin')
    test.skip(
      !(await isChannelSeedingAvailable(request, token)),
      'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot connect a channel.',
    )

    const { tenantId } = getTokenContext(token)
    const stamp = randomUUID()
    const webhookSecret = generateWebhookSecret()
    let organizationId: string | null = null
    let channelId: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, token, {
        name: `QA Resend webhook ${stamp}`,
        tenantId,
      })
      const scope = { token, selectedOrgId: organizationId }

      const saved = await apiRequestWithSelectedOrg(request, 'PUT', CREDENTIALS_PATH, {
        ...scope,
        data: {
          credentials: { apiKey: `re_fixture_${stamp}`, fromAddress: 'no-reply@example.com', webhookSecret },
        },
      })
      expect(saved.status(), `PUT ${CREDENTIALS_PATH} should return 200`).toBe(200)

      const connected = await apiRequestWithSelectedOrg(request, 'POST', '/api/communication_channels/test-seed', {
        ...scope,
        data: {
          action: 'connect-channel',
          displayName: `QA Resend webhook ${stamp}`,
          shared: true,
          labelAsProviderKey: 'resend',
        },
      })
      expect(connected.status(), 'connect-channel should return 201').toBe(201)
      channelId = (await readJsonSafe<{ channelId?: string }>(connected))?.channelId ?? null
      expect(channelId, 'connect-channel should return a channelId').toBeTruthy()

      const ownTags = { om_tenant_id: tenantId, om_organization_id: organizationId }
      const buildEvent = (type: string, tags: Record<string, string> = ownTags): string =>
        JSON.stringify({
          type,
          created_at: new Date().toISOString(),
          data: {
            email_id: randomUUID(),
            tags,
            ...(type === 'email.bounced' ? { bounce: { type: 'Permanent', message: 'Mailbox does not exist' } } : {}),
          },
        })
      const sign = (body: string, options: { secret?: string; ageSeconds?: number } = {}): Record<string, string> => ({
        ...buildWebhookHeaders(
          generateMessageId(),
          Math.floor(Date.now() / 1000) - (options.ageSeconds ?? 0),
          body,
          options.secret ?? webhookSecret,
        ),
      })
      const toSvixHeaders = (headers: Record<string, string>): Record<string, string> =>
        Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.replace('webhook-', 'svix-'), value]))

      // The provider holds no session, so events go out from a cookie jar that never saw a login.
      await withCredentialIsolatedRequest(async (provider) => {
        const deliver = (body: string, headers: Record<string, string>) =>
          provider.post(WEBHOOK_PATH, { headers: { 'Content-Type': 'application/json', ...headers }, data: body })

        const bounced = buildEvent('email.bounced')
        const bouncedResponse = await deliver(bounced, toSvixHeaders(sign(bounced)))
        expect(bouncedResponse.status(), 'svix-signed email.bounced').toBe(202)
        expect(await readJsonSafe<WebhookBody>(bouncedResponse)).toEqual({
          received: true,
          queued: true,
          kind: 'delivery_status',
        })

        const delivered = buildEvent('email.delivered')
        const deliveredResponse = await deliver(delivered, sign(delivered))
        expect(deliveredResponse.status(), 'webhook-signed email.delivered').toBe(202)
        expect(await readJsonSafe<WebhookBody>(deliveredResponse)).toEqual({
          received: true,
          queued: true,
          kind: 'delivery_status',
        })

        const opened = buildEvent('email.opened')
        const openedResponse = await deliver(opened, toSvixHeaders(sign(opened)))
        expect(openedResponse.status(), 'signed email.opened').toBe(202)
        expect(await readJsonSafe<WebhookBody>(openedResponse)).toMatchObject({ received: true, queued: false })

        const foreign = buildEvent('email.bounced', { om_tenant_id: randomUUID() })
        const refused: Array<{ name: string; body: string; headers: Record<string, string> }> = [
          { name: 'unsigned request', body: bounced, headers: {} },
          {
            name: 'signature made with another secret',
            body: bounced,
            headers: toSvixHeaders(sign(bounced, { secret: generateWebhookSecret() })),
          },
          {
            name: 'stale timestamp',
            body: bounced,
            headers: toSvixHeaders(sign(bounced, { ageSeconds: WEBHOOK_SIGNATURE_TOLERANCE_SECONDS * 2 })),
          },
          { name: 'event tagged with another tenant', body: foreign, headers: toSvixHeaders(sign(foreign)) },
        ]
        for (const { name, body, headers } of refused) {
          const response = await deliver(body, headers)
          expect(response.status(), name).toBe(401)
          expect(await readJsonSafe<WebhookBody>(response), name).toEqual({ error: 'verification_failed' })
        }
      })
    } finally {
      if (organizationId) {
        const scope = { token, selectedOrgId: organizationId }
        if (channelId) {
          const removed = await apiRequestWithSelectedOrg(
            request,
            'DELETE',
            `/api/communication_channels/admin/channels/${encodeURIComponent(channelId)}`,
            scope,
          ).catch(() => undefined)
          expect.soft(removed?.status(), 'shared channel should be deleted').toBe(204)
        }
        await apiRequestWithSelectedOrg(request, 'PUT', CREDENTIALS_PATH, {
          ...scope,
          data: { credentials: {} },
        }).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, token, organizationId)
    }
  })
})
