const mockStartApmRuntime = jest.fn()

jest.mock('../bootstrap', () => ({
  startApmRuntime: (...args: unknown[]) => mockStartApmRuntime(...args),
}))

import { register } from '../instrumentation'

const ENV_KEYS = ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_APM', 'OM_APM_ENABLED'] as const

describe('apm instrumentation hook', () => {
  const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

  beforeEach(() => {
    mockStartApmRuntime.mockReset()
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key]
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_APM = 'true'
    delete process.env.OM_APM_ENABLED
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnv[key]
    }
    jest.restoreAllMocks()
  })

  it('starts the server APM runtime when every runtime flag is enabled', async () => {
    await register()
    expect(mockStartApmRuntime).toHaveBeenCalledWith({ role: 'server' })
  })

  it.each([
    ['OM_ENABLE_ENTERPRISE_MODULES', 'false'],
    ['OM_ENABLE_ENTERPRISE_MODULES_APM', 'false'],
    ['OM_APM_ENABLED', 'false'],
  ])('is a no-op when %s=%s', async (key, value) => {
    process.env[key] = value
    await register()
    expect(mockStartApmRuntime).not.toHaveBeenCalled()
  })

  it('fails open on non-fatal startup errors', async () => {
    mockStartApmRuntime.mockRejectedValueOnce(new Error('connect failed'))
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    await expect(register()).resolves.toBeUndefined()
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('exits on fatal startup errors', async () => {
    mockStartApmRuntime.mockRejectedValueOnce(Object.assign(new Error('guard violation'), { isApmStartupFatal: true }))
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    await register()
    expect(stderrSpy).toHaveBeenCalledWith('guard violation\n')
    expect(exitSpy).toHaveBeenCalledWith(1)
  })
})
