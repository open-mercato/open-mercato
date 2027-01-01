import { registerQueryIndexExcludedEntityTypes } from '../lib/excluded-entity-types'

const EXCLUDED_TYPE = 'excluded_fixture:cli_row'
const INDEXED_TYPE = 'example:todo'
const mockEmitEvent = jest.fn(async () => undefined)
const mockRecordIndexerLog = jest.fn(async () => undefined)
const mockReindexEntity = jest.fn()
let mockEntityIds: string[] = []

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { getKysely: () => ({}), fork: () => ({}) }
      if (name === 'eventBus') return { emitEvent: mockEmitEvent }
      throw new Error(`[internal] not registered: ${name}`)
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/entities/system-entities', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/entities/system-entities'),
  flattenSystemEntityIds: () => mockEntityIds,
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/entityIds'),
  getEntityIds: () => ({}),
}))

jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/indexers/status-log'),
  recordIndexerLog: (...args: unknown[]) => mockRecordIndexerLog(...(args as [])),
}))

jest.mock('../lib/reindexer', () => ({
  ...jest.requireActual('../lib/reindexer'),
  reindexEntity: (...args: unknown[]) => mockReindexEntity(...args),
}))

type Command = { command: string; run: (rest: string[]) => Promise<void> }

async function command(name: string): Promise<Command> {
  const commands = (await import('../cli')).default as Command[]
  const found = commands.find((entry) => entry.command === name)
  if (!found) throw new Error(`[internal] Missing query_index ${name} command`)
  return found
}

describe('query_index CLI all-entity sweeps', () => {
  beforeAll(() => registerQueryIndexExcludedEntityTypes(EXCLUDED_TYPE))

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => jest.restoreAllMocks())

  it.each(['rebuild-all', 'reindex'])('%s leaves an excluded type out of the sweep', async (name) => {
    mockEntityIds = [EXCLUDED_TYPE]
    await (await command(name)).run([])
    expect(console.log).toHaveBeenCalledWith('No entity definitions registered for query indexing.')
    expect(mockReindexEntity).not.toHaveBeenCalled()
    expect(mockRecordIndexerLog).not.toHaveBeenCalled()
  })

  it('purge schedules only indexable types in the sweep and still accepts an excluded type by name', async () => {
    mockEntityIds = [INDEXED_TYPE, EXCLUDED_TYPE]
    const purge = await command('purge')
    await purge.run([])
    expect(mockEmitEvent.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { entityType: INDEXED_TYPE, organizationId: undefined, tenantId: undefined },
    ])
    expect(console.log).toHaveBeenCalledWith('Scheduled purge for 1 entities')
    mockEmitEvent.mockClear()
    await purge.run(['--entity', EXCLUDED_TYPE])
    expect(mockEmitEvent).toHaveBeenCalledWith('query_index.purge', expect.objectContaining({ entityType: EXCLUDED_TYPE }), expect.anything())
  })
})
