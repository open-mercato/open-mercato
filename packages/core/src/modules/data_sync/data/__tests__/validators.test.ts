/** @jest-environment node */
import { runSyncRequestSchema } from '../validators'

const base = {
  integrationId: 'sync_mixed',
  entityType: 'orders.backfill',
  direction: 'import' as const,
}

describe('runSyncRequestSchema', () => {
  it('leaves an omitted batch size absent so the adapter can answer', () => {
    expect(runSyncRequestSchema.parse(base).batchSize).toBeUndefined()
  })

  it('accepts explicit batch size values within bounds', () => {
    expect(runSyncRequestSchema.parse({ ...base, batchSize: 500 }).batchSize).toBe(500)
    expect(runSyncRequestSchema.safeParse({ ...base, batchSize: 0 }).success).toBe(false)
    expect(runSyncRequestSchema.safeParse({ ...base, batchSize: 1001 }).success).toBe(false)
  })

  it('accepts full sync flags, triggeredBy, and adapter parameters', () => {
    const body = { ...base, fullSync: true, triggeredBy: 'operator', parameters: { startId: '7' } }
    expect(runSyncRequestSchema.safeParse(body).success).toBe(true)
  })
})
