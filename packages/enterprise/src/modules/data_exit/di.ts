import { asFunction, type AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createPartStorage, type PartStorageDriver } from './lib/partStorage'
import { createDataExitPrivacyHandler } from './lib/privacy'
import { DATA_EXIT_SUBJECT_SERVICE_DI_KEY, DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY } from '../../lib/data-exit-subject-contract'
import { createDataExitSubjectErasureDelegate } from './lib/subjectErasureDelegate'
import { createDataExitSubjectService } from './lib/subjectService'
import { DATA_EXIT_STORAGE_PARTITION } from './lib/constants'
import { DataExitError } from './lib/tableJsonExporter'

type StorageFactory = {
  resolveForPartition(
    partitionCode: string,
    scope?: { tenantId: string; organizationId: string },
  ): Promise<PartStorageDriver>
}

export function register(container: AppContainer) {
  container.register({
    dataExitPrivacyHandler: asFunction(
      (cradle: { em: EntityManager; storageDriverFactory?: StorageFactory }) => {
        const factory = cradle.storageDriverFactory
        const partStorage = factory
          ? createPartStorage({
              async resolveDriver(scope) {
                const storageScope = scope.organizationId
                  ? { tenantId: scope.tenantId, organizationId: scope.organizationId }
                  : undefined
                const driver = await factory.resolveForPartition(DATA_EXIT_STORAGE_PARTITION, storageScope)
                if (!driver) throw new DataExitError('storage_unavailable')
                return driver
              },
            })
          : undefined
        return createDataExitPrivacyHandler(cradle.em, { partStorage })
      },
    )
      .scoped()
      .proxy(),
    [DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY]: asScopedService((scopedContainer) =>
      createDataExitSubjectErasureDelegate({
        container: scopedContainer as unknown as AwilixContainer,
        em: scopedContainer.resolve('em') as EntityManager,
      }),
    ),
    [DATA_EXIT_SUBJECT_SERVICE_DI_KEY]: asScopedService((scopedContainer) =>
      createDataExitSubjectService({
        container: scopedContainer as unknown as AwilixContainer,
        em: scopedContainer.resolve('em') as EntityManager,
      }),
    ),
  })
}

defineProcessDiRegistrar(register)
