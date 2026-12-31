import type { EntityManager } from '@mikro-orm/postgresql'
import { CatalogProductCategory } from '../data/entities'
import { nextCatalogVersion } from './recordVersion'

export type ComputedCategoryNode = {
  id: string
  tenantId: string
  organizationId: string
  name: string
  pathLabel: string
  parentId: string | null
  depth: number
  rootId: string
  treePath: string
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
  isActive: boolean
}

export type ComputedCategoryHierarchy = {
  map: Map<string, ComputedCategoryNode>
  ordered: ComputedCategoryNode[]
}

type InternalNode = {
  category: CatalogProductCategory
  parentId: string | null
  children: Set<string>
}

function normalizeId(value: unknown): string | null {
  if (!value) return null
  const normalized = String(value).trim()
  if (!normalized || normalized.toLowerCase() === 'null' || normalized.toLowerCase() === 'undefined') {
    return null
  }
  return normalized
}

export function findCategoryParentCycle(
  categories: ReadonlyArray<Pick<CatalogProductCategory, 'id' | 'parentId'>>,
  categoryIds: Iterable<string>,
): string | null {
  const parents = new Map<string, string | null>()
  for (const category of categories) parents.set(String(category.id), normalizeId(category.parentId))
  for (const startId of categoryIds) {
    const seen = new Set<string>([startId])
    let currentId = parents.get(startId) ?? null
    while (currentId && parents.has(currentId)) {
      if (currentId === startId) return startId
      if (seen.has(currentId)) break
      seen.add(currentId)
      currentId = parents.get(currentId) ?? null
    }
  }
  return null
}

export function computeHierarchyForCategories(categories: CatalogProductCategory[]): ComputedCategoryHierarchy {
  const nodes = new Map<string, InternalNode>()

  for (const category of categories) {
    const id = String(category.id)
    nodes.set(id, {
      category,
      parentId: normalizeId(category.parentId),
      children: new Set<string>(),
    })
  }

  for (const [id, node] of nodes) {
    const parentId = node.parentId
    if (!parentId || parentId === id || !nodes.has(parentId)) {
      node.parentId = null
      continue
    }
    nodes.get(parentId)!.children.add(id)
  }

  const computed = new Map<string, ComputedCategoryNode>()
  const orderedIds: string[] = []
  const orderedSet = new Set<string>()
  const visited = new Set<string>()

  function walk(nodeId: string, ancestors: string[]): string[] {
    if (ancestors.includes(nodeId)) {
      const cyclic = nodes.get(nodeId)
      if (cyclic) {
        const entry: ComputedCategoryNode = {
          id: nodeId,
          tenantId: cyclic.category.tenantId,
          organizationId: cyclic.category.organizationId,
          name: cyclic.category.name,
          pathLabel: cyclic.category.name,
          parentId: null,
          depth: 0,
          rootId: nodeId,
          treePath: nodeId,
          ancestorIds: [],
          childIds: [],
          descendantIds: [],
          isActive: !!cyclic.category.isActive,
        }
        computed.set(nodeId, entry)
        if (!orderedSet.has(nodeId)) {
          orderedIds.push(nodeId)
          orderedSet.add(nodeId)
        }
      }
      visited.add(nodeId)
      return []
    }

    const node = nodes.get(nodeId)
    if (!node) return []

    visited.add(nodeId)
    const category = node.category
    const id = String(category.id)
    const nextAncestors = [...ancestors, id]
    if (!orderedSet.has(id)) {
      orderedIds.push(id)
      orderedSet.add(id)
    }

    const childIds = Array.from(node.children)
      .filter((childId) => nodes.has(childId))
      .sort((a, b) => {
        const an = nodes.get(a)!.category.name.toLowerCase()
        const bn = nodes.get(b)!.category.name.toLowerCase()
        return an === bn ? a.localeCompare(b) : an.localeCompare(bn)
      })

    const descendantIds: string[] = []
    for (const childId of childIds) {
      const desc = walk(childId, nextAncestors)
      descendantIds.push(childId, ...desc)
    }

    const ancestorIds = ancestors
    const depth = ancestorIds.length
    const rootId = ancestorIds.length ? ancestorIds[0]! : id
    const treePath = nextAncestors.join('/')
    const ancestorNames = ancestors
      .map((ancestorId) => nodes.get(ancestorId)?.category.name)
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
    const pathLabel = [...ancestorNames, category.name].join(' / ')

    const computedNode: ComputedCategoryNode = {
      id,
      tenantId: category.tenantId,
      organizationId: category.organizationId,
      name: category.name,
      pathLabel,
      parentId: node.parentId,
      depth,
      rootId,
      treePath,
      ancestorIds,
      childIds,
      descendantIds,
      isActive: !!category.isActive,
    }
    computed.set(id, computedNode)
    return descendantIds
  }

  for (const [id, node] of nodes) {
    if (!node.parentId || !nodes.has(node.parentId)) {
      walk(id, [])
    }
  }

  function findCycleCutId(startId: string): string | null {
    const positions = new Map<string, number>()
    const path: string[] = []
    let currentId: string | null = startId
    while (currentId && nodes.has(currentId) && !visited.has(currentId) && !positions.has(currentId)) {
      positions.set(currentId, path.length)
      path.push(currentId)
      currentId = nodes.get(currentId)!.parentId
    }
    if (!currentId || !positions.has(currentId)) return null
    return path
      .slice(positions.get(currentId))
      .reduce((smallest, candidate) => (candidate < smallest ? candidate : smallest))
  }

  for (const id of nodes.keys()) {
    while (!visited.has(id)) {
      const cutId = findCycleCutId(id) ?? id
      const cutNode = nodes.get(cutId)!
      if (cutNode.parentId) nodes.get(cutNode.parentId)?.children.delete(cutId)
      cutNode.parentId = null
      walk(cutId, [])
    }
  }

  const ordered = orderedIds
    .map((id) => computed.get(id))
    .filter((node): node is ComputedCategoryNode => !!node)

  return { map: computed, ordered }
}

