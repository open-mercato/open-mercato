import type { CatalogProductCategory } from '../../data/entities'
import {
  computeHierarchyForCategories,
  rebuildCategoryHierarchyForOrganization,
} from '../categoryHierarchy'

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'

const scope = { tenantId: TENANT_ID, organizationId: ORG_ID, isActive: true }

function category(id: string, name: string, parentId: string | null = null): CatalogProductCategory {
  return { ...scope, id, name, parentId } as unknown as CatalogProductCategory
}

describe('computeHierarchyForCategories', () => {
  it('orders siblings alphabetically by name regardless of their ids', () => {
    const { map, ordered } = computeHierarchyForCategories([
      category('root', 'Root'),
      category('a-id', 'Zebra', 'root'),
      category('m-id', 'apple', 'root'),
      category('z-id', 'Mango', 'root'),
    ])

    expect(map.get('root')?.childIds).toEqual(['m-id', 'z-id', 'a-id'])
    expect(ordered.map((node) => node.name)).toEqual(['Root', 'apple', 'Mango', 'Zebra'])
  })

  it('falls back to the id when sibling names match case-insensitively', () => {
    const { map } = computeHierarchyForCategories([
      category('root', 'Root'),
      category('b-id', 'Shoes', 'root'),
      category('a-id', 'shoes', 'root'),
    ])

    expect(map.get('root')?.childIds).toEqual(['a-id', 'b-id'])
  })
})

type MockCategory = {
  id: string
  tenantId: string
  organizationId: string
  name: string
  parentId: string | null
  rootId: string | null
  treePath: string | null
  depth: number
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
  isActive: boolean
  updatedAt: Date
}

function syncedCategory(
  id: string,
  overrides: Partial<MockCategory> & { name?: string; updatedAt: Date },
): MockCategory {
  return {
    id,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    name: overrides.name ?? id,
    parentId: overrides.parentId !== undefined ? overrides.parentId : null,
    rootId: overrides.rootId !== undefined ? overrides.rootId : id,
    treePath: overrides.treePath !== undefined ? overrides.treePath : id,
    depth: overrides.depth ?? 0,
    ancestorIds: overrides.ancestorIds ?? [],
    childIds: overrides.childIds ?? [],
    descendantIds: overrides.descendantIds ?? [],
    isActive: overrides.isActive ?? true,
    updatedAt: overrides.updatedAt,
  }
}

function mockEm(rows: MockCategory[]) {
  return {
    find: jest.fn(async () => rows as unknown as CatalogProductCategory[]),
    flush: jest.fn(async () => {}),
  }
}

