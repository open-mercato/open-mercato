import { asFunction, type AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { DATA_EXIT_SUBJECT_SERVICE_DI_KEY } from '../../lib/data-exit-subject-contract'
import { createDataExitPrivacyHandler } from './lib/privacy'
import { createDataExitSubjectService } from './lib/subjectService'

export function register(container: AppContainer) {
  container.register({
    dataExitPrivacyHandler: asFunction(({ em }: { em: EntityManager }) =>
      createDataExitPrivacyHandler(em),
    )
      .scoped()
      .proxy(),
    [DATA_EXIT_SUBJECT_SERVICE_DI_KEY]: asScopedService((scopedContainer) =>
      createDataExitSubjectService({
        container: scopedContainer as unknown as AwilixContainer,
        em: scopedContainer.resolve('em') as EntityManager,
      }),
    ),
  })
}

defineProcessDiRegistrar(register)
