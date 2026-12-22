import { asValue, createContainer } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { register } from '../di'
import type { RecordLockService } from '../lib/recordLockService'

describe('record_locks DI registration', () => {
  test('resolves recordLockService without requiring a separate resolveRecordAccess binding', () => {
    const container = createContainer()
    container.register({
      em: asValue({}),
      moduleConfigService: asValue(null),
      actionLogService: asValue(null),
      rbacService: asValue(null),
    })

    register(container as unknown as AppContainer)

    const service = container.resolve<RecordLockService>('recordLockService')
    expect(service).toBeDefined()
    expect(typeof service.canReadTarget).toBe('function')
  })
})
