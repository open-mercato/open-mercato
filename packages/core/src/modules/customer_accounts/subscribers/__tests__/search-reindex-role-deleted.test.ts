import { databaseTenantInferred } from '@open-mercato/shared/lib/events/organization-scope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import handle, { metadata } from '../search-reindex-role-deleted'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

const emitEventMock = jest.fn(async () => undefined)

describe('customer_accounts search reindex role deleted subscriber', () => {
  const ctx = {
    resolve: jest.fn(() => ({ emitEvent: emitEventMock })),
    eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' },
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('registers metadata for customer_accounts.role.deleted', () => {
    expect(metadata).toEqual({
      event: 'customer_accounts.role.deleted',
      persistent: false,
      id: 'customer_accounts:query-index-reindex-role-deleted',
    })
  })

  it('emits query_index.delete_one event for valid payload', async () => {
    await handle({
      id: 'role-123',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(ctx.resolve).toHaveBeenCalledWith('eventBus')
    expect(emitEventMock).toHaveBeenCalledWith(
      'query_index.delete_one',
      {
        entityType: 'customer_accounts:customer_role',
        recordId: 'role-123',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
    )
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('skips event when role id is missing', async () => {
    await handle({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)

    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('skips event when tenantId is missing', async () => {
    await handle({
      id: 'role-123',
      organizationId: 'org-1',
    }, ctx)

    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('handles missing organizationId gracefully', async () => {
    await handle({
      id: 'role-123',
      tenantId: 'tenant-1',
      organizationId: null,
    }, {
      ...ctx,
      eventScope: { tenantId: 'tenant-1', organizationId: null },
    })

    expect(emitEventMock).toHaveBeenCalledWith(
      'query_index.delete_one',
      expect.objectContaining({
        organizationId: null,
      }),
      expect.objectContaining({
        organizationId: null,
      }),
    )
  })

  it('skips event when eventBus resolves to null', async () => {
    const nullBusCtx = {
      resolve: jest.fn(() => null as never),
      eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    }

    await expect(handle({
      id: 'role-123',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, nullBusCtx)).resolves.toBeUndefined()

    expect(emitEventMock).not.toHaveBeenCalled()
  })

  it('reports and handles eventBus resolution failure gracefully', async () => {
    const resolveError = new Error('Resolution failed')
    const failureCtx = {
      resolve: jest.fn(() => { throw resolveError }),
      eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    }

    await expect(handle({
      id: 'role-123',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, failureCtx)).resolves.toBeUndefined()

    expect(emitEventMock).not.toHaveBeenCalled()
    expect(reportTelemetryError).toHaveBeenCalledWith(resolveError, {
      module: 'customer_accounts',
      code: 'customer_accounts.role_search_reindex_event_bus_unavailable',
      attributes: { action: 'deleted' },
    })
  })

  it('reports and handles emitEvent rejection gracefully', async () => {
    const emitError = new Error('Emit failed')
    emitEventMock.mockRejectedValueOnce(emitError)

    await expect(handle({
      id: 'role-123',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, ctx)).resolves.toBeUndefined()

    expect(reportTelemetryError).toHaveBeenCalledWith(emitError, {
      module: 'customer_accounts',
      code: 'customer_accounts.role_search_reindex_emit_failed',
      attributes: { action: 'deleted' },
    })
  })

  it.each([
    ['missing eventScope', { eventScope: undefined }],
    ['mismatched tenant', { eventScope: { tenantId: 'tenant-2', organizationId: 'org-1' } }],
    ['mismatched organization', { eventScope: { tenantId: 'tenant-1', organizationId: 'org-2' } }],
    ['allowAllTenants', { eventScope: { tenantId: null, organizationId: null, allowAllTenants: true } }],
    ['databaseTenantInferred', { eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' }, ...databaseTenantInferred }],
  ])('refuses to forward trusted delete scope when ctx has %s', async (_label, extraCtx) => {
    await handle({
      id: 'role-123',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }, { ...ctx, ...extraCtx } as never)

    expect(emitEventMock).not.toHaveBeenCalled()
  })
})
