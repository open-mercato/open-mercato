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

/** A manual picker selection may refer to a company. Automatic matches remain person-only. */
export async function resolveCustomerLinks(
  reader: HubInteractionReader, tenantId: string, organizationId: string, ids: string[],
) {
  if (!reader.resolveCustomerLinks) return resolvePersonLinks(reader, tenantId, organizationId, ids)
  const rows = await reader.resolveCustomerLinks({ tenantId, organizationId, ids })
  const indexed = new Map(rows.map(row => [row.id, row]))
  return Promise.all(ids.map(async id => {
    const row = indexed.get(id)
    if (!row?.label || (row.type !== 'person' && row.type !== 'company')) {
      throw notFound((await resolveTranslations()).t('calendar_sync.errors.noMatch'))
    }
    const type: 'person' | 'company' = row.type
    return { type, id, label: row.label }
  }))
}
