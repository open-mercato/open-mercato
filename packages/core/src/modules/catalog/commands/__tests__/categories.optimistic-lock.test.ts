/** @jest-environment node */

export {}

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: jest.fn().mockResolvedValue({}),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, phases: Array<() => unknown | Promise<unknown>>) => {
    for (const phase of phases) await phase()
  },
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    setCustomFieldsIfAny: jest.fn(async () => undefined),
    emitCrudSideEffects: jest.fn(async () => undefined),
    emitCrudUndoSideEffects: jest.fn(async () => undefined),
  }
})

const ORG = '22222222-2222-4222-8222-222222222222'
const TENANT = '33333333-3333-4333-8333-333333333333'
const CAT_FURNITURE = 'aaaa1111-0000-4000-8000-000000000001'
const CAT_LIGHTING = 'aaaa1111-0000-4000-8000-000000000002'
const CAT_DECOR = 'aaaa1111-0000-4000-8000-000000000003'

type CategoryRow = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  slug: string | null
  description: string | null
  parentId: string | null
  rootId: string | null
  treePath: string | null
  depth: number
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
  isActive: boolean
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
}

type CommandLike = {
  id: string
  execute: (input: Record<string, unknown>, ctx: unknown) => Promise<{ categoryId: string }>
  undo?: (args: { logEntry: Record<string, unknown>; ctx: unknown }) => Promise<void>
}

function loadCommands(): Record<string, CommandLike> {
  const commands: Record<string, CommandLike> = {}
  jest.isolateModules(() => {
    require('../categories')
    for (const [cmd] of registerCommand.mock.calls as Array<[CommandLike]>) {
      commands[cmd.id] = cmd
    }
  })
  return commands
}

function syncedRow(id: string, name: string, updatedAt: Date): CategoryRow {
  return {
    id,
    organizationId: ORG,
    tenantId: TENANT,
    name,
    slug: null,
    description: null,
    parentId: null,
    rootId: id,
    treePath: id,
    depth: 0,
    ancestorIds: [],
    childIds: [],
    descendantIds: [],
    isActive: true,
    createdAt: updatedAt,
    updatedAt,
    deletedAt: null,
  }
}

function matches(candidate: CategoryRow, filter: Record<string, unknown>): boolean {
  if (filter.deletedAt === null && candidate.deletedAt) return false
  if (typeof filter.id === 'string' && candidate.id !== filter.id) return false
  if (typeof filter.organizationId === 'string' && candidate.organizationId !== filter.organizationId) return false
  if (typeof filter.tenantId === 'string' && candidate.tenantId !== filter.tenantId) return false
  return true
}

function buildCtx(rows: CategoryRow[]) {
  let createSeq = 0
  const em: Record<string, unknown> = {
    execute: jest.fn(async () => undefined),
    findOne: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) =>
      rows.find((candidate) => matches(candidate, filter)) ?? null,
    ),
    find: jest.fn(async (_entity: unknown, filter: Record<string, unknown>) =>
      rows.filter((candidate) => matches(candidate, filter)),
    ),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => {
      const created: CategoryRow = {
        id: (payload.id as string) ?? `aaaa1111-0000-4000-8000-00000000010${++createSeq}`,
        organizationId: payload.organizationId as string,
        tenantId: payload.tenantId as string,
        name: payload.name as string,
        slug: (payload.slug as string | null) ?? null,
        description: (payload.description as string | null) ?? null,
        parentId: (payload.parentId as string | null) ?? null,
        rootId: (payload.rootId as string | null) ?? null,
        treePath: (payload.treePath as string | null) ?? null,
        depth: (payload.depth as number) ?? 0,
        ancestorIds: (payload.ancestorIds as string[]) ?? [],
        childIds: (payload.childIds as string[]) ?? [],
        descendantIds: (payload.descendantIds as string[]) ?? [],
        isActive: payload.isActive !== false,
        createdAt: (payload.createdAt as Date) ?? new Date(),
        updatedAt: (payload.updatedAt as Date) ?? new Date(),
        deletedAt: (payload.deletedAt as Date | null) ?? null,
      }
      return created
    }),
    persist: jest.fn((entity: CategoryRow) => {
      if (!rows.includes(entity)) rows.push(entity)
    }),
    flush: jest.fn(async () => undefined),
  }
  em.fork = jest.fn(() => em)
  const dataEngine = { markOrmEntityChange: jest.fn(), setCustomFields: jest.fn() }
  return {
    container: {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        return undefined
      }),
    },
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    em,
  }
}

