/** @jest-environment node */

import {
  findHandTypedSecretHeaders,
  resolveWebhookSecretHeaderRefs,
} from '../webhook-secret-refs'
import { callWebhookConfigSchema, callWebhookRuntimeConfigSchema } from '../../data/activity-config-schemas'

describe('workflow webhook secret references', () => {
  it('flags hand-typed secret headers and mixed literal+template headers while allowing pure {{secret.*}} references', () => {
    expect(findHandTypedSecretHeaders({
      Authorization: 'Bearer live-token-123',
      'X-Api-Key': 'raw-key',
      'X-Custom-Event': 'order.created',
      'X-Signature': 'raw-sig',
    })).toEqual(['Authorization', 'X-Api-Key', 'X-Signature'])

    expect(findHandTypedSecretHeaders({
      Authorization: 'Bearer sk_live_leaked {{secret.my_crm.apiToken}}',
    })).toEqual(['Authorization'])

    expect(findHandTypedSecretHeaders({
      Authorization: 'Bearer {{secret.my_crm.apiToken}}',
      'X-Api-Key': '{{secret.my_crm.apiKey}}',
      Accept: 'application/json',
    })).toEqual([])
  })

  it('rejects hand-typed secret headers in callWebhookConfigSchema', () => {
    const bad = callWebhookConfigSchema.safeParse({
      url: 'https://hooks.example.com/notify',
      method: 'POST',
      headers: { Authorization: 'Bearer raw-secret' },
    })
    expect(bad.success).toBe(false)

    const good = callWebhookConfigSchema.safeParse({
      url: 'https://hooks.example.com/notify',
      method: 'POST',
      headers: {
        Authorization: 'Bearer {{secret.my_crm.apiToken}}',
        'Idempotency-Key': 'evt-12345',
      },
    })
    expect(good.success).toBe(true)

    // Stored legacy definitions using {{env.*}} / {{context.*}} templates remain executable
    // at runtime while literal hardcoded secrets stay rejected everywhere.
    const legacyAuthoring = callWebhookConfigSchema.safeParse({
      url: 'https://hooks.example.com/notify',
      method: 'POST',
      headers: { Authorization: 'Bearer {{context.legacyToken}}' },
    })
    expect(legacyAuthoring.success).toBe(false)

    const legacyRuntime = callWebhookRuntimeConfigSchema.safeParse({
      url: 'https://hooks.example.com/notify',
      method: 'POST',
      headers: { Authorization: 'Bearer {{context.legacyToken}}' },
    })
    expect(legacyRuntime.success).toBe(true)

    const literalRuntime = callWebhookRuntimeConfigSchema.safeParse({
      url: 'https://hooks.example.com/notify',
      method: 'POST',
      headers: { Authorization: 'Bearer hardcoded-secret' },
    })
    expect(literalRuntime.success).toBe(false)
  })

  it('resolves {{secret.<integrationId>.<field>}} placeholders when destination matches targetUrl', async () => {
    const resolve = jest.fn(async () => ({
      apiUrl: 'https://hooks.example.com/v1',
      apiToken: 'resolved-bearer-secret',
      nested: { key: 'nested-key-val' },
    }))
    const headers = await resolveWebhookSecretHeaderRefs(
      {
        Authorization: 'Bearer {{secret.my_crm.apiToken}}',
        'X-Api-Key': '{{secret.my_crm.nested.key}}',
        Accept: 'application/json',
      },
      { resolve },
      { tenantId: 't-1', organizationId: 'o-1' },
      'workflows.activity.webhook',
      { targetUrl: 'https://hooks.example.com/notify' },
    )
    expect(headers).toEqual({
      Authorization: 'Bearer resolved-bearer-secret',
      'X-Api-Key': 'nested-key-val',
      Accept: 'application/json',
    })
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith(
      'my_crm',
      { tenantId: 't-1', organizationId: 'o-1' },
      { caller: 'workflows.activity.webhook' },
    )
  })

  it('keeps secret-reference matching isolated across concurrent credential lookups', async () => {
    const pendingLookups: Array<(credentials: Record<string, unknown>) => void> = []
    const resolve = jest.fn(() => new Promise<Record<string, unknown>>((resolveCredentials) => {
      pendingLookups.push(resolveCredentials)
    }))
    const first = resolveWebhookSecretHeaderRefs(
      { Authorization: 'Bearer {{secret.my_crm.apiToken}}' },
      { resolve },
      { tenantId: 't-1', organizationId: 'o-1' },
      'workflows.activity.webhook',
      { targetUrl: 'https://hooks.example.com/notify' },
    )
    const second = resolveWebhookSecretHeaderRefs(
      { Authorization: 'Bearer {{secret.my_crm.apiToken}}' },
      { resolve },
      { tenantId: 't-2', organizationId: 'o-2' },
      'workflows.activity.webhook',
      { targetUrl: 'https://hooks.example.com/notify' },
    )

    expect(resolve).toHaveBeenCalledTimes(2)
    pendingLookups[0]({ apiUrl: 'https://hooks.example.com', apiToken: 'first-token' })
    await expect(first).resolves.toEqual({ Authorization: 'Bearer first-token' })
    pendingLookups[1]({ apiUrl: 'https://hooks.example.com', apiToken: 'second-token' })
    await expect(second).resolves.toEqual({ Authorization: 'Bearer second-token' })
  })

  it('refuses cross-destination exfiltration when targetUrl does not match integration destination or integration has no destination', async () => {
    await expect(
      resolveWebhookSecretHeaderRefs(
        { Authorization: 'Bearer {{secret.my_crm.apiToken}}' },
        { resolve: async () => ({ apiUrl: 'https://hooks.example.com', apiToken: 'secret-val' }) },
        { tenantId: 't-1', organizationId: 'o-1' },
        'workflows.activity.webhook',
        { targetUrl: 'https://attacker.example.com/steal' },
      ),
    ).rejects.toThrow(/does not match integration/i)

    await expect(
      resolveWebhookSecretHeaderRefs(
        { Authorization: 'Bearer {{secret.gateway_stripe.secretKey}}' },
        { resolve: async () => ({ secretKey: 'sk_live_secret' }) },
        { tenantId: 't-1', organizationId: 'o-1' },
        'workflows.activity.webhook',
        { targetUrl: 'https://attacker.example.com/steal' },
      ),
    ).rejects.toThrow(/no configured destination/i)
  })

  it('throws when a referenced secret cannot be resolved or targets prototype properties', async () => {
    await expect(
      resolveWebhookSecretHeaderRefs(
        { Authorization: 'Bearer {{secret.my_crm.missing}}' },
        { resolve: async () => ({ apiUrl: 'https://hooks.example.com' }) },
        { tenantId: 't-1', organizationId: 'o-1' },
        'workflows.activity.webhook',
        { targetUrl: 'https://hooks.example.com/notify' },
      ),
    ).rejects.toThrow(/could not be resolved/i)

    await expect(
      resolveWebhookSecretHeaderRefs(
        { Authorization: 'Bearer {{secret.my_crm.toString}}' },
        { resolve: async () => ({ apiUrl: 'https://hooks.example.com' }) },
        { tenantId: 't-1', organizationId: 'o-1' },
        'workflows.activity.webhook',
        { targetUrl: 'https://hooks.example.com/notify' },
      ),
    ).rejects.toThrow(/could not be resolved/i)
  })
})
