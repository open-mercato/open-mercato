import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupRun,
  createExportOrganization,
  createRun,
  createScopedUser,
  readRunArchive,
  removeFixtures,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'webhooks'],
}

function readEntityJsonl(entries: Map<string, Buffer>, moduleId: string, entityName: string): Array<Record<string, unknown>> {
  const pattern = new RegExp(`^modules/${moduleId}/${entityName}(?:\\.\\d+)?\\.jsonl$`)
  return [...entries]
    .filter(([name]) => pattern.test(name))
    .flatMap(([, data]) => data.toString('utf8').trim().split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/**
 * TC-DATAEXIT-13933-webhook-secrets (issue #13933).
 *
 * Verifies that Data Exit archives exclude webhook destination URLs, custom
 * headers, strategy config, signing secrets (current and rotated previous),
 * and delivery target_url / response_body / response_headers / error_message
 * in both encrypted and plain export modes, while preserving non-sensitive
 * webhook and delivery metadata.
 */
for (const mode of ['encrypted', 'plain'] as const) {
  test(`TC-DATAEXIT-13933: data exit ${mode} archive omits secret-gated webhook and delivery fields`, async ({ request }) => {
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
    const superToken = await getAuthToken(request, 'superadmin')
    const organization = await createExportOrganization(request, superToken)
    const cleanup: Array<() => Promise<unknown>> = [organization.remove]

    const fixtureId = randomUUID().replaceAll('-', '')
    const urlSecret = `url-token-${fixtureId}`
    const headerAuthSecret = `auth-bearer-${fixtureId}`
    const headerApiKeySecret = `api-key-${fixtureId}`
    const strategySecret = `strategy-token-${fixtureId}`
    const deliveryTargetSecret = `delivery-url-${fixtureId}`
    const responseBodySecret = `response-body-${fixtureId}`
    const responseCookieSecret = `response-cookie-${fixtureId}`
    const errorMessageSecret = `error-msg-${fixtureId}`
    const webhookName = `QA Data Exit Webhook ${fixtureId}`
    const webhookDescription = `Non-sensitive webhook metadata ${fixtureId}`
    const deliveryMessageId = `msg_${fixtureId}`

    try {
      const managerToken = await createScopedUser(
        request,
        superToken,
        organization,
        ['webhooks.view', 'webhooks.manage', 'webhooks.secrets'],
        cleanup,
      )
      const exporterToken = await createScopedUser(
        request,
        superToken,
        organization,
        ['data_exit.view', 'data_exit.export_organization', 'data_exit.download', 'webhooks.view'],
        cleanup,
      )

      const createWebhookRes = await apiRequest(request, 'POST', '/api/webhooks', {
        token: managerToken,
        data: {
          name: webhookName,
          description: webhookDescription,
          url: `https://hooks.example.com/events?token=${urlSecret}`,
          subscribedEvents: ['catalog.product.created'],
          httpMethod: 'POST',
          customHeaders: {
            Authorization: `Bearer ${headerAuthSecret}`,
            'X-Api-Key': headerApiKeySecret,
          },
          deliveryStrategy: 'http',
          strategyConfig: {
            bearerToken: strategySecret,
          },
        },
      })
      expect(createWebhookRes.status()).toBe(201)
      const createdWebhook = await readJsonSafe<{ id?: string; secret?: string }>(createWebhookRes)
      const webhookId = expectId(createdWebhook?.id, 'Expected created webhook ID')
      const initialSigningSecret = createdWebhook?.secret ?? ''
      expect(initialSigningSecret.startsWith('whsec_')).toBe(true)
      cleanup.unshift(() => withClient((client) => client.query('delete from webhooks where id = $1', [webhookId])))

      // Rotate once so both `secret` and `previous_secret` hold live non-null values
      const rotateRes = await apiRequest(request, 'POST', `/api/webhooks/${webhookId}/rotate-secret`, {
        token: managerToken,
        data: {},
      })
      expect(rotateRes.status()).toBe(200)
      const rotatedWebhook = await readJsonSafe<{ secret?: string }>(rotateRes)
      const rotatedSigningSecret = rotatedWebhook?.secret ?? ''
      expect(rotatedSigningSecret.startsWith('whsec_')).toBe(true)
      expect(rotatedSigningSecret).not.toBe(initialSigningSecret)

      const deliveryId = randomUUID()
      await withClient((client) =>
        client.query(
          `insert into webhook_deliveries
             (id, webhook_id, event_type, message_id, payload, status, response_status,
              response_body, response_headers, error_message, attempt_number, max_attempts,
              duration_ms, target_url, enqueued_at, last_attempt_at, organization_id, tenant_id,
              created_at, updated_at)
           values
             ($1, $2, 'catalog.product.created', $3, $4::jsonb, 'failed', 502,
              $5, $6::jsonb, $7, 2, 5,
              310, $8, now(), now(), $9, $10,
              now(), now())`,
          [
            deliveryId,
            webhookId,
            deliveryMessageId,
            JSON.stringify({ orderRef: `ord-${fixtureId}` }),
            `Upstream error echoing Bearer ${responseBodySecret}`,
            JSON.stringify({ 'set-cookie': `sid=${responseCookieSecret}`, 'x-trace': 'trace-1' }),
            `POST https://hooks.example.com/events?token=${errorMessageSecret} failed`,
            `https://hooks.example.com/events?token=${deliveryTargetSecret}`,
            organization.id,
            organization.tenantId,
          ],
        ),
      )
      cleanup.unshift(() => withClient((client) => client.query('delete from webhook_deliveries where id = $1', [deliveryId])))

      // Step 1: Confirm the webhooks API hides these fields for the role without webhooks.secrets
      const webhookDetailRes = await apiRequest(request, 'GET', `/api/webhooks/${webhookId}`, { token: exporterToken })
      expect(webhookDetailRes.status()).toBe(200)
      const webhookDetail = await readJsonSafe<Record<string, unknown>>(webhookDetailRes)
      expect(webhookDetail?.url).toBe('about:blank')
      expect(webhookDetail?.strategyConfig).toBeNull()
      const webhookDetailRaw = JSON.stringify(webhookDetail)
      expect(webhookDetailRaw).not.toContain(urlSecret)
      expect(webhookDetailRaw).not.toContain(headerAuthSecret)
      expect(webhookDetailRaw).not.toContain(headerApiKeySecret)
      expect(webhookDetailRaw).not.toContain(strategySecret)
      expect(webhookDetailRaw).not.toContain(initialSigningSecret)
      expect(webhookDetailRaw).not.toContain(rotatedSigningSecret)

      const deliveryDetailRes = await apiRequest(request, 'GET', `/api/webhooks/deliveries/${deliveryId}`, { token: exporterToken })
      expect(deliveryDetailRes.status()).toBe(200)
      const deliveryDetail = await readJsonSafe<Record<string, unknown>>(deliveryDetailRes)
      expect(deliveryDetail?.targetUrl).toBe('about:blank')
      expect(deliveryDetail?.responseBody).toBeNull()
      expect(deliveryDetail?.responseHeaders).toBeNull()
      expect(deliveryDetail?.errorMessage).toBeNull()

      const secrets = [
        urlSecret,
        headerAuthSecret,
        headerApiKeySecret,
        strategySecret,
        initialSigningSecret,
        rotatedSigningSecret,
        deliveryTargetSecret,
        responseBodySecret,
        responseCookieSecret,
        errorMessageSecret,
      ]

      // Step 2: Export as the scoped exporter role in encrypted mode, or superadmin in plain mode
      const actorToken = mode === 'encrypted' ? exporterToken : superToken
      const created = await createRun(request, actorToken, {
        organizationId: organization.id,
        mode,
        includeFiles: false,
        moduleIds: ['webhooks'],
      })
      const runId = created.body?.runId
      if (runId) cleanup.unshift(() => cleanupRun(request, superToken, runId))
      expect(created.status).toBe(202)
      if (!runId) throw new Error('[internal] Expected a data exit run ID')

      const entries = await readRunArchive(request, actorToken, runId)

      const manifestBuf = entries.get('manifest.json')
      expect(manifestBuf).toBeDefined()
      const manifest = JSON.parse(manifestBuf!.toString('utf8')) as {
        omittedColumns?: Record<string, string[]>
      }
      expect(manifest.omittedColumns?.['webhooks:webhook_entity']).toEqual(
        expect.arrayContaining(['secret', 'previous_secret', 'url', 'custom_headers', 'strategy_config']),
      )
      expect(manifest.omittedColumns?.['webhooks:webhook_delivery_entity']).toEqual(
        expect.arrayContaining(['target_url', 'response_body', 'response_headers', 'error_message']),
      )

      const webhookRows = readEntityJsonl(entries, 'webhooks', 'webhook_entity')
      const exportedWebhook = webhookRows.find((row) => row.id === webhookId)
      expect(exportedWebhook).toBeDefined()
      expect(exportedWebhook).toMatchObject({
        id: webhookId,
        name: webhookName,
        description: webhookDescription,
        subscribed_events: ['catalog.product.created'],
        http_method: 'POST',
        is_active: true,
        delivery_strategy: 'http',
        organization_id: organization.id,
      })
      for (const denied of ['url', 'secret', 'previous_secret', 'custom_headers', 'strategy_config']) {
        expect(exportedWebhook).not.toHaveProperty(denied)
      }

      const deliveryRows = readEntityJsonl(entries, 'webhooks', 'webhook_delivery_entity')
      const exportedDelivery = deliveryRows.find((row) => row.id === deliveryId)
      expect(exportedDelivery).toBeDefined()
      expect(exportedDelivery).toMatchObject({
        id: deliveryId,
        webhook_id: webhookId,
        event_type: 'catalog.product.created',
        message_id: deliveryMessageId,
        payload: { orderRef: `ord-${fixtureId}` },
        status: 'failed',
        response_status: 502,
        attempt_number: 2,
        max_attempts: 5,
        duration_ms: 310,
        organization_id: organization.id,
      })
      for (const denied of ['target_url', 'response_body', 'response_headers', 'error_message']) {
        expect(exportedDelivery).not.toHaveProperty(denied)
      }

      for (const [entryName, bytes] of entries) {
        const text = bytes.toString('utf8')
        for (const secret of secrets) {
          expect(text, `Secret leaked in archive entry ${entryName} (mode=${mode})`).not.toContain(secret)
        }
      }
    } finally {
      await removeFixtures(cleanup)
    }
  })
}