describe('rebuildCategoryHierarchyForOrganization — selective updates', () => {
  it('preserves updatedAt and skips flush when no category hierarchy fields changed', async () => {
    const tFurniture = new Date('2026-01-01T10:00:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const furniture = syncedCategory('cat-furniture', { name: 'Furniture', updatedAt: tFurniture })
    const lighting = syncedCategory('cat-lighting', { name: 'Lighting', updatedAt: tLighting })
    const em = mockEm([furniture, lighting])

    await rebuildCategoryHierarchyForOrganization(em as never, ORG_ID, TENANT_ID)

    expect(em.flush).not.toHaveBeenCalled()
    expect(furniture.updatedAt).toBe(tFurniture)
    expect(lighting.updatedAt).toBe(tLighting)
  })

  it('updates only a newly created root category and preserves untouched roots', async () => {
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const tDecor = new Date('2026-01-01T10:00:00.000Z')
    const lighting = syncedCategory('cat-lighting', { name: 'Lighting', updatedAt: tLighting })
    const decor = syncedCategory('cat-decor', {
      name: 'Decor',
      rootId: null,
      treePath: null,
      updatedAt: tDecor,
    })
    const em = mockEm([decor, lighting])

    await rebuildCategoryHierarchyForOrganization(em as never, ORG_ID, TENANT_ID)

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(lighting.updatedAt).toBe(tLighting)
    expect(decor.rootId).toBe('cat-decor')
    expect(decor.treePath).toBe('cat-decor')
    expect(decor.updatedAt.getTime()).toBeGreaterThan(tDecor.getTime())
  })

  it('updates only the new child and its ancestors while leaving siblings and unrelated roots untouched', async () => {
    const tFurniture = new Date('2026-01-01T08:00:00.000Z')
    const tTables = new Date('2026-01-01T08:30:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const tChairs = new Date('2026-01-01T10:00:00.000Z')

    const furniture = syncedCategory('cat-furniture', {
      name: 'Furniture',
      childIds: ['cat-tables'],
      descendantIds: ['cat-tables'],
      updatedAt: tFurniture,
    })
    const tables = syncedCategory('cat-tables', {
      name: 'Tables',
      parentId: 'cat-furniture',
      rootId: 'cat-furniture',
      treePath: 'cat-furniture/cat-tables',
      depth: 1,
      ancestorIds: ['cat-furniture'],
      updatedAt: tTables,
    })
    const lighting = syncedCategory('cat-lighting', { name: 'Lighting', updatedAt: tLighting })
    const chairs = syncedCategory('cat-chairs', {
      name: 'Chairs',
      parentId: 'cat-furniture',
      rootId: null,
      treePath: null,
      updatedAt: tChairs,
    })
    const em = mockEm([chairs, furniture, lighting, tables])

    await rebuildCategoryHierarchyForOrganization(em as never, ORG_ID, TENANT_ID)

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(furniture.childIds).toEqual(['cat-chairs', 'cat-tables'])
    expect(furniture.descendantIds).toEqual(['cat-chairs', 'cat-tables'])
    expect(furniture.updatedAt.getTime()).toBeGreaterThan(tFurniture.getTime())
    expect(chairs.rootId).toBe('cat-furniture')
    expect(chairs.treePath).toBe('cat-furniture/cat-chairs')
    expect(chairs.depth).toBe(1)
    expect(chairs.ancestorIds).toEqual(['cat-furniture'])
    expect(chairs.updatedAt.getTime()).toBeGreaterThan(tChairs.getTime())
    expect(tables.updatedAt).toBe(tTables)
    expect(lighting.updatedAt).toBe(tLighting)
  })

  it('updates only affected branches on reparenting and preserves unrelated branches and untouched siblings', async () => {
    const tFurniture = new Date('2026-01-01T08:00:00.000Z')
    const tTables = new Date('2026-01-01T08:15:00.000Z')
    const tChairs = new Date('2026-01-01T08:30:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const tDecor = new Date('2026-01-01T09:30:00.000Z')

    const furniture = syncedCategory('cat-furniture', {
      name: 'Furniture',
      childIds: ['cat-chairs', 'cat-tables'],
      descendantIds: ['cat-chairs', 'cat-tables'],
      updatedAt: tFurniture,
    })
    const tables = syncedCategory('cat-tables', {
      name: 'Tables',
      parentId: 'cat-furniture',
      rootId: 'cat-furniture',
      treePath: 'cat-furniture/cat-tables',
      depth: 1,
      ancestorIds: ['cat-furniture'],
      updatedAt: tTables,
    })
    // Chairs has already had parentId moved to cat-lighting before rebuild runs
    const chairs = syncedCategory('cat-chairs', {
      name: 'Chairs',
      parentId: 'cat-lighting',
      rootId: 'cat-furniture',
      treePath: 'cat-furniture/cat-chairs',
      depth: 1,
      ancestorIds: ['cat-furniture'],
      updatedAt: tChairs,
    })
    const lighting = syncedCategory('cat-lighting', { name: 'Lighting', updatedAt: tLighting })
    const decor = syncedCategory('cat-decor', { name: 'Decor', updatedAt: tDecor })
    const em = mockEm([chairs, decor, furniture, lighting, tables])

    await rebuildCategoryHierarchyForOrganization(em as never, ORG_ID, TENANT_ID)

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(furniture.childIds).toEqual(['cat-tables'])
    expect(furniture.descendantIds).toEqual(['cat-tables'])
    expect(furniture.updatedAt.getTime()).toBeGreaterThan(tFurniture.getTime())
    expect(lighting.childIds).toEqual(['cat-chairs'])
    expect(lighting.descendantIds).toEqual(['cat-chairs'])
    expect(lighting.updatedAt.getTime()).toBeGreaterThan(tLighting.getTime())
    expect(chairs.rootId).toBe('cat-lighting')
    expect(chairs.treePath).toBe('cat-lighting/cat-chairs')
    expect(chairs.ancestorIds).toEqual(['cat-lighting'])
    expect(chairs.updatedAt.getTime()).toBeGreaterThan(tChairs.getTime())
    expect(tables.updatedAt).toBe(tTables)
    expect(decor.updatedAt).toBe(tDecor)
  })

  it('promotes orphaned children when a parent is deleted while keeping unrelated roots untouched', async () => {
    const tChairs = new Date('2026-01-01T08:30:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')

    const chairs = syncedCategory('cat-chairs', {
      name: 'Chairs',
      parentId: 'cat-deleted-parent',
      rootId: 'cat-deleted-parent',
      treePath: 'cat-deleted-parent/cat-chairs',
      depth: 1,
      ancestorIds: ['cat-deleted-parent'],
      updatedAt: tChairs,
    })
    const lighting = syncedCategory('cat-lighting', { name: 'Lighting', updatedAt: tLighting })
    const em = mockEm([chairs, lighting])

    await rebuildCategoryHierarchyForOrganization(em as never, ORG_ID, TENANT_ID)

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(chairs.parentId).toBeNull()
    expect(chairs.rootId).toBe('cat-chairs')
    expect(chairs.treePath).toBe('cat-chairs')
    expect(chairs.depth).toBe(0)
    expect(chairs.ancestorIds).toEqual([])
    expect(chairs.updatedAt.getTime()).toBeGreaterThan(tChairs.getTime())
    expect(lighting.updatedAt).toBe(tLighting)
  })

  it('repairs cyclic rows without modifying unrelated healthy categories', async () => {
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const tA = new Date('2026-01-01T08:00:00.000Z')
    const tB = new Date('2026-01-01T08:00:00.000Z')

    const lighting = syncedCategory('cat-lighting', { name: 'Lighting', updatedAt: tLighting })
    const catA = syncedCategory('cat-a', { name: 'A', parentId: 'cat-b', updatedAt: tA })
    const catB = syncedCategory('cat-b', { name: 'B', parentId: 'cat-a', updatedAt: tB })
    const em = mockEm([catA, catB, lighting])

    await rebuildCategoryHierarchyForOrganization(em as never, ORG_ID, TENANT_ID)

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(catA.parentId).toBeNull()
    expect(catA.descendantIds).toEqual(['cat-b'])
    expect(catB.parentId).toBe('cat-a')
    expect(catB.ancestorIds).toEqual(['cat-a'])
    expect(lighting.updatedAt).toBe(tLighting)
  })
})
