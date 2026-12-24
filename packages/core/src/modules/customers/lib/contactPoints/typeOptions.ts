import { IsolationLevel } from '@mikro-orm/core'
import { raw, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, type AwilixContainer } from 'awilix'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTranslationOverlayPlugin, type TranslationSearchParameter } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { CustomerDictionaryEntry, type CustomerEntityKind } from '../../data/entities'
import { COMPANY_CONTACT_TYPE_DICTIONARY_DEFAULTS, PERSON_CONTACT_TYPE_DICTIONARY_DEFAULTS } from '../dictionaryDefaults'
import { localizeCustomerDictionaryEntries } from '../dictionaryLabels'
import { contactTypeDefaultLabelKey, contactTypeDictionaryKindForParent } from './constants'
import { contactPointInvalidType, contactPointNotFound } from './errors'

type Scope = { tenantId: string; organizationId: string }
type ParentScope = Scope & { parentKind: CustomerEntityKind }
type DictionaryScope = Scope & { storedKind: ReturnType<typeof contactTypeDictionaryKindForParent> }
type TypeEntry = { label: string; color: string | null; icon: string | null }
const trimCharacters = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
const contactTypeKeySql = "coalesce(nullif(btrim(normalized_value, ?), ''), lower(btrim(value, ?)))"
type TypeEntryWithValue = TypeEntry & { value: string }
type TypeOption = TypeEntry & { value: string; isDefault: boolean }

async function contactTypeOrganizationIds(em: EntityManager, container: AwilixContainer, { tenantId, organizationId }: Scope) {
  const scopedContainer = container.createScope().register('em', asValue(em))
  try {
    const hierarchy = scopedContainer.resolve<OrganizationHierarchyService>('organizationHierarchyService')
    const ancestors = await hierarchy.resolveAncestorIds({ tenantId, organizationId })
    if (!ancestors) throw await contactPointNotFound()
    return Array.from(new Set([organizationId, ...ancestors.slice().reverse()]))
  } finally {
    await scopedContainer.dispose()
  }
}

function contactTypeKey(value: string): string {
  return value.trim().toLowerCase()
}

export function contactTypeEntryKey(entry: Pick<CustomerDictionaryEntry, 'value' | 'normalizedValue'>): string {
  return entry.normalizedValue?.trim() || contactTypeKey(entry.value)
}

export async function hasContactTypeEntries(em: EntityManager, container: AwilixContainer, scope: DictionaryScope) {
  const organizationIds = await contactTypeOrganizationIds(em, container, scope)
  const entries = await em.execute<{ id: string }[]>(`
    select id
    from customer_dictionary_entries
    where tenant_id = ? and organization_id = any(array[?]::uuid[]) and kind = ?
      and ${contactTypeKeySql} <> ''
    limit 1
  `, [scope.tenantId, organizationIds, scope.storedKind, trimCharacters, trimCharacters])
  return entries.length > 0
}

