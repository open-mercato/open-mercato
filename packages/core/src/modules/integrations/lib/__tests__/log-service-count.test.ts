import { createIntegrationLogService } from '../log-service'
import { IntegrationLog } from '../../data/entities'

describe('integrationLogService.count', () => {
  it('scopes count by tenant, organization, scopeEntityId, code, and createdFrom', async () => {
    const count = jest.fn(async () => 7)
    const em = { count } as never
    const service = createIntegrationLogService(em)
    const createdFrom = new Date('2026-12-01T00:00:00.000Z')

    const total = await service.count(
      {
        scopeEntityType: 'calendar_sync_connection',
        scopeEntityId: 'conn-1',
        code: 'calendar_sync.inbound_event_failed',
        createdFrom,
      },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )

    expect(total).toBe(7)
    expect(count).toHaveBeenCalledWith(IntegrationLog, {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      scopeEntityType: 'calendar_sync_connection',
      scopeEntityId: 'conn-1',
      code: 'calendar_sync.inbound_event_failed',
      createdAt: { $gte: createdFrom },
    })
  })
})
