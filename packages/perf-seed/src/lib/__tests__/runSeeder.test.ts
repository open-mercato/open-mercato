import { spawnSync } from 'node:child_process'
import path from 'node:path'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const callOrder: string[] = []

const mockInstallNextSubpathResolveHook = jest.fn(() => callOrder.push('installNextSubpathResolveHook'))
const mockGetAppDir = jest.fn(() => '/tmp/mock-app-dir')
const mockLoadAppEnv = jest.fn(async () => { callOrder.push('loadAppEnv') })
const mockBootstrapQueueProviders = jest.fn(async () => { callOrder.push('bootstrapQueueProviders') })
const mockBootstrapSchedulerTriggerProviders = jest.fn(async () => { callOrder.push('bootstrapSchedulerTriggerProviders') })
const mockBootstrapEventTransportProviders = jest.fn(async () => { callOrder.push('bootstrapEventTransportProviders') })
const mockBootstrapVectorStoreProviders = jest.fn(async () => { callOrder.push('bootstrapVectorStoreProviders') })
const mockBootstrapFromAppRoot = jest.fn(async () => { callOrder.push('bootstrapFromAppRoot') })
const mockRunDatabaseCliCommand = jest.fn(async () => { callOrder.push('runDatabaseCliCommand') })
const mockCloseSchedulerTriggerProviders = jest.fn(async () => { callOrder.push('closeSchedulerTriggerProviders') })
const mockCloseQueueProviders = jest.fn(async () => { callOrder.push('closeQueueProviders') })
const mockFlushBeforeExit = jest.fn(async () => { callOrder.push('flushBeforeExit') })
const mockCloseEventTransports = jest.fn(async () => { callOrder.push('closeEventTransports') })

jest.mock('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook', () => ({
  installNextSubpathResolveHook: mockInstallNextSubpathResolveHook,
}))
jest.mock('@open-mercato/cli/lib/resolver', () => ({
  createResolver: () => ({ getAppDir: mockGetAppDir }),
}))
jest.mock('@open-mercato/cli/lib/load-env', () => ({
  loadAppEnv: mockLoadAppEnv,
}))
jest.mock('@open-mercato/cli/lib/queue-provider-manifest', () => ({
  bootstrapQueueProviders: mockBootstrapQueueProviders,
}))
jest.mock('@open-mercato/cli/lib/scheduler-provider-manifest', () => ({
  bootstrapSchedulerTriggerProviders: mockBootstrapSchedulerTriggerProviders,
}))
jest.mock('@open-mercato/cli/lib/event-transport-manifest', () => ({
  bootstrapEventTransportProviders: mockBootstrapEventTransportProviders,
}))
jest.mock('@open-mercato/cli/lib/vector-provider-manifest', () => ({
  bootstrapVectorStoreProviders: mockBootstrapVectorStoreProviders,
}))
jest.mock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
  bootstrapFromAppRoot: mockBootstrapFromAppRoot,
}))
jest.mock('@open-mercato/shared/lib/db/cli', () => ({
  runDatabaseCliCommand: mockRunDatabaseCliCommand,
}))
jest.mock('@open-mercato/scheduler/trigger-provider', () => ({
  closeSchedulerTriggerProviders: mockCloseSchedulerTriggerProviders,
}))
jest.mock('@open-mercato/queue/driver-runtime', () => ({
  closeQueueProviders: mockCloseQueueProviders,
}))
jest.mock('@open-mercato/cli/lib/flush-before-exit', () => ({
  flushBeforeExit: mockFlushBeforeExit,
}))
jest.mock('@open-mercato/events/transport', () => ({
  closeEventTransports: mockCloseEventTransports,
}))

import { runSeeder } from '../runSeeder'

describe('runSeeder', () => {
  const originalExitCode = process.exitCode
  let chdirSpy: jest.SpyInstance

  beforeEach(() => {
    callOrder.length = 0
    jest.clearAllMocks()
    process.exitCode = undefined
    chdirSpy = jest.spyOn(process, 'chdir').mockImplementation(() => {})
  })

  afterEach(() => {
    chdirSpy.mockRestore()
    process.exitCode = originalExitCode
  })

  it('loads a lazy seeder command only after bootstrapFromAppRoot completes', async () => {
    const command: ModuleCli = {
      command: 'messages',
      databaseAccess: 'tenant-or-maintenance',
      run: jest.fn(async () => {}),
    }

    const code = await runSeeder(
      async () => {
        callOrder.push('loadSeederCommand')
        return command
      },
      ['--dry-run'],
      'perf-seed:messages',
    )

    expect(code).toBe(0)
    expect(mockRunDatabaseCliCommand).toHaveBeenCalledWith(command, ['--dry-run'], 'perf-seed:messages')
    expect(callOrder.indexOf('bootstrapFromAppRoot')).toBeGreaterThan(-1)
    expect(callOrder.indexOf('loadSeederCommand')).toBeGreaterThan(callOrder.indexOf('bootstrapFromAppRoot'))
    expect(callOrder.indexOf('runDatabaseCliCommand')).toBeGreaterThan(callOrder.indexOf('loadSeederCommand'))
    expect(callOrder.indexOf('closeEventTransports')).toBeGreaterThan(callOrder.indexOf('runDatabaseCliCommand'))
  })

  it('still closes runtime when the lazy command loader throws', async () => {
    await expect(
      runSeeder(
        async () => {
          throw new Error('loader boom')
        },
        [],
        'perf-seed:broken',
      ),
    ).rejects.toThrow('loader boom')

    expect(mockRunDatabaseCliCommand).not.toHaveBeenCalled()
    expect(mockCloseSchedulerTriggerProviders).toHaveBeenCalledTimes(1)
    expect(mockCloseQueueProviders).toHaveBeenCalledTimes(1)
    expect(mockFlushBeforeExit).toHaveBeenCalledTimes(1)
    expect(mockCloseEventTransports).toHaveBeenCalledTimes(1)
  })
})

describe('perf-seed CLI entrypoint', () => {
  it('runs directly under plain node and rejects unknown suites with exit code 2', () => {
    const cliPath = path.resolve(__dirname, '../../cli.ts')
    const result = spawnSync(process.execPath, [cliPath, 'unknown-suite'], {
      encoding: 'utf8',
      timeout: 15_000,
    })

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Usage: yarn perf:seed <messages|catalog|customers|sales|staff|warranty_claims|wms|ledger>')
  })
})
