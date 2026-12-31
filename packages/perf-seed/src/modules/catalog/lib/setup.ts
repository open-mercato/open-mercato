import type { EntityManager } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CatalogOptionSchemaTemplate,
  CatalogPriceKind,
  CatalogProductCategory,
  CatalogProductTag,
} from '@open-mercato/core/modules/catalog/data/entities'
import { seedRecordId } from '@open-mercato/shared/lib/perfSeed'
import { TAG_GROUPS, TAG_NAMES, type PerfProfile } from './profile'
import type { CategoryRef, OptionSchemaRef, PriceKindRef, SeedRefs, SeedScope, TagRef } from './types'

export async function validatePerfSeedScope(
  em: EntityManager,
  scope: SeedScope,
): Promise<string | null> {
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: scope.organizationId, tenant: scope.tenantId, isActive: true, deletedAt: null },
    { fields: ['id'] },
    scope,
  )
  if (!organization) return 'The organization must be active and belong to the selected tenant.'
  return null
}

export function perfTagSlugs(profile: PerfProfile): string[] {
  return Array.from({ length: profile.tagCount }, (_, position) => `perf-tag-${String(position + 1).padStart(2, '0')}`)
}

export function perfTagLabel(position: number): string {
  const group = TAG_GROUPS[Math.floor(position / TAG_NAMES.length) % TAG_GROUPS.length]
  const name = TAG_NAMES[position % TAG_NAMES.length]
  const cycle = Math.floor(position / (TAG_NAMES.length * TAG_GROUPS.length))
  return cycle > 0 ? `${group} ${name} ${cycle + 1}` : `${group} ${name}`
}

export function perfOptionSchemaCodes(profile: PerfProfile): string[] {
  return profile.optionSchemas.map((spec) => spec.code)
}

export function perfPriceKindCodes(profile: PerfProfile): string[] {
  return profile.priceKinds.map((spec) => spec.code)
}

type FlatCategorySpec = {
  slug: string
  name: string
  parentSlug: string | null
  depth: number
}

export function flattenCategorySpecs(profile: PerfProfile): FlatCategorySpec[] {
  const flat: FlatCategorySpec[] = []
  for (const root of profile.categoryTree) {
    flat.push({ slug: root.slug, name: root.name, parentSlug: null, depth: 0 })
    for (const mid of root.children) {
      flat.push({ slug: mid.slug, name: mid.name, parentSlug: root.slug, depth: 1 })
      for (const leaf of mid.children) {
        flat.push({ slug: leaf.slug, name: leaf.name, parentSlug: mid.slug, depth: 2 })
      }
    }
  }
  return flat
}

export function perfCategorySlugs(profile: PerfProfile): string[] {
  return flattenCategorySpecs(profile).map((entry) => entry.slug)
}

function buildCategoryRefsFromIds(
  profile: PerfProfile,
  idBySlug: Map<string, string>,
): { categories: CategoryRef[]; rootCategoryIds: string[]; leafCategoryIds: string[] } {
  const flat = flattenCategorySpecs(profile)
  const specBySlug = new Map(flat.map((entry) => [entry.slug, entry]))
  const childSlugsByParent = new Map<string, string[]>()

  for (const entry of flat) {
    if (!entry.parentSlug) continue
    const list = childSlugsByParent.get(entry.parentSlug) ?? []
    list.push(entry.slug)
    childSlugsByParent.set(entry.parentSlug, list)
  }

  for (const [, list] of childSlugsByParent) {
    list.sort((leftSlug, rightSlug) => {
      const leftName = (specBySlug.get(leftSlug)?.name ?? '').toLowerCase()
      const rightName = (specBySlug.get(rightSlug)?.name ?? '').toLowerCase()
      if (leftName !== rightName) return leftName.localeCompare(rightName)
      const leftId = idBySlug.get(leftSlug) ?? ''
      const rightId = idBySlug.get(rightSlug) ?? ''
      return leftId.localeCompare(rightId)
    })
  }

  const refBySlug = new Map<string, CategoryRef>()

  function walk(slug: string, ancestors: string[]): string[] {
    const spec = specBySlug.get(slug)!
    const id = idBySlug.get(slug)!
    const nextAncestors = [...ancestors, id]
    const childSlugs = childSlugsByParent.get(slug) ?? []
    const childIds = childSlugs.map((childSlug) => idBySlug.get(childSlug)!)
    const descendantIds: string[] = []
    for (const childSlug of childSlugs) {
      const childId = idBySlug.get(childSlug)!
      descendantIds.push(childId, ...walk(childSlug, nextAncestors))
    }
    const ref: CategoryRef = {
      id,
      name: spec.name,
      slug: spec.slug,
      parentId: spec.parentSlug ? (idBySlug.get(spec.parentSlug) ?? null) : null,
      rootId: ancestors.length ? ancestors[0]! : id,
      depth: ancestors.length,
      treePath: nextAncestors.join('/'),
      ancestorIds: ancestors,
      childIds,
      descendantIds,
    }
    refBySlug.set(slug, ref)
    return descendantIds
  }

  for (const entry of flat) {
    if (!entry.parentSlug) walk(entry.slug, [])
  }

  const categories = flat.map((entry) => refBySlug.get(entry.slug)!)
  const rootCategoryIds = categories.filter((category) => category.depth === 0).map((category) => category.id)
  const leafCategoryIds = categories.filter((category) => category.childIds.length === 0).map((category) => category.id)
  return { categories, rootCategoryIds, leafCategoryIds }
}

