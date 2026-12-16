import { asValue, createContainer } from 'awilix'
import { Readable } from 'node:stream'
import type { EntityManager } from '@mikro-orm/postgresql'
import { StorageDriverFactory } from '@open-mercato/core/modules/attachments/lib/drivers/driverFactory'
import { LocalStorageDriver } from '@open-mercato/core/modules/attachments/lib/drivers/localDriver'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { register } from '../di'
import { createDataExitPrivacyHandler } from '../lib/privacy'
import { createContainerPartStorage } from '../lib/runService'

jest.mock('../lib/privacy', () => ({
  createDataExitPrivacyHandler: jest.fn(() => ({})),
}))

const scope = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  organizationId: '00000000-0000-4000-8000-000000000002',
}
const sharedPartition = { code: 'data_exit', tenantId: null, organizationId: null, storageDriver: 'local' }

afterEach(() => {
  jest.restoreAllMocks()
})

function archiveContainer() {
  const stream = Readable.from(['archive'])
  jest.spyOn(LocalStorageDriver.prototype, 'readStream').mockResolvedValue(stream)
  const deleteStrict = jest.spyOn(LocalStorageDriver.prototype, 'deleteStrict').mockResolvedValue(undefined)
  const findOne = jest.fn((_entity: unknown, where: object) => {
    expect(where).toEqual({ code: 'data_exit', tenantId: null, organizationId: null })
    return Promise.resolve(sharedPartition)
  })
  const em = { findOne, fork: () => ({ findOne }) } as unknown as EntityManager
  const container = createContainer().register({
    em: asValue(em),
    storageDriverFactory: asValue(new StorageDriverFactory(em)),
  })

  return { container, deleteStrict, findOne, stream }
}

it('resolves the shared archive backend for part creation, download, and expiry', async () => {
  const { container, deleteStrict, findOne, stream } = archiveContainer()
  const storage = createContainerPartStorage(container)
  const pending = await storage.prepareUpload('run-1', scope, {
    seq: 1,
    fileName: 'part-0001.zip',
    filePath: '/unused',
    sizeBytes: 9,
    sha256: 'digest',
    entries: 1,
    oversize: false,
    attachmentIds: [],
  }, 'lease-1')

  expect(pending.storageKey).toMatch(`org_${scope.organizationId}/tenant_${scope.tenantId}/`)
  expect(await storage.open(scope, 'stored-key')).toBe(stream)
  await storage.remove(scope, 'stored-key')
  await storage.removePending(scope, pending.storageKey)

  expect(deleteStrict.mock.calls).toEqual([['data_exit', 'stored-key'], ['data_exit', pending.storageKey]])
  expect(findOne).toHaveBeenCalledTimes(5)
  await container.dispose()
})

it('gives privacy erasure the shared backend for sealed and pending parts', async () => {
  const { container, deleteStrict, findOne } = archiveContainer()
  register(container as unknown as AppContainer)
  container.resolve('dataExitPrivacyHandler')

  const partStorage = jest.mocked(createDataExitPrivacyHandler).mock.calls.at(-1)?.[1]?.partStorage
  expect(partStorage).toBeDefined()
  await partStorage?.remove(scope, 'sealed-key')
  await partStorage?.removePending?.(scope, 'pending-key')

  expect(deleteStrict.mock.calls).toEqual([['data_exit', 'sealed-key'], ['data_exit', 'pending-key']])
  expect(findOne).toHaveBeenCalledTimes(2)
  await container.dispose()
})
