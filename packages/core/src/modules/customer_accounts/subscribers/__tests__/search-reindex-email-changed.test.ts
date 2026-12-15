/** @jest-environment node */
import handle, { metadata } from '../search-reindex-email-changed'

describe('customer_accounts search-reindex-email-changed subscriber', () => {
  it('subscribes to customer_accounts.user.email_changed', () => {
    expect(metadata).toEqual({
      event: 'customer_accounts.user.email_changed',
      persistent: false,
      id: 'customer_accounts:query-index-reindex-email-changed',
    })
  })

  it('emits query_index.upsert_one for the updated customer_user record', async () => {
    const emitEvent = jest.fn(async () => undefined)
    await handle(
      { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      { resolve: () => ({ emitEvent }) as never },
    )

    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.upsert_one',
      {
        entityType: 'customer_accounts:customer_user',
        recordId: 'user-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        crudAction: 'updated',
        coverageBaseDelta: 0,
      },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
    )
  })
})
