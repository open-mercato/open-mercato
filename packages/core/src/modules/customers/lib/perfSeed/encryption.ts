import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  createRowEncryptor as createSharedRowEncryptor,
  customFieldColumnForKind,
  customFieldColumnForValue,
  resolvePerfEncryptionService,
  type CustomFieldDefIndex,
  type CustomFieldDefInfo,
  type CustomFieldDraft,
  type CustomFieldValueColumn,
  type RowEncryptor,
  type SeedScope,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { loadScopedCustomFieldDefs } from '@open-mercato/core/modules/entities/lib/scoped-field-defs'

export {
  customFieldColumnForKind,
  customFieldColumnForValue,
  resolvePerfEncryptionService,
  type CustomFieldDefIndex,
  type CustomFieldDefInfo,
  type CustomFieldValueColumn,
  type RowEncryptor,
}

export type RowEncryptorOptions = {
  service: TenantDataEncryptionService | null
  em?: EntityManager
  scope: SeedScope
  schema?: TableSchemaInfo | null
  tableColumns?: Map<string, Set<string>> | null
  customFieldDefs?: CustomFieldDefIndex
  customFieldRowId: (draft: CustomFieldDraft) => string
  createdAt: Date
}

export async function loadCustomFieldDefIndex(
  em: EntityManager,
  scope: SeedScope,
  entityIds: readonly string[],
): Promise<CustomFieldDefIndex> {
  const index: CustomFieldDefIndex = new Map()
  for (const entityId of entityIds) {
    const definitions = await loadScopedCustomFieldDefs(em, {
      entityId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    const byKey = new Map<string, CustomFieldDefInfo>()
    for (const [key, definition] of definitions) {
      const config = definition.configJson as Record<string, unknown> | null | undefined
      byKey.set(key, { kind: String(definition.kind ?? 'text'), encrypted: Boolean(config?.encrypted) })
    }
    index.set(entityId, byKey)
  }
  return index
}

export function createRowEncryptor(options: RowEncryptorOptions): RowEncryptor {
  return createSharedRowEncryptor({
    service: options.service,
    em: options.em,
    scope: options.scope,
    schema: options.schema,
    tableColumns: options.tableColumns,
    customFields: {
      definitions: options.customFieldDefs,
      loadDefinitions: options.customFieldDefs === undefined && options.em
        ? (entityIds) => loadCustomFieldDefIndex(options.em!, options.scope, entityIds)
        : undefined,
      rowId: options.customFieldRowId,
      createdAt: options.createdAt,
      encryptValue: async ({ draft, tenantId, service, dekCache }) => {
        if (isTenantDataEncryptionEnabled() && !service) {
          throw new Error(
            '[internal] perfSeed: tenant data encryption is enabled but TenantDataEncryptionService is unavailable',
          )
        }
        return encryptCustomFieldValue(draft.value, tenantId, service, dekCache, {
          entityId: draft.entityId,
          fieldKey: draft.fieldKey,
        })
      },
    },
  })
}
