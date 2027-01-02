import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'

export type ComputedOrganizationNode = {
  id: string
  tenantId: string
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

export type ComputedHierarchy = {
  map: Map<string, ComputedOrganizationNode>
  ordered: ComputedOrganizationNode[]
}

export async function lockOrganizationHierarchyForTenant(
  em: EntityManager,
  tenantId: string,
): Promise<Organization[]> {
  await em.findOne(
    Tenant,
    { id: tenantId },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
  )
  return em.find(
    Organization,
    { tenant: tenantId as never, deletedAt: null },
    {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      orderBy: { id: 'ASC' },
      refresh: true,
    },
  )
}

type InternalNode = {
  org: Organization
  parentId: string | null
  children: Set<string>
}

function normalizeUuid(value: unknown): string | null {
  if (!value) return null
  const v = String(value).trim()
  if (!v || v.toLowerCase() === 'null' || v.toLowerCase() === 'undefined') return null
  return v
}

export function findOrganizationParentCycle(
  organizations: ReadonlyArray<Pick<Organization, 'id' | 'parentId'>>,
  organizationIds: Iterable<string>,
): string | null {
  const parents = new Map<string, string | null>()
  for (const org of organizations) parents.set(String(org.id), normalizeUuid(org.parentId))
  for (const startId of organizationIds) {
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

export function computeHierarchyForOrganizations(organizations: Organization[], tenantId: string): ComputedHierarchy {
  const nodes = new Map<string, InternalNode>()

  for (const org of organizations) {
    const id = String(org.id)
    const node: InternalNode = {
      org,
      parentId: normalizeUuid(org.parentId),
      children: new Set<string>(),
    }
    nodes.set(id, node)
  }

  // Establish child relationships (ignore missing parents or self-references)
  for (const [id, node] of nodes) {
    const parentId = node.parentId
    if (!parentId || parentId === id) {
      node.parentId = null
      continue
    }
    const parent = nodes.get(parentId)
    if (!parent) {
      node.parentId = null
      continue
    }
    parent.children.add(id)
  }

  const computed = new Map<string, ComputedOrganizationNode>()
  const orderedIds: string[] = []
  const orderedSet = new Set<string>()
  const visited = new Set<string>()

  function walk(nodeId: string, ancestors: string[]): string[] {
    if (ancestors.includes(nodeId)) {
      // Cycle detected; break by treating as root
      const orgName = nodes.get(nodeId)?.org.name || ''
      computed.set(nodeId, {
        id: nodeId,
        tenantId,
        name: orgName,
        pathLabel: orgName,
        parentId: null,
        depth: 0,
        rootId: nodeId,
        treePath: nodeId,
        ancestorIds: [],
        childIds: [],
        descendantIds: [],
        isActive: nodes.get(nodeId)?.org.isActive ?? true,
      })
      if (!orderedSet.has(nodeId)) {
        orderedIds.push(nodeId)
        orderedSet.add(nodeId)
      }
      visited.add(nodeId)
      return []
    }

    const node = nodes.get(nodeId)
    if (!node) return []

    visited.add(nodeId)
    const org = node.org
    const id = String(org.id)
    const nextAncestors = [...ancestors, id]
    if (!orderedSet.has(id)) {
      orderedIds.push(id)
      orderedSet.add(id)
    }
    const childIds = Array.from(node.children)
      .filter((childId) => nodes.has(childId))
      .sort((a, b) => {
        const an = nodes.get(a)!.org.name.toLowerCase()
        const bn = nodes.get(b)!.org.name.toLowerCase()
        if (an === bn) return a.localeCompare(b)
        return an.localeCompare(bn)
      })

    const descendantIds: string[] = []
    for (const childId of childIds) {
      const desc = walk(childId, nextAncestors)
      descendantIds.push(childId, ...desc)
    }

    const ancestorIds = ancestors
    const depth = ancestorIds.length
    const rootId = ancestorIds.length ? ancestorIds[0] : id
    const treePath = nextAncestors.join('/')
    const ancestorNames = ancestors
      .map((ancestorId) => nodes.get(ancestorId)?.org.name)
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
    const pathLabel = [...ancestorNames, org.name].join(' / ')

    const computedNode: ComputedOrganizationNode = {
      id,
      tenantId,
      name: org.name,
      pathLabel,
      parentId: node.parentId,
      depth,
      rootId,
      treePath,
      ancestorIds,
      childIds,
      descendantIds,
      isActive: !!org.isActive,
    }
    computed.set(id, computedNode)
    return descendantIds
  }

  // Walk roots first (nodes without parent or whose parent is missing)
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

  // Handle orphaned nodes or cycles not reached above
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
    .filter((node): node is ComputedOrganizationNode => !!node)

  return { map: computed, ordered }
}

export async function rebuildHierarchyForTenant(em: EntityManager, tenantId: string): Promise<ComputedHierarchy> {
  const organizations = await em.find(Organization, { tenant: tenantId as any, deletedAt: null }, { orderBy: { name: 'ASC' } })
  const hierarchy = computeHierarchyForOrganizations(organizations, tenantId)
  const now = new Date()

  for (const org of organizations) {
    const computed = hierarchy.map.get(String(org.id))
    const target = computed ?? {
      parentId: null,
      rootId: String(org.id),
      treePath: String(org.id),
      depth: 0,
      ancestorIds: [],
      childIds: [],
      descendantIds: [],
    }
    const equalIds = (stored: string[] | null | undefined, expected: string[]) =>
      Array.isArray(stored) && stored.length === expected.length && stored.every((id, index) => id === expected[index])
    if (
      org.parentId === target.parentId &&
      org.rootId === target.rootId &&
      org.treePath === target.treePath &&
      org.depth === target.depth &&
      equalIds(org.ancestorIds, target.ancestorIds) &&
      equalIds(org.childIds, target.childIds) &&
      equalIds(org.descendantIds, target.descendantIds)
    ) continue
    org.parentId = target.parentId
    org.rootId = target.rootId
    org.treePath = target.treePath
    org.depth = target.depth
    org.ancestorIds = target.ancestorIds
    org.childIds = target.childIds
    org.descendantIds = target.descendantIds
    org.updatedAt = now
  }

  await em.flush()
  return hierarchy
}
