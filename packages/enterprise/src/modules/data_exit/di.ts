import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createPartStorage, type PartStorageDriver } from './lib/partStorage'
import { createDataExitPrivacyHandler } from './lib/privacy'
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
    dataExitSubjectService: asFunction(({ em }: { em: EntityManager }) =>
      createDataExitSubjectService({ container, em }),
    )
      .scoped()
      .proxy(),
  })
}

defineProcessDiRegistrar(register)
