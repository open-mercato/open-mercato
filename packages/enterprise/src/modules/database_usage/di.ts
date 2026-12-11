import { asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { createRetentionPolicyResolver } from './lib/retentionResolver'
import {
  createDatabaseUsageService,
  type DatabaseUsageCacheLike,
} from './lib/snapshotService'

export function register(container: AppContainer) {
  container.register({
    databaseUsageService: asFunction((cradle: {
      em: EntityManager
      cache?: DatabaseUsageCacheLike | null
      resolveRetentionPolicy: ReturnType<typeof createRetentionPolicyResolver>
    }) =>
      createDatabaseUsageService({
        em: cradle.em,
        cache: cradle.cache ?? null,
        resolveRetentionPolicy: cradle.resolveRetentionPolicy,
      }),
    )
      .scoped()
      .proxy()
      .inject((scope) => ({
        cache: scope.resolve<DatabaseUsageCacheLike>('cache', { allowUnregistered: true }) ?? null,
        resolveRetentionPolicy: createRetentionPolicyResolver({ container: scope }),
      })),
  })
}

defineProcessDiRegistrar(register)
