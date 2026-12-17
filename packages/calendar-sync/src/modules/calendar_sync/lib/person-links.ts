import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { HubInteractionReader } from './demotion'

export async function resolvePersonLinks(
  reader: HubInteractionReader,
  tenantId: string,
  organizationId: string,
  personIds: string[],
  missing: 'reject' | 'skipMissing' = 'reject',
) {
  if (personIds.length === 0) return []
  const labels = await reader.resolvePersonLabels?.({ tenantId, organizationId, personIds })
  const people = []
  for (const id of personIds) {
    const label = labels?.[id]?.trim().slice(0, 500)
    if (!label && missing === 'skipMissing') continue
    if (!label) throw notFound((await resolveTranslations()).t('calendar_sync.errors.noMatch'))
    people.push({ type: 'person' as const, id, label })
  }
  return people
}
