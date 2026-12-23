import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import searchCliCommands from '../cli'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/query_index/lib/reindexer', () => ({ reindexEntity: jest.fn(), DEFAULT_REINDEX_PARTITIONS: 1 }))
jest.mock('@open-mercato/core/modules/query_index/lib/coverage', () => ({ writeCoverageCounts: jest.fn() }))

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const recordId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function buildContainer() {
  const closeConnection = jest.fn(async () => {})
  const services: Record<string, unknown> = {
    em: { getConnection: () => ({ close: closeConnection }) },
    searchService: { search: jest.fn(async () => []) },
    searchStrategies: [],
    searchIndexer: { indexRecord: jest.fn(async () => {}) },
    queryEngine: { query: jest.fn(async () => ({ items: [] })) },
  }
  const container = {
    resolve: jest.fn((name: string) => services[name]),
    dispose: jest.fn(async () => {}),
  }
  jest.mocked(createRequestContainer).mockResolvedValue(container as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  return { container, closeConnection }
}

function runCommand(name: string, args: string[]) {
  const command = searchCliCommands.find((entry) => entry.command === name)
  if (!command) throw new Error(`[internal] missing search CLI command ${name}`)
  return command.run(args)
}

describe('search CLI container lifecycle (#11851)', () => {
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.mocked(createRequestContainer).mockReset()
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it.each([
    ['status', []],
    ['query', ['--query', 'acme', '--tenant', tenantId]],
    ['index', ['--entity', 'customers:customer_person_profile', '--record', recordId, '--tenant', tenantId]],
  ])('%s disposes its own container and leaves the shared database connection open', async (name, args) => {
    const { container, closeConnection } = buildContainer()

    await runCommand(name, args)

    expect(container.dispose).toHaveBeenCalledTimes(1)
    expect(closeConnection).not.toHaveBeenCalled()
  })

  it('disposes the container and keeps the original error when the command fails', async () => {
    const { container, closeConnection } = buildContainer()
    const searchService = container.resolve('searchService') as { search: jest.Mock }
    searchService.search.mockRejectedValueOnce(new Error('search backend down'))

    await expect(runCommand('query', ['--query', 'acme', '--tenant', tenantId])).rejects.toThrow('search backend down')

    expect(container.dispose).toHaveBeenCalledTimes(1)
    expect(closeConnection).not.toHaveBeenCalled()
  })

  it('does not fail a finished command when disposing its container fails', async () => {
    const { container } = buildContainer()
    container.dispose.mockRejectedValueOnce(new Error('queue close failed'))

    await expect(runCommand('status', [])).resolves.toBeUndefined()

    expect(container.dispose).toHaveBeenCalledTimes(1)
  })
})
