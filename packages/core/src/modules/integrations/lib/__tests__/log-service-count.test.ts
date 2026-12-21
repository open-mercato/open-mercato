import { createIntegrationLogService } from '../log-service'

describe('integrationLogService.countErrorsByEntity', () => {
  const filter = { tenantId: 'tenant-1', scopeEntityType: 'calendar_sync_connection', code: 'calendar_sync.inbound_event_failed' }

  it('counts failures for one entity with the requested cutoff', async () => {
    const count = jest.fn(async () => 7)
    const service = createIntegrationLogService({ count } as never)
    const createdFrom = new Date('2026-12-01T00:00:00Z')
    const total = await service.count({
      scopeEntityId: 'conn-1', scopeEntityType: filter.scopeEntityType, code: filter.code, level: 'error', createdFrom,
    }, { tenantId: filter.tenantId, organizationId: 'org-1' })
    expect(total).toBe(7)
    expect(count).toHaveBeenCalledWith(expect.anything(), {
      ...filter, organizationId: 'org-1', level: 'error', scopeEntityId: 'conn-1', createdAt: { $gte: createdFrom },
    })
  })

  it('scopes one grouped query by tenant and each target organization, integration and start date', async () => {
    const execute = jest.fn(async () => [{ entity_id: 'conn-1', total: 7 }, { entity_id: 'conn-2', total: 2 }])
    const service = createIntegrationLogService({ getConnection: () => ({ execute }) } as never)
    const targets = [
      { organizationId: 'org-1', integrationId: 'provider-1', entityId: 'conn-1', createdFrom: new Date('2026-12-01T00:00:00Z') },
      { organizationId: 'org-2', integrationId: 'provider-2', entityId: 'conn-2', createdFrom: null },
    ]
    expect(await service.countErrorsByEntity(filter, targets)).toEqual(new Map([['conn-1', 7], ['conn-2', 2]]))
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('logs.organization_id = targets."organizationId"'),
      [JSON.stringify(targets), filter.tenantId, filter.scopeEntityType, filter.code],
    )
  })

  it('skips the database when no entities are visible', async () => {
    const service = createIntegrationLogService({} as never)
    expect(await service.countErrorsByEntity(filter, [])).toEqual(new Map())
  })
})
