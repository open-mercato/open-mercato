import { PassThrough, Readable } from 'node:stream'
import { registerCliModules, resolveEnvBootstrapOptions, run } from '../mercato'
import { resolveCliBootstrapMode } from '../lib/cli-bootstrap-mode'
import { selectDeployProvider } from '../lib/deploy/providers'
import { runRailwayDeploy } from '../lib/deploy/railway'
import { runVercelDeploy } from '../lib/deploy/vercel'

jest.mock('../lib/deploy/railway', () => ({ runRailwayDeploy: jest.fn() }))
jest.mock('../lib/deploy/vercel', () => ({ runVercelDeploy: jest.fn() }))
jest.mock('../lib/deploy/providers', () => ({
  ...jest.requireActual('../lib/deploy/providers'),
  selectDeployProvider: jest.fn(),
}))

const pick = jest.mocked(selectDeployProvider)
const ttyProperties = [process.stdin, process.stdout].map((stream) => ({
  stream,
  descriptor: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
}))

function setTerminal(enabled: boolean) {
  for (const { stream } of ttyProperties) Object.defineProperty(stream, 'isTTY', { value: enabled, configurable: true })
}

describe('deployment provider selection', () => {
  beforeEach(() => {
    registerCliModules([])
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation()
    jest.spyOn(console, 'error').mockImplementation()
    setTerminal(false)
  })

  afterEach(() => {
    for (const { stream, descriptor } of ttyProperties) {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor)
      else Reflect.deleteProperty(stream, 'isTTY')
    }
    jest.restoreAllMocks()
  })

  it('lists both providers on help without bootstrap, environment creation, or prompting', async () => {
    const argv = ['node', 'mercato', 'deploy', '--help']
    expect(resolveCliBootstrapMode(argv)).toBe('none')
    expect(resolveEnvBootstrapOptions(argv.slice(2))).toEqual({ quiet: true, createIfMissing: false })
    expect(await run(argv)).toBe(0)
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/railway.*vercel/))
    expect(pick).not.toHaveBeenCalled()
  })

  it('requires an explicit provider without a terminal', async () => {
    expect(await run(['node', 'mercato', 'deploy', '--dry-run'])).toBe(1)
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/railway.*vercel/))
    expect(pick).not.toHaveBeenCalled()
  })

  it('passes arguments directly to the selected provider without echoing credentials', async () => {
    const args = ['--dry-run', '--token', 'synthetic-secret']
    expect(await run(['node', 'mercato', 'deploy', 'vercel', ...args])).toBe(0)
    expect(runVercelDeploy).toHaveBeenCalledWith(args)
    expect(await run(['node', 'mercato', 'deploy', 'railway', ...args])).toBe(0)
    expect(runRailwayDeploy).toHaveBeenCalledWith(args)
    expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain('synthetic-secret')
    expect(pick).not.toHaveBeenCalled()
  })

  it('preserves explicit provider help and selects the Vercel plan when invoked bare', async () => {
    expect(await run(['node', 'mercato', 'deploy', 'vercel', '-h'])).toBe(0)
    expect(runVercelDeploy).toHaveBeenCalledWith(['-h'])
    setTerminal(true)
    pick.mockResolvedValueOnce('vercel')
    expect(await run(['node', 'mercato', 'deploy'])).toBe(0)
    expect(runVercelDeploy).toHaveBeenLastCalledWith(['--dry-run'])
  })

  it('forwards flags from the picker unchanged to Railway and cancels without dispatch', async () => {
    setTerminal(true)
    pick.mockResolvedValueOnce('railway').mockResolvedValueOnce(undefined)
    expect(await run(['node', 'mercato', 'deploy', '--dry-run'])).toBe(0)
    expect(runRailwayDeploy).toHaveBeenCalledWith(['--dry-run'])
    expect(await run(['node', 'mercato', 'deploy'])).toBe(0)
    expect(runRailwayDeploy).toHaveBeenCalledTimes(1)
    expect(runVercelDeploy).not.toHaveBeenCalled()
  })

  it.each([['2', 'vercel'], ['Railway', 'railway'], ['q', undefined]])('reads terminal selection %s', async (choice, expected) => {
    const { selectDeployProvider: select } = jest.requireActual<typeof import('../lib/deploy/providers')>('../lib/deploy/providers')
    await expect(select(Readable.from([`${choice}\n`]), new PassThrough())).resolves.toBe(expected)
  })
})
