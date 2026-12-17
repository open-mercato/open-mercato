import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import {
  reindexEntity,
  isTenantlessReindexTarget,
} from '@open-mercato/core/modules/query_index/lib/reindexer'
import { writeCoverageCounts } from '@open-mercato/core/modules/query_index/lib/coverage'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
import searchCliCommands from '../cli'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/query_index/lib/reindexer', () => ({
  reindexEntity: jest.fn(),
  isTenantlessReindexTarget: jest.fn(async () => false),
  DEFAULT_REINDEX_PARTITIONS: 1,
}))
jest.mock('@open-mercato/core/modules/query_index/lib/coverage', () => ({ writeCoverageCounts: jest.fn() }))
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({ recordIndexerLog: jest.fn(async () => {}) }))
jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({ recordIndexerError: jest.fn(async () => {}) }))

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function runCommand(name: string, args: string[]) {
  const command = searchCliCommands.find((entry) => entry.command === name)
  if (!command) throw new Error(`[internal] missing search CLI command ${name}`)
  return command.run(args)
}

function buildContainers(enabledEntities: string[]) {
  const purgeEntity = jest.fn(async () => {})
  const emitEvent = jest.fn(async () => {})
  const em = { getKysely: jest.fn() }
  const eventBus = { emitEvent }
  const searchIndexer = {
    listEnabledEntities: jest.fn(() => enabledEntities),
    purgeEntity,
  }
  const services: Record<string, unknown> = {
    em,
    eventBus,
    searchIndexer,
  }
  const createContainer = () => ({
    resolve: jest.fn((name: string) => services[name]),
    dispose: jest.fn(async () => {}),
  })

  jest.mocked(createRequestContainer).mockImplementation(async () =>
    createContainer() as unknown as Awaited<ReturnType<typeof createRequestContainer>>,
  )

  return { em, eventBus, emitEvent, searchIndexer, purgeEntity }
}

