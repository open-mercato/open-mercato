import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import type { ModuleEntry } from '../modules'

jest.mock('@open-mercato/telemetry/nextjs-config', () => ({ telemetryServerExternalPackages: [] }), { virtual: true })

function loadModules(): ModuleEntry[] {
  let entries: ModuleEntry[] = []
  jest.isolateModules(() => {
    entries = (require('../modules') as typeof import('../modules')).enabledModules
  })
  return entries
}

describe('monorepo example module registration', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env })
    delete process.env.OM_INTEGRATION_TEST
    delete process.env.OM_ENABLE_EXAMPLE_MODULE
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([undefined, 'false', 'invalid'])('omits both demos when the opt-in is %s', (flag) => {
    if (flag !== undefined) process.env.OM_ENABLE_EXAMPLE_MODULE = flag
    const ids = loadModules().map(({ id }) => id)
    expect(ids).toContain('customers')
    expect(ids).not.toContain('example')
    expect(ids).not.toContain('example_customers_sync')
  })

  it.each(['OM_ENABLE_EXAMPLE_MODULE', 'OM_INTEGRATION_TEST'])('enables both demos with %s', (flag) => {
    process.env[flag] = 'true'
    const modules = loadModules()
    const example = modules.find(({ id }) => id === 'example')
    expect(modules.filter(({ id }) => id === 'example_customers_sync')).toHaveLength(1)
    expect(example?.from).toBe('@app')
    expect(modules.some(({ id }) => id === 'ratelimit_probe')).toBe(flag === 'OM_INTEGRATION_TEST')
    expect(example?.overrides?.nav?.groupOrder).toEqual(
      flag === 'OM_INTEGRATION_TEST' ? ['example.nav.group'] : undefined,
    )

    // ClientBootstrap re-evaluates modules.ts without the server's integration flag.
    jest.isolateModules(() => {
      const config = require('../../next.config').default(PHASE_PRODUCTION_BUILD)
      delete process.env.OM_INTEGRATION_TEST
      process.env.OM_ENABLE_EXAMPLE_MODULE = config.env.OM_ENABLE_EXAMPLE_MODULE
    })
    const clientExample = loadModules().find(({ id }) => id === 'example')
    expect(clientExample?.overrides?.widgets?.injection).toEqual({ 'example:override-probe:widget': null })
  })
})
