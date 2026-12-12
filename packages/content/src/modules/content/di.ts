import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import type { HeaderGetter } from '@open-mercato/shared/lib/hostname'
import { classifyPublicLegalHost } from './lib/publicTenantScope'
import { createLegalDocumentService } from './lib/service'

export function register(container: AppContainer): void {
  container.register({
    publicLegalHostResolver: asScopedService((scope) => {
      const em = scope.resolve<EntityManager>('em')
      return (headers: HeaderGetter) => classifyPublicLegalHost({ headers, em, container: scope })
    }),
    legalDocumentService: asScopedService((activeContainer) =>
      asFunction((cradle: { em: EntityManager }) =>
        createLegalDocumentService(cradle.em, activeContainer),
      )
        .scoped()
        .proxy()
        .resolve(activeContainer),
    ),
  })
}

defineProcessDiRegistrar(register)

export default { register }
