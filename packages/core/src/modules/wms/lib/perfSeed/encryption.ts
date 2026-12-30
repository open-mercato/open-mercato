import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  createRowEncryptor,
  resolvePerfEncryptionService,
  type RowEncryptor,
  type SeedScope,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { WMS_ENTITY_ID_BY_TABLE, WMS_STATIC_JSONB_COLUMNS, type SqlRow, type WmsSeedTable } from './types'

export { resolvePerfEncryptionService, type RowEncryptor }

export type WmsRowEncryptor = {
  encryptTableRows: (table: WmsSeedTable, rows: SqlRow[]) => Promise<SqlRow[]>
  droppedColumns: () => string[]
}

export function createWmsRowEncryptor(input: {
  service: TenantDataEncryptionService | null
  em?: EntityManager
  scope: SeedScope
  schema?: TableSchemaInfo | null
}): WmsRowEncryptor {
  const encryptor = createRowEncryptor({
    service: input.service,
    em: input.em,
    scope: input.scope,
    schema: input.schema,
    fallbackJsonbColumns: WMS_STATIC_JSONB_COLUMNS,
  })

  return {
    encryptTableRows: (table: WmsSeedTable, rows: SqlRow[]) =>
      encryptor.encryptRows(WMS_ENTITY_ID_BY_TABLE[table], table, rows),
    droppedColumns: () => encryptor.droppedColumns(),
  }
}

export function resolveWmsEncryptionService(
  container: Pick<AppContainer, 'hasRegistration' | 'resolve'>,
  em: EntityManager,
): TenantDataEncryptionService | null {
  return resolvePerfEncryptionService(container, em)
}