export async function loadContactTypeChain(em: EntityManager, container: AwilixContainer, scope: DictionaryScope) {
  const organizationIds = await contactTypeOrganizationIds(em, container, scope)
  const entries = await findWithDecryption(
    em, CustomerDictionaryEntry,
    { tenantId: scope.tenantId, organizationId: { $in: organizationIds }, kind: scope.storedKind },
    undefined, { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  return { organizationIds, entries: nearestContactTypeEntries(entries, organizationIds) }
}

function nearestContactTypeEntries(entries: CustomerDictionaryEntry[], organizationIds: string[]) {
  const distance = new Map(organizationIds.map((id, index) => [id, index]))
  entries.sort((left, right) => distance.get(left.organizationId)! - distance.get(right.organizationId)!
    || left.label.localeCompare(right.label) || left.value.localeCompare(right.value))
  const nearest = new Map<string, CustomerDictionaryEntry>()
  for (const entry of entries) {
    const key = contactTypeEntryKey(entry)
    if (key && !nearest.has(key)) nearest.set(key, entry)
  }
  return Array.from(nearest.values())
}

export function builtInContactTypeOptions(parentKind: CustomerEntityKind, translate: TranslateWithFallbackFn): TypeOption[] {
  const defaults = parentKind === 'person' ? PERSON_CONTACT_TYPE_DICTIONARY_DEFAULTS : COMPANY_CONTACT_TYPE_DICTIONARY_DEFAULTS
  return defaults.map(({ value, label }) => ({
    value, label: translate(contactTypeDefaultLabelKey(value), label), color: null, icon: null, isDefault: true,
  }))
}

type ContactTypeRow = Pick<CustomerDictionaryEntry, 'id' | 'value' | 'label' | 'organizationId'>

async function localizedContactTypeEntries(
  container: AwilixContainer,
  input: ParentScope,
  entries: readonly CustomerDictionaryEntry[],
  locale: string,
) {
  const plain = entries.map(({ id, value, label, icon, color, organizationId }) => ({
    id, value, label, organizationId, icon: icon ?? null, color: color ?? null,
  }))
  return localizeCustomerDictionaryEntries(plain, {
    kind: contactTypeDictionaryKindForParent(input.parentKind), locale, tenantId: input.tenantId, container,
  })
}

const nearestContactTypesSql = `
  with scoped as (
    select id, value, label, organization_id, array_position(array[?]::uuid[], organization_id) as distance,
           ${contactTypeKeySql} as key
    from customer_dictionary_entries
    where tenant_id = ? and organization_id = any(array[?]::uuid[]) and kind = ?
  ), nearest as (
    select distinct on (key) id, value, label, organization_id, distance
    from scoped where key <> '' order by key, distance, label, value, id
  )
`

async function loadContactTypePage(
  em: EntityManager, input: ParentScope, organizations: string[], ids: string[],
) {
  if (!ids.length) return []
  const entries = await findWithDecryption(em, CustomerDictionaryEntry, {
    tenantId: input.tenantId, organizationId: { $in: organizations },
    kind: contactTypeDictionaryKindForParent(input.parentKind), id: { $in: ids },
  }, undefined, { tenantId: input.tenantId, organizationId: input.organizationId })
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  return ids.flatMap(id => byId.get(id) ?? [])
}

async function searchLocalizedContactTypes(
  em: EntityManager,
  container: AwilixContainer,
  input: ParentScope,
  search: { query: string; pageSize: number; offset: number; locale: string },
) {
  const { query, pageSize, offset, locale } = search
  const kind = contactTypeDictionaryKindForParent(input.parentKind)
  return em.transactional(async (snapshot) => {
    const organizations = await contactTypeOrganizationIds(snapshot, container, input)
    const scopedContainer = container.createScope().register('em', asValue(snapshot))
    try {
      const hydrate = async (matches: Map<string, string>, total: number) => {
        const entries = await loadContactTypePage(snapshot, input, organizations, Array.from(matches.keys()))
        const items = entries.map(({ id, value, label, icon, color }) => ({
          value, label: matches.get(id) ?? label, icon: icon ?? null, color: color ?? null, isDefault: false,
        }))
        return { items, total }
      }
      const { searchSource } = getTranslationOverlayPlugin()
      if (searchSource) {
        const source = searchSource({
          entityType: 'customers:customer_dictionary_entry', field: 'label', locale,
          tenantId: input.tenantId, organizationIds: organizations, container: scopedContainer,
        })
        const params: (TranslationSearchParameter | number)[] = [
          organizations, trimCharacters, trimCharacters, input.tenantId, organizations, kind,
          ...source.params, trimCharacters, query, query, pageSize, offset,
        ]
        const [page] = await snapshot.execute<{
          hasEntries: boolean
          total: number
          matches: { id: string; label: string }[]
        }[]>(`
          ${nearestContactTypesSql}, translations as (${source.sql}), localized as (
            select nearest.*,
                   case when btrim(translated, ?) <> '' then translated else label end as display_label
            from nearest left join translations
              on translations.entity_id = nearest.id::text and translations.organization_id = nearest.organization_id
          ), matching as (
            select * from localized where strpos(lower(display_label), ?) > 0 or strpos(lower(value), ?) > 0
          ), requested as (
            select * from matching order by distance, label, value, id limit ? offset ?
          )
          select exists(select 1 from nearest) as "hasEntries", (select count(*)::int from matching) as total,
                 coalesce(json_agg(json_build_object('id', id, 'label', display_label)
                   order by distance, label, value, id), '[]'::json) as matches
          from requested
        `, params)
        if (!page.hasEntries) return null
        return await hydrate(new Map(page.matches.map(({ id, label }) => [id, label])), page.total)
      }
      await snapshot.execute(`
        declare contact_type_search no scroll cursor for
        ${nearestContactTypesSql}
        select id, value, label, organization_id as "organizationId" from nearest
        order by distance, label, value, id
      `, [organizations, trimCharacters, trimCharacters, input.tenantId, organizations, kind])
      const matches = new Map<string, string>()
      let total = 0
      let hasEntries = false
      for (;;) {
        const batch = await snapshot.execute<ContactTypeRow[]>(
          'fetch forward 100 from contact_type_search',
        )
        if (!batch.length) break
        hasEntries = true
        const candidates = matches.size < pageSize ? batch : batch.filter(({ value }) => !value.toLowerCase().includes(query))
        total += batch.length - candidates.length
        if (!candidates.length) continue
        const localized = await localizeCustomerDictionaryEntries(candidates, {
          kind, locale, tenantId: input.tenantId, container: scopedContainer,
        })
        for (const { id, label, value } of localized) {
          if (!label.toLowerCase().includes(query) && !value.toLowerCase().includes(query)) continue
          if (total >= offset && matches.size < pageSize) matches.set(id, label)
          total++
        }
      }
      await snapshot.execute('close contact_type_search')
      if (!hasEntries) return null
      return await hydrate(matches, total)
    } finally {
      await scopedContainer.dispose()
    }
  }, { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true, clear: true })
}

export async function listContactPointTypeOptions(
  em: EntityManager,
  container: AwilixContainer,
  input: ParentScope & { q?: string; page?: number; pageSize?: number },
): Promise<{ items: TypeOption[]; total: number }> {
  const query = input.q?.trim().toLowerCase() ?? ''
  const pageSize = Math.min(input.pageSize ?? 50, 100)
  const offset = ((input.page ?? 1) - 1) * pageSize
  const { translate, locale } = await resolveTranslations()
  if (query && getTranslationOverlayPlugin().overlay) {
    const page = await searchLocalizedContactTypes(em, container, input, { query, pageSize, offset, locale })
    if (page) return page
  } else {
    const organizations = await contactTypeOrganizationIds(em, container, input)
    const kind = contactTypeDictionaryKindForParent(input.parentKind)
    const [page] = await em.execute<{ ids: string[]; total: number; hasEntries: boolean }[]>(`
      ${nearestContactTypesSql}, matching as (
        select * from nearest where strpos(lower(label), ?) > 0 or strpos(lower(value), ?) > 0
      )
      select array(select id from matching order by distance, label, value, id limit ? offset ?) as ids,
             (select count(*)::int from matching) as total, exists(select 1 from nearest) as "hasEntries"
    `, [organizations, trimCharacters, trimCharacters, input.tenantId, organizations, kind, query, query, pageSize, offset])
    if (page.hasEntries) {
      const ordered = await loadContactTypePage(em, input, organizations, page.ids)
      const localized = await localizedContactTypeEntries(container, input, ordered, locale)
      return { items: localized.map(({ value, label, icon, color }) => ({ value, label, icon, color, isDefault: false })), total: page.total }
    }
  }
  const defaults = builtInContactTypeOptions(input.parentKind, translate)
    .filter(({ label, value }) => label.toLowerCase().includes(query) || value.toLowerCase().includes(query))
    .sort((left, right) => left.label.localeCompare(right.label, locale) || left.value.localeCompare(right.value, locale))
  return { items: defaults.slice(offset, offset + pageSize), total: defaults.length }
}

export async function resolveTypeEntries(
  em: EntityManager,
  container: AwilixContainer,
  input: ParentScope & { tokens: Iterable<string | null | undefined>; localize?: boolean },
): Promise<Map<string, TypeEntry | null>> {
  const result = new Map<string, TypeEntry | null>()
  for (const token of input.tokens) {
    if (token) result.set(token, null)
  }
  if (!result.size) return result

  const storedKind = contactTypeDictionaryKindForParent(input.parentKind)
  const organizationIds = await contactTypeOrganizationIds(em, container, input)
  const where = { tenantId: input.tenantId, organizationId: { $in: organizationIds }, kind: storedKind }
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const matches = await findWithDecryption(em, CustomerDictionaryEntry, {
    ...where, value: { $in: Array.from(result.keys()) },
  }, undefined, scope)
  const { translate, locale } = await resolveTranslations()
  let options: TypeEntryWithValue[]
  if (matches.length) {
    const keys = Array.from(new Set(matches.map(contactTypeEntryKey).filter(Boolean)))
    const normalizedKey = raw(alias => `coalesce(nullif(btrim(${alias}.normalized_value, ?), ''), lower(btrim(${alias}.value, ?)))`,
      [trimCharacters, trimCharacters])
    const candidates = keys.length ? await findWithDecryption(em, CustomerDictionaryEntry, {
      ...where, [normalizedKey]: { $in: keys },
    }, undefined, scope) : []
    const requested = nearestContactTypeEntries(candidates, organizationIds).filter(({ value }) => result.has(value))
    options = input.localize === false ? requested.map(({ value, label, icon, color }) => ({
      value, label, icon: icon ?? null, color: color ?? null,
    })) : await localizedContactTypeEntries(container, input, requested, locale)
  } else {
    const defaults = builtInContactTypeOptions(input.parentKind, translate).filter(({ value }) => result.has(value))
    const exists = defaults.length && (await findWithDecryption(em, CustomerDictionaryEntry, where, { fields: ['id'], limit: 1 }, scope)).length
    options = exists ? [] : defaults
  }
  for (const { value, label, icon, color } of options) {
    if (result.has(value)) result.set(value, { label, icon: icon ?? null, color: color ?? null })
  }
  return result
}

export async function assertContactPointType(
  em: EntityManager,
  container: AwilixContainer,
  input: ParentScope & { token?: string | null; storedToken?: string | null },
): Promise<void> {
  const { token, storedToken } = input
  if (token == null || token === storedToken) return
  const entries = await resolveTypeEntries(em, container, { ...input, tokens: [token], localize: false })
  if (!entries.get(token)) throw await contactPointInvalidType()
}
