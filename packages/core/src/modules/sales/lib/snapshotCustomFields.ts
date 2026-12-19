import type { EntityManager } from '@mikro-orm/postgresql'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'

type ScopedRecord = { id: string; tenantId: string; organizationId: string }

export async function loadSnapshotCustomFields(
  em: EntityManager,
  entityId: string,
  records: ScopedRecord[],
): Promise<Record<string, Record<string, unknown>>> {
  if (!records.length) return {}
  return loadCustomFieldValues({
    em,
    entityId,
    recordIds: records.map((record) => record.id),
    tenantIdByRecord: Object.fromEntries(records.map((record) => [record.id, record.tenantId ?? null])),
    organizationIdByRecord: Object.fromEntries(records.map((record) => [record.id, record.organizationId ?? null])),
  })
}
