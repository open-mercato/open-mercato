import { asValue } from 'awilix'
import type { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { updateWebSearchSettingsCommand } from '../../../../../commands/webSearch'

export const FIXTURE_ORG = '22222222-2222-4222-8222-222222222222'

export type Serializer = { tail: Promise<void> }

type ConfigKey = Pick<ModuleConfig, 'moduleId' | 'name' | 'tenantId'>

/**
 * An in-memory `em` for `createModuleConfigService`: reads, and transactions
 * serialized like the per-key advisory lock, so concurrent saves run one after
 * another and a row is only stored when its transaction flushes.
 */
export function makeModuleConfigTestEm(rows: ModuleConfig[], flush: () => Promise<void>, serializer: Serializer) {
  const matches = (row: ModuleConfig, query: ConfigKey) =>
    row.moduleId === query.moduleId && row.name === query.name && row.tenantId === query.tenantId
  const em = {
    fork: () => em,
    getRepository: () => ({
      findOne: async (query: ConfigKey) => rows.find((row) => matches(row, query)) ?? null,
      create: (fields: Omit<ModuleConfig, 'id'>) => ({ id: 'config-fixture', ...fields }),
    }),
    findOne: async (_entity: unknown, query: ConfigKey) => rows.find((row) => matches(row, query)) ?? null,
    getConnection: () => ({ execute: async () => [{ id: FIXTURE_ORG, ancestorIds: [] }] }),
    find: async () => [{ id: FIXTURE_ORG, parentId: null, isActive: true }],
    create: (_entity: unknown, fields: Omit<ModuleConfig, 'id'>) => ({ id: 'config-fixture', ...fields }),
    persist: (row: ModuleConfig) => {
      if (!rows.includes(row)) rows.push(row)
    },
    flush,
    execute: async () => [],
    transactional: async <T,>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const previous = serializer.tail
      let release!: () => void
      serializer.tail = new Promise<void>((resolve) => {
        release = resolve
      })
      await previous
      const staged: ModuleConfig[] = []
      const tx = {
        ...em,
        persist: (row: ModuleConfig) => {
          staged.push(row)
        },
        flush: async () => {
          await flush()
          for (const row of staged.splice(0)) if (!rows.includes(row)) rows.push(row)
        },
      }
      try {
        return await work(tx)
      } finally {
        release()
      }
    },
  }
  return em
}

/** A tenant-wide admin and a command bus that runs the web-search command in place. */
export function registerWebSearchCommandDoubles(container: AppContainer): void {
  container.register({
    rbacService: asValue({
      resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
    }),
    commandBus: asValue({
      execute: async (_id: string, options: { input: unknown; ctx: unknown }) => ({
        result: await updateWebSearchSettingsCommand.execute(options.input as never, options.ctx as never),
      }),
    }),
  })
}