describe('search reindex CLI (#11826)', () => {
  let previousEntityIds: ReturnType<typeof getEntityIds>
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    previousEntityIds = getEntityIds(false)
    jest.clearAllMocks()
    jest.mocked(isTenantlessReindexTarget).mockResolvedValue(false)
    jest.mocked(reindexEntity).mockResolvedValue({
      processed: 5,
      total: 5,
      tenantScopes: [TENANT_ID],
      scopes: [{ tenantId: TENANT_ID, organizationId: null }],
    })
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    registerEntityIds(previousEntityIds)
    logSpy.mockRestore()
    warnSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('reindexes all registered selectable entities while enabling vector purge and events only for search.ts-enabled entities', async () => {
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
      sales: {
        sales_channel: 'sales:sales_channel',
      },
      query_index: {
        search_token: 'query_index:search_token',
      },
    })

    const { eventBus, purgeEntity } = buildContainers(['customers:customer_person_profile'])

    await runCommand('reindex', ['--tenant', TENANT_ID, '--org', ORG_ID, '--purgeFirst', '--partitions', '1'])

    const calls = jest.mocked(reindexEntity).mock.calls.map(([, opts]) => opts)
    expect(calls.map((opts) => opts.entityType)).toEqual([
      'customers:customer_entity',
      'customers:customer_person_profile',
      'sales:sales_channel',
    ])

    const entityCall = calls.find((opts) => opts.entityType === 'customers:customer_entity')
    expect(entityCall?.emitVectorizeEvents).toBe(false)
    expect(entityCall?.skipVectorOrphanPrune).toBe(true)
    expect(entityCall?.eventBus).toBeUndefined()

    const channelCall = calls.find((opts) => opts.entityType === 'sales:sales_channel')
    expect(channelCall?.emitVectorizeEvents).toBe(false)
    expect(channelCall?.eventBus).toBeUndefined()

    const profileCall = calls.find((opts) => opts.entityType === 'customers:customer_person_profile')
    expect(profileCall?.emitVectorizeEvents).toBe(true)
    expect(profileCall?.skipVectorOrphanPrune).toBe(false)
    expect(profileCall?.eventBus).toBe(eventBus)

    expect(purgeEntity).toHaveBeenCalledTimes(1)
    expect(purgeEntity).toHaveBeenCalledWith({
      entityId: 'customers:customer_person_profile',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(writeCoverageCounts).toHaveBeenCalledTimes(2)

    const logInputs = jest.mocked(recordIndexerLog).mock.calls.map(([, input]) => input)
    expect(logInputs.find((entry) => entry.entityType === 'customers:customer_entity')?.source).toBe('query_index')
    expect(logInputs.find((entry) => entry.entityType === 'customers:customer_person_profile')?.source).toBe('vector')
  })

  it('reindexes a single search.ts-enabled entity via --entity with vector purge and vector events', async () => {
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
    })

    const { eventBus, purgeEntity } = buildContainers(['customers:customer_person_profile'])

    await runCommand('reindex', [
      '--tenant',
      TENANT_ID,
      '--entity',
      'customers:customer_person_profile',
      '--purgeFirst',
      '--partitions',
      '1',
    ])

    expect(reindexEntity).toHaveBeenCalledTimes(1)
    const [, opts] = jest.mocked(reindexEntity).mock.calls[0]!
    expect(opts.entityType).toBe('customers:customer_person_profile')
    expect(opts.emitVectorizeEvents).toBe(true)
    expect(opts.eventBus).toBe(eventBus)
    expect(purgeEntity).toHaveBeenCalledWith({
      entityId: 'customers:customer_person_profile',
      tenantId: TENANT_ID,
      organizationId: undefined,
    })
  })

  it('warns and records refusal when reindexEntity refuses a target', async () => {
    registerEntityIds({
      auth: {
        tenant: 'auth:tenant',
      },
    })
    jest.mocked(reindexEntity).mockResolvedValueOnce({
      processed: 0,
      total: 0,
      tenantScopes: [],
      scopes: [],
      refused: 'no-tenant-column',
    })

    buildContainers([])

    await runCommand('reindex', ['--tenant', TENANT_ID, '--entity', 'auth:tenant', '--partitions', '1'])

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('auth:tenant: reindex REFUSED'))
    expect(recordIndexerLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        source: 'query_index',
        level: 'warn',
        entityType: 'auth:tenant',
        details: expect.objectContaining({ refused: ['no-tenant-column'] }),
      }),
    )
  })

  it('attributes errors on non-vector entities to query_index with the active entity type', async () => {
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
      },
    })
    jest.mocked(reindexEntity).mockRejectedValueOnce(new Error('db unavailable'))

    buildContainers([])

    await expect(
      runCommand('reindex', ['--tenant', TENANT_ID, '--partitions', '1']),
    ).rejects.toThrow('db unavailable')

    expect(recordIndexerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        source: 'query_index',
        entityType: 'customers:customer_entity',
      }),
    )
  })

  it('reindexes a single non-search.ts entity via --entity without vector purge or vector events', async () => {
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
      },
    })

    const { purgeEntity } = buildContainers(['customers:customer_person_profile'])

    await runCommand('reindex', [
      '--tenant',
      TENANT_ID,
      '--entity',
      'customers:customer_entity',
      '--purgeFirst',
      '--partitions',
      '1',
    ])

    expect(reindexEntity).toHaveBeenCalledTimes(1)
    const [, opts] = jest.mocked(reindexEntity).mock.calls[0]!
    expect(opts.entityType).toBe('customers:customer_entity')
    expect(opts.emitVectorizeEvents).toBe(false)
    expect(opts.eventBus).toBeUndefined()
    expect(purgeEntity).not.toHaveBeenCalled()
    expect(writeCoverageCounts).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('rejects an unregistered entity passed to --entity without invoking reindexEntity', async () => {
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
      },
    })

    buildContainers([])

    await runCommand('reindex', ['--tenant', TENANT_ID, '--entity', 'unknown:entity'])

    expect(reindexEntity).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith('Entity unknown:entity is not registered for search reindexing.')
  })

  it('skips tenant-less entities during a tenant-scoped full sweep', async () => {
    registerEntityIds({
      auth: {
        tenant: 'auth:tenant',
      },
      customers: {
        customer_entity: 'customers:customer_entity',
      },
    })
    jest.mocked(isTenantlessReindexTarget).mockImplementation(async (_em, entityType) => entityType === 'auth:tenant')

    buildContainers([])

    await runCommand('reindex', ['--tenant', TENANT_ID, '--partitions', '1'])

    const reindexedEntities = jest.mocked(reindexEntity).mock.calls.map(([, opts]) => opts.entityType)
    expect(reindexedEntities).toEqual(['customers:customer_entity'])
  })

  it('documents full registered entity coverage in reindex-help and help output', async () => {
    await runCommand('reindex-help', [])
    const reindexHelpOutput = logSpy.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(reindexHelpOutput).toContain('all registered entities')
    expect(reindexHelpOutput).toContain('vector embedding jobs for entities')
    expect(reindexHelpOutput).toContain('POST /api/search/reindex')
    expect(reindexHelpOutput).not.toContain('come from `yarn mercato query_index reindex`')

    logSpy.mockClear()
    await runCommand('help', [])
    const helpOutput = logSpy.mock.calls.map((args) => args.join(' ')).join('\n')
    expect(helpOutput).toContain('all registered entities')
    expect(helpOutput).toContain('POST /api/search/reindex')
    expect(helpOutput).not.toContain('list-search tokens need `yarn mercato query_index reindex`')
  })
})
