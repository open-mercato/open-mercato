import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { GuidedTourState } from '../data/entities'

const findOneWithDecryption = jest.fn()
const emit = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))
jest.mock('../events', () => ({
  emitGuidedToursEvent: (...args: unknown[]) => emit(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import '../commands/tour-state'
import type { SaveTourStateCommandInput, SaveTourStateCommandResult } from '../commands/tour-state'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'

function buildRow(overrides: Partial<GuidedTourState>): GuidedTourState {
  return Object.assign(new GuidedTourState(), {
    id: 'state-1',
    tenantId: TENANT,
    organizationId: ORG,
    userId: USER,
    tourId: 'workflows.first-run',
    tourVersion: 1,
    status: 'in_progress',
    stepKey: 'one',
    startedAt: new Date('2026-12-01T00:00:00.000Z'),
    completedAt: null,
    dismissedAt: null,
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  })
}

function setup(headers: Record<string, string> = {}) {
  const created: GuidedTourState[] = []
  const em = {
    fork: () => em,
    create: (_entity: unknown, data: Partial<GuidedTourState>) => {
      const row = Object.assign(new GuidedTourState(), { id: 'new-state' }, data)
      created.push(row)
      return row
    },
    flush: jest.fn(async () => undefined),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`unexpected ${name}`)
    },
  }
  const ctx = {
    container,
    auth: { sub: USER, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    request: new Request('http://localhost/api/guided_tours/states/x', { method: 'PUT', headers }),
  } as unknown as CommandRuntimeContext
  return { em, ctx, created }
}

async function run(input: SaveTourStateCommandInput, ctx: CommandRuntimeContext): Promise<SaveTourStateCommandResult> {
  const handler = commandRegistry.get<SaveTourStateCommandInput, SaveTourStateCommandResult>('guided_tours.tour_state.save')
  if (!handler) throw new Error('command not registered')
  return handler.execute(input, ctx)
}

describe('guided_tours.tour_state.save', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('is registered as non-undoable', () => {
    expect(commandRegistry.get('guided_tours.tour_state.save')?.isUndoable).toBe(false)
  })

  it('creates a row scoped to the authenticated user and emits started', async () => {
    findOneWithDecryption.mockResolvedValue(null)
    const { ctx, created } = setup()
    const result = await run(
      { tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'one' },
      ctx,
    )
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({ tenantId: TENANT, organizationId: ORG, userId: USER, tourVersion: 1 })
    expect(result.state.status).toBe('in_progress')
    expect(result.state.startedAt).not.toBeNull()
    expect(result.before).toBeNull()
    expect(findOneWithDecryption.mock.calls[0][2]).toMatchObject({
      tenantId: TENANT,
      organizationId: ORG,
      userId: USER,
      tourId: 'workflows.first-run',
      deletedAt: null,
    })
    expect(emit).toHaveBeenCalledWith(
      'guided_tours.tour.started',
      expect.objectContaining({ tourId: 'workflows.first-run', tourVersion: 1, userId: USER }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('emits completed only on the transition', async () => {
    const row = buildRow({})
    findOneWithDecryption.mockResolvedValue(row)
    const { ctx } = setup()
    const result = await run({ tourId: row.tourId, tourVersion: 1, status: 'completed' }, ctx)
    expect(result.state.completedAt).not.toBeNull()
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0][0]).toBe('guided_tours.tour.completed')
    emit.mockClear()
    await run({ tourId: row.tourId, tourVersion: 1, status: 'completed' }, ctx)
    expect(emit).not.toHaveBeenCalled()
  })

  it('emits dismissed with the step key', async () => {
    findOneWithDecryption.mockResolvedValue(buildRow({}))
    const { ctx } = setup()
    const result = await run({ tourId: 'workflows.first-run', tourVersion: 1, status: 'dismissed', stepKey: 'two' }, ctx)
    expect(result.state.dismissedAt).not.toBeNull()
    expect(emit).toHaveBeenCalledWith(
      'guided_tours.tour.dismissed',
      expect.objectContaining({ stepKey: 'two' }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('does not emit when only the step advances', async () => {
    findOneWithDecryption.mockResolvedValue(buildRow({}))
    const { ctx } = setup()
    const result = await run({ tourId: 'workflows.first-run', tourVersion: 1, status: 'in_progress', stepKey: 'two' }, ctx)
    expect(result.state.stepKey).toBe('two')
    expect(emit).not.toHaveBeenCalled()
  })

  it('resets a state saved for an older tour version', async () => {
    findOneWithDecryption.mockResolvedValue(
      buildRow({ tourVersion: 1, status: 'completed', completedAt: new Date('2026-12-02T00:00:00.000Z'), stepKey: 'old' }),
    )
    const { ctx } = setup()
    const result = await run({ tourId: 'workflows.first-run', tourVersion: 2, status: 'in_progress' }, ctx)
    expect(result.state).toMatchObject({ tourVersion: 2, status: 'in_progress', stepKey: null, completedAt: null })
    expect(result.before?.status).toBe('completed')
    expect(emit.mock.calls.map((call) => call[0])).toEqual(['guided_tours.tour.started'])
  })

  it('rejects a stale optimistic lock token with 409', async () => {
    findOneWithDecryption.mockResolvedValue(buildRow({}))
    const { ctx, em } = setup({ [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-11-01T00:00:00.000Z' })
    await expect(run({ tourId: 'workflows.first-run', tourVersion: 1, status: 'completed' }, ctx)).rejects.toMatchObject({
      status: 409,
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects calls without an authenticated user', async () => {
    const { ctx } = setup()
    const anonymous = { ...ctx, auth: null } as CommandRuntimeContext
    await expect(run({ tourId: 'workflows.first-run', tourVersion: 1, status: 'completed' }, anonymous)).rejects.toMatchObject({
      status: 403,
    })
  })
})
