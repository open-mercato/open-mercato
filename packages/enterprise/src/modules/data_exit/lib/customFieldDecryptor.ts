import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import { createVisibleDefinitionScopeClause } from '@open-mercato/core/modules/entities/lib/definition-scope-where'
import { TenantDataEncryptionError } from '@open-mercato/shared/lib/encryption/aes'
import {
  decryptCustomEntityDocument,
  isCustomEntityDocumentCiphertext,
  type CustomEntityDocumentField,
} from '@open-mercato/shared/lib/encryption/customEntityDoc'
import { decryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { DataExitError, type RowDecryptor } from './tableJsonExporter'

const CUSTOM_FIELD_VALUE = 'entities:custom_field_value'
const CUSTOM_ENTITY_STORAGE = 'entities:custom_entity_storage'
const DEFINITION_CACHE_LIMIT = 128

function definitionPrecedence(definition: CustomFieldDef): number {
  return (definition.isActive && definition.deletedAt == null ? 4 : 0)
    + (definition.organizationId ? 2 : 0)
    + (definition.tenantId ? 1 : 0)
}

function hasEncryptedDocumentField(value: unknown): boolean {
  return Array.isArray(value) ? value.some(isCustomEntityDocumentCiphertext) : isCustomEntityDocumentCiphertext(value)
}

export function createCustomFieldDecryptor(
  em: EntityManager,
  service: TenantDataEncryptionService,
): RowDecryptor {
  const keys = new Map<string | null, string | null>()
  const definitions = new Map<string, Map<string, CustomEntityDocumentField>>()
  const loadDefinitions = async (entityId: string, tenantId: string, organizationId: string | null) => {
    const cacheKey = JSON.stringify([entityId, tenantId, organizationId])
    const cached = definitions.get(cacheKey)
    if (cached) return cached
    const scope = { tenantId, organizationId }
    const rows = await findWithDecryption(em, CustomFieldDef, {
      entityId,
      ...createVisibleDefinitionScopeClause(scope),
    }, { orderBy: { updatedAt: 'desc', id: 'asc' }, disableIdentityMap: true }, scope)
    const candidates = new Map<string, CustomFieldDef>()
    for (const definition of rows) {
      const current = candidates.get(definition.key)
      if (!current || definitionPrecedence(definition) > definitionPrecedence(current)) {
        candidates.set(definition.key, definition)
      }
    }
    const fields = new Map(Array.from(candidates, ([key, definition]) => [
      key,
      { key, kind: definition.kind, encrypted: true },
    ]))
    if (definitions.size >= DEFINITION_CACHE_LIMIT) {
      const oldest = definitions.keys().next()
      if (!oldest.done) definitions.delete(oldest.value)
    }
    definitions.set(cacheKey, fields)
    return fields
  }

  return async (entityId, row, scope) => {
    const { tenantId } = scope
    const organizationId = row.organization_id === null ? null : scope.organizationId
    try {
      if (entityId === CUSTOM_FIELD_VALUE && typeof row.entity_id === 'string' && typeof row.field_key === 'string') {
        const columns = ['value_text', 'value_multiline'].filter((column) => isCustomEntityDocumentCiphertext(row[column]))
        if (!columns.length) return row
        const fields = await loadDefinitions(row.entity_id, tenantId, organizationId)
        const field = fields.get(row.field_key)
        if (!field) return row
        const decrypted = { ...row }
        for (const column of columns) {
          decrypted[column] = await decryptCustomFieldValue(row[column], tenantId, service, keys, { kind: field.kind })
        }
        return decrypted
      }
      if (entityId === CUSTOM_ENTITY_STORAGE && typeof row.entity_type === 'string'
        && row.doc && typeof row.doc === 'object' && !Array.isArray(row.doc)) {
        const doc = row.doc as Record<string, unknown>
        const encryptedFields = Object.entries(doc).filter(([, value]) => hasEncryptedDocumentField(value))
        if (!encryptedFields.length) return row
        const fields = await loadDefinitions(row.entity_type, tenantId, organizationId)
        const applicable = encryptedFields.flatMap(([key]) => {
          const field = fields.get(key.replace(/^cf[:_]/, ''))
          return field ? [field] : []
        })
        return { ...row, doc: await decryptCustomEntityDocument(doc, applicable, tenantId, service, keys) }
      }
      return row
    } catch (error) {
      if (error instanceof TenantDataEncryptionError) throw new DataExitError('encryption_key_unavailable')
      throw error
    }
  }
}
