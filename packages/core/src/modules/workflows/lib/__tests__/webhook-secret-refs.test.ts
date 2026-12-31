/** @jest-environment node */

import {
  findHandTypedSecretHeaders,
  resolveWebhookSecretHeaderRefs,
} from '../webhook-secret-refs'
import { callWebhookConfigSchema } from '../../data/activity-config-schemas'

describe('workflow webhook secret references', () => {
  it('flags hand-typed secret headers while allowing {{secret.*}} references and non-secret headers', () => {
    expect(findHandTypedSecretHeaders({
      Authorization: 'Bearer live-token-123',
      'X-Api-Key': 'raw-key',
      'X-Custom-Event': 'order.created',
    })).toEqual(['Authorization', 'X-Api-Key'])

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
      headers: { Authorization: 'Bearer {{secret.my_crm.apiToken}}' },
    })
    expect(good.success).toBe(true)
  })

  it('resolves {{secret.<integrationId>.<field>}} placeholders at send time', async () => {
    const resolve = jest.fn(async () => ({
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

  it('throws when a referenced secret cannot be resolved', async () => {
    await expect(
      resolveWebhookSecretHeaderRefs(
        { Authorization: 'Bearer {{secret.my_crm.missing}}' },
        { resolve: async () => ({}) },
        { tenantId: 't-1', organizationId: 'o-1' },
        'workflows.activity.webhook',
      ),
    ).rejects.toThrow(/could not be resolved/i)
  })
})
