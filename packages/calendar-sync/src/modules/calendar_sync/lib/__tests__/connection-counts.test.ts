import { createIntegrationLogService } from '@open-mercato/core/modules/integrations/lib/log-service'
import { readConnectionCounts } from '../connection-counts'

describe('connection list count query budget', () => {
  it.each([1, 100])('uses two aggregate statements for %i connections', async size => {
    const execute = jest.fn()
      .mockResolvedValueOnce([{ connection_id: '0', total: 3 }])
      .mockResolvedValueOnce([{ entity_id: '0', total: 2 }])
    const em = { getConnection: () => ({ execute }) } as never
    const connections = Array.from({ length: size }, (_, index) => ({
      id: String(index),
      organizationId: 'org',
      providerKey: 'fixture',
      lastFullSyncAt: new Date('2026-01-01T00:00:00.000Z'),
    }))
    const counts = await readConnectionCounts(em, createIntegrationLogService(em), 'tenant', connections)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(counts.privacy.get('0')).toBe(3)
    expect(counts.failures.get('0')).toBe(2)
    const [, params] = execute.mock.calls[1]
    expect(params.slice(1)).toEqual(['tenant', 'calendar_sync_connection', 'calendar_sync.inbound_event_failed'])
    expect(JSON.parse(params[0])[0]).toEqual({
      entityId: '0', organizationId: 'org', integrationId: 'channel_fixture', createdFrom: '2026-01-01T00:00:00.000Z',
    })
  })
})