describe('catalog category commands — optimistic-lock preservation for untouched categories', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('keeps untouched categories updatedAt intact when updating another category', async () => {
    const tFurniture = new Date('2026-01-01T10:00:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const rows = [
      syncedRow(CAT_FURNITURE, 'Furniture', tFurniture),
      syncedRow(CAT_LIGHTING, 'Lighting', tLighting),
    ]
    const commands = loadCommands()

    await commands['catalog.categories.update'].execute(
      { id: CAT_FURNITURE, description: 'Sofas and tables' },
      buildCtx(rows),
    )

    expect(rows[0].description).toBe('Sofas and tables')
    expect(rows[1].updatedAt).toBe(tLighting)
  })

  it('keeps untouched categories updatedAt intact when creating a new root category', async () => {
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const rows = [syncedRow(CAT_LIGHTING, 'Lighting', tLighting)]
    const commands = loadCommands()

    await commands['catalog.categories.create'].execute(
      { name: 'Decor', organizationId: ORG, tenantId: TENANT },
      buildCtx(rows),
    )

    expect(rows).toHaveLength(2)
    expect(rows[0].updatedAt).toBe(tLighting)
    expect(rows[1].rootId).toBe(rows[1].id)
    expect(rows[1].treePath).toBe(rows[1].id)
  })

  it('keeps untouched categories updatedAt intact when deleting an unrelated category', async () => {
    const tDecor = new Date('2026-01-01T10:00:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const rows = [
      syncedRow(CAT_DECOR, 'Decor', tDecor),
      syncedRow(CAT_LIGHTING, 'Lighting', tLighting),
    ]
    const commands = loadCommands()

    await commands['catalog.categories.delete'].execute({ id: CAT_DECOR }, buildCtx(rows))

    expect(rows[0].deletedAt).toBeInstanceOf(Date)
    expect(rows[1].updatedAt).toBe(tLighting)
  })

  it('advances updatedAt on custom-field-only update without touching other categories', async () => {
    const tFurniture = new Date('2026-01-01T10:00:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const rows = [
      syncedRow(CAT_FURNITURE, 'Furniture', tFurniture),
      syncedRow(CAT_LIGHTING, 'Lighting', tLighting),
    ]
    const commands = loadCommands()

    await commands['catalog.categories.update'].execute(
      { id: CAT_FURNITURE, cf_tag: 'featured' },
      buildCtx(rows),
    )

    expect(rows[0].updatedAt.getTime()).toBeGreaterThan(tFurniture.getTime())
    expect(rows[1].updatedAt).toBe(tLighting)
  })

  it('keeps untouched categories updatedAt intact during update undo and advances restored custom-field undo', async () => {
    const tFurniture = new Date('2026-01-01T10:00:00.000Z')
    const tLighting = new Date('2026-01-01T09:00:00.000Z')
    const rows = [
      syncedRow(CAT_FURNITURE, 'Furniture', tFurniture),
      syncedRow(CAT_LIGHTING, 'Lighting', tLighting),
    ]
    const commands = loadCommands()
    const baseSnapshot = {
      id: CAT_FURNITURE,
      organizationId: ORG,
      tenantId: TENANT,
      name: 'Furniture',
      slug: null,
      description: null,
      parentId: null,
      rootId: CAT_FURNITURE,
      treePath: CAT_FURNITURE,
      depth: 0,
      ancestorIds: [],
      childIds: [],
      descendantIds: [],
      isActive: true,
      createdAt: tFurniture.toISOString(),
      updatedAt: tFurniture.toISOString(),
    }

    await commands['catalog.categories.update'].undo!({
      ctx: buildCtx(rows),
      logEntry: {
        commandPayload: {
          undo: {
            before: { ...baseSnapshot, custom: { tag: 'old' } },
            after: { ...baseSnapshot, custom: { tag: 'new' } },
          },
        },
      },
    })

    expect(rows[0].updatedAt.getTime()).toBeGreaterThan(tFurniture.getTime())
    expect(rows[1].updatedAt).toBe(tLighting)
  })
})