export async function lockCategoryHierarchyForOrganization(
  em: EntityManager,
  organizationId: string,
  tenantId: string,
): Promise<void> {
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `catalog:category-hierarchy:${tenantId.toLowerCase()}:${organizationId.toLowerCase()}`,
  ])
}

type DerivedCategoryHierarchyFields = {
  parentId: string | null
  rootId: string
  treePath: string
  depth: number
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
}

function sameStringArray(current: unknown, next: readonly string[]): boolean {
  if (!Array.isArray(current) || current.length !== next.length) return false
  for (let index = 0; index < next.length; index += 1) {
    if (current[index] !== next[index]) return false
  }
  return true
}

function applyCategoryHierarchyFields(
  category: CatalogProductCategory,
  next: DerivedCategoryHierarchyFields,
  now: Date,
): boolean {
  const unchanged =
    (category.parentId ?? null) === next.parentId &&
    (category.rootId ?? null) === next.rootId &&
    (category.treePath ?? null) === next.treePath &&
    category.depth === next.depth &&
    sameStringArray(category.ancestorIds, next.ancestorIds) &&
    sameStringArray(category.childIds, next.childIds) &&
    sameStringArray(category.descendantIds, next.descendantIds)

  if (unchanged) return false

  category.parentId = next.parentId
  category.rootId = next.rootId
  category.treePath = next.treePath
  category.depth = next.depth
  category.ancestorIds = next.ancestorIds
  category.childIds = next.childIds
  category.descendantIds = next.descendantIds
  category.updatedAt = category.updatedAt instanceof Date ? nextCatalogVersion(category.updatedAt) : now
  return true
}

export async function rebuildCategoryHierarchyForOrganization(
  em: EntityManager,
  organizationId: string,
  tenantId: string
): Promise<ComputedCategoryHierarchy> {
  const categories = await em.find(
    CatalogProductCategory,
    { organizationId, tenantId, deletedAt: null },
    { orderBy: { name: 'ASC' }, refresh: true }
  )
  const hierarchy = computeHierarchyForCategories(categories)
  const now = new Date()
  let dirty = false
  for (const category of categories) {
    const computed = hierarchy.map.get(String(category.id))
    const next: DerivedCategoryHierarchyFields = computed
      ? {
          parentId: computed.parentId,
          rootId: computed.rootId,
          treePath: computed.treePath,
          depth: computed.depth,
          ancestorIds: computed.ancestorIds,
          childIds: computed.childIds,
          descendantIds: computed.descendantIds,
        }
      : {
          parentId: null,
          rootId: String(category.id),
          treePath: String(category.id),
          depth: 0,
          ancestorIds: [],
          childIds: [],
          descendantIds: [],
        }
    if (applyCategoryHierarchyFields(category, next, now)) {
      dirty = true
    }
  }
  if (dirty) {
    await em.flush()
  }
  return hierarchy
}