export function buildChannelIds(namespace: string, profile: PerfProfile): string[] {
  return Array.from({ length: profile.channelCount }, (_, index) => seedRecordId(namespace, 'channel', index))
}

export async function ensurePerfOptionSchemas(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  namespace: string,
  anchor: Date,
): Promise<OptionSchemaRef[]> {
  const codes = perfOptionSchemaCodes(profile)
  const existing = await findWithDecryption(
    em,
    CatalogOptionSchemaTemplate,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, code: { $in: codes } },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const byCode = new Map(existing.map((item) => [item.code, item]))
  const created: CatalogOptionSchemaTemplate[] = []
  for (const spec of profile.optionSchemas) {
    if (byCode.has(spec.code)) continue
    const entity = em.create(CatalogOptionSchemaTemplate, {
      id: seedRecordId(namespace, 'option-schema', spec.code),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      code: spec.code,
      name: spec.name,
      description: spec.description,
      schema: spec.schema,
      metadata: null,
      isActive: true,
      createdAt: anchor,
      updatedAt: anchor,
      deletedAt: null,
    })
    created.push(entity)
    byCode.set(spec.code, entity)
  }
  if (created.length) {
    em.persist(created)
    await em.flush()
  }
  return profile.optionSchemas.map((spec) => {
    const entity = byCode.get(spec.code)
    if (!entity) throw new Error(`[internal] Option schema ${spec.code} could not be resolved`)
    return {
      id: entity.id,
      code: spec.code,
      name: spec.name,
      options: spec.schema.options.map((option) => ({
        code: option.code,
        choices: (option.choices ?? []).map((choice) => choice.code),
      })),
    }
  })
}

export async function ensurePerfCategories(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  namespace: string,
  anchor: Date,
): Promise<{ categories: CategoryRef[]; rootCategoryIds: string[]; leafCategoryIds: string[] }> {
  const flat = flattenCategorySpecs(profile)
  const slugs = flat.map((entry) => entry.slug)
  const existing = await findWithDecryption(
    em,
    CatalogProductCategory,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, slug: { $in: slugs } },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const existingBySlug = new Map(existing.map((item) => [String(item.slug), item]))
  const idBySlug = new Map<string, string>()
  for (const entry of flat) {
    const existingRow = existingBySlug.get(entry.slug)
    idBySlug.set(entry.slug, existingRow ? existingRow.id : seedRecordId(namespace, 'category', entry.slug))
  }
  const tree = buildCategoryRefsFromIds(profile, idBySlug)
  const created: CatalogProductCategory[] = []
  for (const ref of tree.categories) {
    if (existingBySlug.has(ref.slug)) continue
    const entity = em.create(CatalogProductCategory, {
      id: ref.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      name: ref.name,
      slug: ref.slug,
      description: `Performance catalog category for ${ref.name}.`,
      parentId: ref.parentId,
      rootId: ref.rootId,
      treePath: ref.treePath,
      depth: ref.depth,
      ancestorIds: ref.ancestorIds,
      childIds: ref.childIds,
      descendantIds: ref.descendantIds,
      metadata: null,
      isActive: true,
      createdAt: anchor,
      updatedAt: anchor,
      deletedAt: null,
    })
    created.push(entity)
  }
  if (created.length) {
    em.persist(created)
    await em.flush()
  }
  return tree
}

