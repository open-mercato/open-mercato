import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { getEntityFields } from '@open-mercato/shared/lib/encryption/entityFields'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { isSystemEntitySelectable } from '@open-mercato/shared/lib/entities/system-entities'
import { EncryptionManager } from '../../../components/EncryptionManager'

function loadEntityFieldsById(): Record<string, string[]> {
  const allEntityIds = getEntityIds(false)
  const fieldsById: Record<string, string[]> = {}
  for (const moduleEntities of Object.values(allEntityIds)) {
    for (const [entitySlug, entityId] of Object.entries(moduleEntities ?? {})) {
      if (typeof entityId !== 'string' || !isSystemEntitySelectable(entityId)) continue
      const fields = getEntityFields(entitySlug)
      if (!fields) continue
      const seen = new Set<string>()
      const columns: string[] = []
      for (const raw of Object.values(fields)) {
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim()
        if (!trimmed || seen.has(trimmed)) continue
        seen.add(trimmed)
        columns.push(trimmed)
      }
      if (columns.length > 0) {
        fieldsById[entityId] = columns
      }
    }
  }
  return fieldsById
}

export default function EncryptionSettingsPage() {
  return (
    <Page>
      <PageBody className="space-y-8">
        <EncryptionManager entityFieldsById={loadEntityFieldsById()} />
      </PageBody>
    </Page>
  )
}
