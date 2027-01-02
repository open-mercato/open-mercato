jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown, options: unknown) =>
    em.find(entity, filters, options),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    em.findOne(entity, filters),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, phases: Array<() => unknown>) => {
    for (const phase of phases) await phase()
  },
}))

jest.mock('../shared', () => ({
  ...jest.requireActual<typeof import('../shared')>('../shared'),
  ensureDictionaryEntry: jest.fn(async () => null),
  invalidateDictionaryKindCaches: jest.fn(async () => {}),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CustomerPipeline, CustomerPipelineStage } from '../../data/entities'
import '../pipeline-stages'

const ids = {
  tenant: '550e8400-e29b-41d4-a716-446655440001',
  organization: '550e8400-e29b-41d4-a716-446655440002',
  user: '550e8400-e29b-41d4-a716-446655440003',
  pipeline: '550e8400-e29b-41d4-a716-446655440010',
  created: '550e8400-e29b-41d4-a716-446655440099',
}

type StageRow = { id: string; label: string; order: number; updatedAt?: Date }

function createHarness(stageOrders: Array<[label: string, order: number]>) {
  const stages: StageRow[] = stageOrders.map(([label, order], index) => ({
    id: `550e8400-e29b-41d4-a716-4466554400${20 + index}`,
    label,
    order,
  }))
  const created: StageRow[] = []
  const em = {
    fork: () => em,
    findOne: jest.fn(async (entity: unknown) =>
      entity === CustomerPipeline
        ? { id: ids.pipeline, tenantId: ids.tenant, organizationId: ids.organization }
        : null),
    find: jest.fn(async (entity: unknown) =>
      entity === CustomerPipelineStage ? [...stages].sort((left, right) => left.order - right.order) : []),
    create: jest.fn((_entity: unknown, values: Omit<StageRow, 'id'>) => {
      const row = { id: ids.created, ...values }
      created.push(row)
      return row
    }),
    persist: jest.fn(),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`[internal] Unexpected dependency ${name}`)
    },
  } as unknown as CommandRuntimeContext['container']
  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: ids.user, tenantId: ids.tenant, orgId: ids.organization },
    selectedOrganizationId: ids.organization,
    organizationScope: null,
    organizationIds: [ids.organization],
  }
  const board = () =>
    [...stages, ...created].sort((left, right) => left.order - right.order).map((row) => row.label)
  const orders = () => [...stages, ...created].map((row) => row.order).sort((left, right) => left - right)
  return { ctx, board, orders }
}

async function createStage(ctx: CommandRuntimeContext, order?: number) {
  const handler = commandRegistry.get('customers.pipeline-stages.create')
  if (!handler) throw new Error('[internal] Missing customers.pipeline-stages.create')
  await handler.execute(
    {
      tenantId: ids.tenant,
      organizationId: ids.organization,
      pipelineId: ids.pipeline,
      label: 'New',
      ...(order === undefined ? {} : { order }),
    },
    ctx,
  )
}

describe('customers.pipeline-stages.create position', () => {
  it('appends after the last stage when stored orders have gaps', async () => {
    // Stages left after deleting the 2nd and 4th of five.
    const harness = createHarness([['A', 0], ['C', 2], ['E', 4]])

    await createStage(harness.ctx)

    expect(harness.board()).toEqual(['A', 'C', 'E', 'New'])
    expect(new Set(harness.orders()).size).toBe(4)
  })

  it('inserts at the requested list position when stored orders have gaps', async () => {
    const harness = createHarness([['A', 0], ['C', 2], ['E', 4]])

    await createStage(harness.ctx, 2)

    expect(harness.board()).toEqual(['A', 'C', 'New', 'E'])
    expect(new Set(harness.orders()).size).toBe(4)
  })

  it('keeps the stored orders of a gap-free pipeline unchanged', async () => {
    const appended = createHarness([['A', 0], ['B', 1], ['C', 2]])
    await createStage(appended.ctx)
    expect(appended.board()).toEqual(['A', 'B', 'C', 'New'])
    expect(appended.orders()).toEqual([0, 1, 2, 3])

    const inserted = createHarness([['A', 0], ['B', 1], ['C', 2]])
    await createStage(inserted.ctx, 1)
    expect(inserted.board()).toEqual(['A', 'New', 'B', 'C'])
    expect(inserted.orders()).toEqual([0, 1, 2, 3])
  })
})
