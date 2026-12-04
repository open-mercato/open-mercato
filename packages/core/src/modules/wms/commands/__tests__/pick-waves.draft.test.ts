/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { PickTask, PickWave, Warehouse } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
  findWithDecryption: (emInstance: { find: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.find(entity, filters),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const WAVE_ID = '44444444-4444-4444-8444-444444444444'

function createStore(tasks: Array<{ id: string; deletedAt: Date | null }> = []) {
  const warehouse = {
    id: WAREHOUSE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    deletedAt: null,
  }
  const waves = new Map<string, Record<string, unknown>>()
  let nextId = 1

  const em = {
    findOne: jest.fn(async (entity: unknown, filters: { id?: string }) => {
      if (entity === Warehouse && filters.id === warehouse.id) return warehouse
      if (entity === PickWave) return waves.get(filters.id ?? '') ?? null
      return null
    }),
    find: jest.fn(async (entity: unknown, filters: { pickWave?: string; deletedAt?: null }) => {
      if (entity !== PickTask) return []
      return tasks.filter((task) => task.deletedAt === null && filters.pickWave === WAVE_ID)
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      const record = {
        ...data,
        id: (data.id as string | undefined) ?? `wave-${nextId++}`,
        createdAt: new Date('2026-12-04T00:00:00.000Z'),
        updatedAt: new Date('2026-12-04T00:00:00.000Z'),
        deletedAt: null,
        status: data.status ?? 'draft',
        priority: data.priority ?? 0,
      }
      waves.set(record.id, record)
      return record
    }),
    persist: jest.fn(() => ({ flush: jest.fn(async () => undefined) })),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return { em, waves }
}

function createCtx(em: ReturnType<typeof createStore>['em']) {
  return {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

function seedWave(store: ReturnType<typeof createStore>, status: string) {
  store.waves.set(WAVE_ID, {
    id: WAVE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    name: 'Morning',
    status,
    priority: 0,
    metadata: null,
    deletedAt: null,
    createdAt: new Date('2026-12-04T00:00:00.000Z'),
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  })
}

describe('draft pick wave CRUD', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../pick-waves')
  })

  it('creates a draft wave and ignores a requested draft status', async () => {
    const store = createStore()
    const result = await commandRegistry.get('wms.pick-waves.create')!.execute!(
      {
        tenantId: TENANT,
        organizationId: ORG,
        warehouseId: WAREHOUSE_ID,
        name: 'Morning',
        status: 'draft',
        priority: 2,
      },
      createCtx(store.em) as never,
    )
    const created = [...store.waves.values()][0]
    expect(result).toEqual({ waveId: created.id })
    expect(created).toEqual(expect.objectContaining({ status: 'draft', priority: 2, name: 'Morning' }))
  })

  it('rejects a non-draft status on create before writing', async () => {
    const store = createStore()
    await expect(
      commandRegistry.get('wms.pick-waves.create')!.execute!(
        {
          tenantId: TENANT,
          organizationId: ORG,
          warehouseId: WAREHOUSE_ID,
          name: 'Morning',
          status: 'released',
        },
        createCtx(store.em) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'invalid_wave_status' } })
    expect(store.em.create).not.toHaveBeenCalled()
  })

  it('updates the name of a draft wave', async () => {
    const store = createStore()
    seedWave(store, 'draft')
    await commandRegistry.get('wms.pick-waves.update')!.execute!(
      { id: WAVE_ID, name: 'Afternoon' },
      createCtx(store.em) as never,
    )
    expect(store.waves.get(WAVE_ID)?.name).toBe('Afternoon')
  })

  it('rejects an update once the wave has left draft', async () => {
    const store = createStore()
    seedWave(store, 'released')
    await expect(
      commandRegistry.get('wms.pick-waves.update')!.execute!(
        { id: WAVE_ID, name: 'Afternoon' },
        createCtx(store.em) as never,
      ),
    ).rejects.toMatchObject({ status: 409, body: { error: 'wave_not_draft' } })
    expect(store.waves.get(WAVE_ID)?.name).toBe('Morning')
  })

  it('rejects setting a non-draft status on a draft wave', async () => {
    const store = createStore()
    seedWave(store, 'draft')
    await expect(
      commandRegistry.get('wms.pick-waves.update')!.execute!(
        { id: WAVE_ID, status: 'released' },
        createCtx(store.em) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'invalid_wave_status' } })
    expect(store.waves.get(WAVE_ID)?.status).toBe('draft')
  })

  it('soft-deletes a draft wave with no tasks', async () => {
    const store = createStore()
    seedWave(store, 'draft')
    await commandRegistry.get('wms.pick-waves.delete')!.execute!(
      { id: WAVE_ID },
      createCtx(store.em) as never,
    )
    expect(store.waves.get(WAVE_ID)?.deletedAt).toBeInstanceOf(Date)
  })

  it.each([
    ['released wave', 'released', []],
    ['draft wave that already has a task', 'draft', [{ id: 'task-1', deletedAt: null }]],
  ])('rejects delete of a %s', async (_label, status, tasks) => {
    const store = createStore(tasks)
    seedWave(store, status)
    await expect(
      commandRegistry.get('wms.pick-waves.delete')!.execute!(
        { id: WAVE_ID },
        createCtx(store.em) as never,
      ),
    ).rejects.toMatchObject({ status: 409, body: { error: 'wave_delete_requires_draft' } })
    expect(store.waves.get(WAVE_ID)?.deletedAt).toBeNull()
  })
})
