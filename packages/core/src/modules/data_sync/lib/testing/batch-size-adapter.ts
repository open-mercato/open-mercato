import { registerIntegration } from '@open-mercato/shared/modules/integrations/types'
import type { DataSyncAdapter } from '../adapter'
import { registerDataSyncAdapter } from '../adapter-registry'

export const BATCH_SIZE_FIXTURE_ID = 'test_data_sync_batch_size'
export const BATCH_SIZE_FIXTURE_TITLE = 'Test data sync batch size'
export const BATCH_SIZE_FIXTURE_ENTITY = 'fixture.records'

export const RETRY_CURSOR_FIXTURE_ID = 'test_data_sync_retry_cursor'
export const RETRY_STATE_FIXTURE_ID = 'test_data_sync_retry_state'

const adapter: DataSyncAdapter = {
  providerKey: BATCH_SIZE_FIXTURE_ID,
  direction: 'import',
  supportedEntities: [BATCH_SIZE_FIXTURE_ENTITY],
  defaultBatchSize: (entityType) => entityType === BATCH_SIZE_FIXTURE_ENTITY ? 500 : undefined,
  persistsSharedCursor: () => false,
  async getMapping({ entityType }) {
    return { entityType, fields: [], matchStrategy: 'externalId' }
  },
  async *streamImport({ batchSize }) {
    yield { items: [], cursor: `batch-size:${batchSize}`, hasMore: false, batchIndex: 0 }
  },
}

export function registerBatchSizeFixture(): void {
  registerIntegration({
    id: BATCH_SIZE_FIXTURE_ID,
    title: BATCH_SIZE_FIXTURE_TITLE,
    category: 'data_sync',
    hub: 'data_sync',
    providerKey: adapter.providerKey,
    defaultState: { isEnabled: true },
    credentials: { fields: [] },
  })
  registerDataSyncAdapter(adapter)
}

export function registerRetryFixtures(): void {
  for (const providerKey of [RETRY_CURSOR_FIXTURE_ID, RETRY_STATE_FIXTURE_ID]) {
    registerDataSyncAdapter({
      providerKey,
      direction: 'import',
      supportedEntities: ['catalog.product', 'catalog.category', 'sales.order', 'sales.shipment'],
      getMapping: adapter.getMapping,
      async *streamImport() {},
    })
  }
}
