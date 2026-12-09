import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, type AwilixContainer } from 'awilix'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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

export async function loadContactTypeChain(em: EntityManager, container: AwilixContainer, scope: DictionaryScope) {
  const organizationIds = await contactTypeOrganizationIds(em, container, scope)
  const entries = await findWithDecryption(
    em, CustomerDictionaryEntry,
    { tenantId: scope.tenantId, organizationId: { $in: organizationIds }, kind: scope.storedKind },
    undefined, { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const distance = new Map(organizationIds.map((id, index) => [id, index]))
  entries.sort((left, right) => distance.get(left.organizationId)! - distance.get(right.organizationId)!
    || left.label.localeCompare(right.label) || left.value.localeCompare(right.value))
  const nearest = new Map<string, CustomerDictionaryEntry>()
  for (const entry of entries) {
    const key = contactTypeEntryKey(entry)
    if (key && !nearest.has(key)) nearest.set(key, entry)
  }
  return { organizationIds, entries: Array.from(nearest.values()) }
}

export function builtInContactTypeOptions(parentKind: CustomerEntityKind, translate: TranslateWithFallbackFn): TypeOption[] {
  const defaults = parentKind === 'person' ? PERSON_CONTACT_TYPE_DICTIONARY_DEFAULTS : COMPANY_CONTACT_TYPE_DICTIONARY_DEFAULTS
  return defaults.map(({ value, label }) => ({
    value, label: translate(contactTypeDefaultLabelKey(value), label), color: null, icon: null, isDefault: true,
  }))
}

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

async function contactPointTypeOptions(em: EntityManager, container: AwilixContainer, input: ParentScope): Promise<TypeOption[]> {
  const { entries } = await loadContactTypeChain(em, container, {
    ...input, storedKind: contactTypeDictionaryKindForParent(input.parentKind),
  })
  const { translate, locale } = await resolveTranslations()
  if (entries.length) {
    const localized = await localizedContactTypeEntries(container, input, entries, locale)
    return localized.map(({ value, label, icon, color }) => ({ value, label, icon, color, isDefault: false }))
  }
  return builtInContactTypeOptions(input.parentKind, translate)
    .sort((left, right) => left.label.localeCompare(right.label, locale) || left.value.localeCompare(right.value, locale))
}

export async function listContactPointTypeOptions(
  em: EntityManager,
  container: AwilixContainer,
  input: ParentScope & { q?: string; page?: number; pageSize?: number },
): Promise<{ items: TypeOption[]; total: number }> {
  const options = await contactPointTypeOptions(em, container, input)
  const query = input.q?.trim().toLowerCase() ?? ''
  const filtered = options.filter(({ value, label }) => label.toLowerCase().includes(query) || value.toLowerCase().includes(query))
  const pageSize = Math.min(input.pageSize ?? 50, 100)
  const offset = ((input.page ?? 1) - 1) * pageSize
  return { items: filtered.slice(offset, offset + pageSize), total: filtered.length }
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
  const { entries } = await loadContactTypeChain(em, container, { ...input, storedKind })
  const { translate, locale } = await resolveTranslations()
  const requested = entries.filter(({ value }) => result.has(value))
  const options = entries.length
    ? input.localize === false ? requested : await localizedContactTypeEntries(container, input, requested, locale)
    : builtInContactTypeOptions(input.parentKind, translate)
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
