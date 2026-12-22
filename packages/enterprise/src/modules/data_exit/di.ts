import { asFunction, type AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createPartStorage, resolveArchiveStorageDriver, type ArchiveStorageFactory } from './lib/partStorage'
import { createDataExitPrivacyHandler } from './lib/privacy'
import { DATA_EXIT_SUBJECT_SERVICE_DI_KEY, DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY } from '../../lib/data-exit-subject-contract'
import { createDataExitSubjectErasureDelegate } from './lib/subjectErasureDelegate'
import { createDataExitSubjectService } from './lib/subjectService'

export function register(container: AppContainer) {
  container.register({
    dataExitPrivacyHandler: asFunction(
      (cradle: { em: EntityManager; storageDriverFactory?: ArchiveStorageFactory }) => {
        const factory = cradle.storageDriverFactory
        const partStorage = factory
          ? createPartStorage({ resolveDriver: () => resolveArchiveStorageDriver(factory) })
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
