import { generateWebhookSecret, signWebhookPayload } from '@open-mercato/shared/lib/webhooks'
import { getResendChannelAdapter } from '../adapter'
import { mapResendDeliveryEvent } from '../webhook'

const secret = generateWebhookSecret()
const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

function signedRequest(event: Record<string, unknown>, options: { secret?: string; timestamp?: number } = {}) {
  const rawBody = JSON.stringify(event)
  const id = 'msg_test'
  const timestamp = options.timestamp ?? nowSeconds()
  return {
    rawBody,
    headers: {
      'svix-id': id,
      'svix-timestamp': String(timestamp),
      'svix-signature': signWebhookPayload(id, timestamp, rawBody, options.secret ?? secret),
    },
  }
}

const bounced = {
  type: 'email.bounced',
  created_at: '2026-12-17T10:00:00.000Z',
  data: {
    email_id: 'em_1',
    created_at: '2026-12-17T09:59:00.000Z',
    from: 'billing@example.com',
    to: ['nobody@example.com'],
    subject: 'Invoice 1',
    tags: { om_tenant_id: 'tenant-1', om_organization_id: 'org-1' },
    bounce: { type: 'Permanent', subType: 'General', message: 'Mailbox does not exist' },
  },
}

describe('Resend delivery webhooks', () => {
  const adapter = getResendChannelAdapter()
  const credentials = { apiKey: 'key', fromAddress: 'from@example.com', webhookSecret: secret }

  it('verifies a signed bounce and maps it to a delivery status update', async () => {
    const result = await adapter.verifyWebhook({ ...signedRequest(bounced), credentials, scope })

    expect(result.eventType).toBe('status_update')
    expect(result.deliveryStatus).toEqual({
      externalMessageId: 'em_1',
      status: 'bounced',
      providerEventType: 'email.bounced',
      reason: 'Permanent/General: Mailbox does not exist',
      occurredAt: '2026-12-17T10:00:00.000Z',
    })
  })

  it('accepts the Standard Webhooks header names too', async () => {
    const request = signedRequest(bounced)
    const headers = {
      'webhook-id': request.headers['svix-id'],
      'webhook-timestamp': request.headers['svix-timestamp'],
      'webhook-signature': request.headers['svix-signature'],
    }

    const result = await adapter.verifyWebhook({ rawBody: request.rawBody, headers, credentials, scope })

    expect(result.deliveryStatus?.status).toBe('bounced')
  })

  it('rejects a signature made with another secret', async () => {
    const request = signedRequest(bounced, { secret: generateWebhookSecret() })

    await expect(adapter.verifyWebhook({ ...request, credentials, scope })).rejects.toThrow('signature verification failed')
  })

  it('rejects a tampered body', async () => {
    const request = signedRequest(bounced)
    const tampered = request.rawBody.replace('em_1', 'em_2')

    await expect(adapter.verifyWebhook({ ...request, rawBody: tampered, credentials, scope })).rejects.toThrow(
      'signature verification failed',
    )
  })

  it('rejects a stale timestamp', async () => {
    const request = signedRequest(bounced, { timestamp: nowSeconds() - 60 * 60 })

    await expect(adapter.verifyWebhook({ ...request, credentials, scope })).rejects.toThrow('signature verification failed')
  })

  it('fails closed when the channel has no webhook secret', async () => {
    await expect(
      adapter.verifyWebhook({ ...signedRequest(bounced), credentials: { apiKey: 'key', fromAddress: 'from@example.com' }, scope }),
    ).rejects.toThrow('signing secret is not configured')
  })

  it('fails closed when the signature headers are missing', async () => {
    await expect(
      adapter.verifyWebhook({ rawBody: JSON.stringify(bounced), headers: {}, credentials, scope }),
    ).rejects.toThrow('missing its signature headers')
  })

  it('rejects an event tagged for another tenant so the route tries the next channel', async () => {
    await expect(
      adapter.verifyWebhook({ ...signedRequest(bounced), credentials, scope: { tenantId: 'tenant-2', organizationId: 'org-9' } }),
    ).rejects.toThrow('another tenant')
  })

  it('rejects an event tagged for another organization on an organization channel', async () => {
    await expect(
      adapter.verifyWebhook({ ...signedRequest(bounced), credentials, scope: { tenantId: 'tenant-1', organizationId: 'org-2' } }),
    ).rejects.toThrow('another organization')
  })

  it('lets a tenant-wide channel accept any organization of its tenant', async () => {
    const result = await adapter.verifyWebhook({
      ...signedRequest(bounced),
      credentials,
      scope: { tenantId: 'tenant-1', organizationId: 'tenant-1' },
    })

    expect(result.deliveryStatus?.externalMessageId).toBe('em_1')
  })

  it('acknowledges events that are not delivery outcomes without a status update', async () => {
    const opened = { type: 'email.opened', created_at: '2026-12-17T10:00:00.000Z', data: { email_id: 'em_1' } }

    const result = await adapter.verifyWebhook({ ...signedRequest(opened), credentials, scope })

    expect(result.eventType).toBe('other')
    expect(result.deliveryStatus).toBeUndefined()
  })
})

describe('mapResendDeliveryEvent', () => {
  it.each([
    ['email.delivered', 'delivered', null],
    ['email.complained', 'complained', null],
    ['email.delivery_delayed', 'delayed', null],
  ])('maps %s to %s', (type, status, reason) => {
    expect(mapResendDeliveryEvent({ type, created_at: '2026-12-17T10:00:00Z', data: { email_id: 'em_1' } })).toEqual({
      externalMessageId: 'em_1',
      status,
      providerEventType: type,
      reason,
      occurredAt: '2026-12-17T10:00:00.000Z',
    })
  })

  it('carries the failure reason of email.failed', () => {
    const update = mapResendDeliveryEvent({ type: 'email.failed', data: { email_id: 'em_1', failed: { reason: 'invalid_recipient' } } })

    expect(update).toEqual(expect.objectContaining({ status: 'failed', reason: 'invalid_recipient', occurredAt: null }))
  })

  it('reports a suppressed address as failed', () => {
    const update = mapResendDeliveryEvent({
      type: 'email.suppressed',
      data: { email_id: 'em_1', suppressed: { type: 'bounce', message: 'Previously bounced' } },
    })

    expect(update).toEqual(expect.objectContaining({ status: 'failed', reason: 'suppressed: bounce: Previously bounced' }))
  })

  it('ignores events without an email id', () => {
    expect(mapResendDeliveryEvent({ type: 'email.bounced', data: {} })).toBeNull()
  })
})