export async function ensurePerfTags(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  namespace: string,
  anchor: Date,
): Promise<TagRef[]> {
  const slugs = perfTagSlugs(profile)
  const existing = await findWithDecryption(
    em,
    CatalogProductTag,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, slug: { $in: slugs } },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const bySlug = new Map(existing.map((tag) => [tag.slug, tag]))
  const created: CatalogProductTag[] = []
  slugs.forEach((slug, position) => {
    if (bySlug.has(slug)) return
    const tag = em.create(CatalogProductTag, {
      id: seedRecordId(namespace, 'tag', slug),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      slug,
      label: perfTagLabel(position),
      createdAt: anchor,
      updatedAt: anchor,
    })
    created.push(tag)
    bySlug.set(slug, tag)
  })
  if (created.length) {
    em.persist(created)
    await em.flush()
  }
  return slugs.map((slug, position) => {
    const tag = bySlug.get(slug)
    if (!tag) throw new Error(`[internal] Tag ${slug} could not be resolved`)
    return { id: tag.id, slug: tag.slug, label: tag.label || perfTagLabel(position) }
  })
}

export async function ensurePerfPriceKinds(
  em: EntityManager,
  scope: SeedScope,
  profile: PerfProfile,
  namespace: string,
  anchor: Date,
): Promise<PriceKindRef[]> {
  const codes = perfPriceKindCodes(profile)
  const existing = await findWithDecryption(
    em,
    CatalogPriceKind,
    { tenantId: scope.tenantId, code: { $in: codes } },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const byCode = new Map(existing.map((item) => [item.code, item]))
  const created: CatalogPriceKind[] = []
  for (const spec of profile.priceKinds) {
    if (byCode.has(spec.code)) continue
    const entity = em.create(CatalogPriceKind, {
      id: seedRecordId(namespace, 'price-kind', spec.code),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      code: spec.code,
      title: spec.title,
      displayMode: spec.displayMode,
      currencyCode: spec.currencyCode,
      isPromotion: spec.isPromotion,
      isActive: true,
      createdAt: anchor,
      updatedAt: anchor,
      deletedAt: null,
    })
    created.push(entity)
    byCode.set(spec.code, entity)
  }
  if (created.length) {
    em.persist(created)
    await em.flush()
  }
  return profile.priceKinds.map((spec) => {
    const entity = byCode.get(spec.code)
    if (!entity) throw new Error(`[internal] Price kind ${spec.code} could not be resolved`)
    return {
      id: entity.id,
      code: spec.code,
      title: spec.title,
      currencyCode: spec.currencyCode,
      displayMode: spec.displayMode,
      isPromotion: spec.isPromotion,
      kind: spec.kind,
      taxRate: spec.taxRate,
      minQuantity: spec.minQuantity,
      priceMultiplier: spec.priceMultiplier,
    }
  })
}

export function buildPlaceholderRefs(namespace: string, profile: PerfProfile): SeedRefs {
  const flat = flattenCategorySpecs(profile)
  const idBySlug = new Map(flat.map((entry) => [entry.slug, seedRecordId(namespace, 'category', entry.slug)]))
  const tree = buildCategoryRefsFromIds(profile, idBySlug)
  const tags: TagRef[] = perfTagSlugs(profile).map((slug, position) => ({
    id: seedRecordId(namespace, 'tag', slug),
    slug,
    label: perfTagLabel(position),
  }))
  const priceKinds: PriceKindRef[] = profile.priceKinds.map((spec) => ({
    id: seedRecordId(namespace, 'price-kind', spec.code),
    code: spec.code,
    title: spec.title,
    currencyCode: spec.currencyCode,
    displayMode: spec.displayMode,
    isPromotion: spec.isPromotion,
    kind: spec.kind,
    taxRate: spec.taxRate,
    minQuantity: spec.minQuantity,
    priceMultiplier: spec.priceMultiplier,
  }))
  const optionSchemas: OptionSchemaRef[] = profile.optionSchemas.map((spec) => ({
    id: seedRecordId(namespace, 'option-schema', spec.code),
    code: spec.code,
    name: spec.name,
    options: spec.schema.options.map((option) => ({
      code: option.code,
      choices: (option.choices ?? []).map((choice) => choice.code),
    })),
  }))
  return {
    ...tree,
    tags,
    priceKinds,
    optionSchemas,
    channelIds: buildChannelIds(namespace, profile),
  }
}
