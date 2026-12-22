import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript-js'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

describe.each([
  '../instrumentation',
  '../../../../packages/create-app/template/src/instrumentation',
])('configured password verification startup (%s)', (instrumentationPath) => {
  let env: NodeJS.ProcessEnv
  let registrationResolved: boolean
  const stderrWrite = jest.fn<boolean, [string]>()
  const exit = jest.fn<never, [number]>()
  const prepare = jest.fn<Promise<void>, []>()
  const getPasswordHasher = jest.fn(() => ({ prepare }))
  const assertTenantEncryptionKeyConfigured = jest.fn<void, []>()
  const initializeProcessContainer = jest.fn<Promise<null>, []>()
  const dispose = jest.fn<Promise<void>, []>()
  const createRequestContainer = jest.fn<Promise<{ dispose: typeof dispose }>, []>()
  const bootstrap = jest.fn<void, []>()
  const halted = new Error('[internal] intercepted process exit')
  const failureMessage = '[internal] Password verification startup preparation failed; check configuration and adapter readiness.\n'
  const modules: Record<string, unknown> = {
    '@open-mercato/shared/lib/boolean': { parseBooleanWithDefault },
    './bootstrap-api': { bootstrap },
    '@open-mercato/shared/lib/telemetry/runtime': { isTelemetryBackendEnabled: () => false },
    '@open-mercato/shared/lib/auth/jwt': { assertJwtSecretPolicy: jest.fn() },
    '@open-mercato/shared/lib/encryption/keyRequirement': { assertTenantEncryptionKeyConfigured },
    '@open-mercato/shared/lib/auth/passwordHasher': { getPasswordHasher },
    '@open-mercato/shared/lib/di/container': { initializeProcessContainer, createRequestContainer },
    '@open-mercato/queue/driver-runtime': { initializeQueueProviders: jest.fn() },
    '@open-mercato/scheduler/trigger-provider': { initializeSchedulerTriggerProviders: jest.fn() },
    '@open-mercato/shared/lib/ratelimit/provider': { setRateLimitProviderRegistrations: jest.fn(), prepareRateLimitProviderSelection: jest.fn() },
    '@open-mercato/shared/lib/ratelimit/admission': { readSelectedRateLimitAdmissionProviderId: () => null },
    '@open-mercato/events/transport': { initializeEventTransports: jest.fn() },
    '@open-mercato/shared/lib/encryption/kms': { startVaultCapabilityCheck: jest.fn() },
    '@/.mercato/generated/queue-providers.generated': { queueProviders: [], queueRouteQualifications: [] },
    '@/.mercato/generated/scheduler-providers.generated': { schedulerProviders: [] },
    '@/.mercato/generated/rate-limit-providers.generated': { rateLimitProviders: [] },
    '@/.mercato/generated/event-transport-providers.generated': { eventTransportProviders: [] },
    '@/.mercato/generated/vector-providers.generated': { vectorProviders: [] },
    '@/.mercato/generated/fulltext-providers.generated': { fulltextProviders: [] },
    '@/.mercato/generated/enabled-module-ids.generated': { enabledModuleIds: [] },
  }
  const sourcePath = path.resolve(__dirname, `${instrumentationPath}.ts`)
  const compiled = ts.transpileModule(readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: sourcePath,
  }).outputText

  function loadRegister() {
    const published: { register?: () => Promise<void> } = {}
    runInNewContext(compiled, {
      exports: published,
      Error,
      process: { env, stderr: { write: stderrWrite }, exit },
      require: (specifier: string) => {
        if (!(specifier in modules)) throw new Error(`[internal] Unexpected startup test dependency: ${specifier}`)
        return modules[specifier]
      },
    }, { filename: sourcePath })
    if (!published.register) throw new Error('[internal] Startup test did not load register')
    const register = published.register
    return async () => {
      await register()
      registrationResolved = true
    }
  }

  beforeEach(() => {
    env = { NEXT_RUNTIME: 'nodejs', NEXT_PHASE: 'phase-production-server', TELEMETRY_BACKEND: '' }
    registrationResolved = false
    prepare.mockReset().mockResolvedValue(undefined)
    getPasswordHasher.mockReset().mockReturnValue({ prepare })
    assertTenantEncryptionKeyConfigured.mockReset()
    initializeProcessContainer.mockReset().mockResolvedValue(null)
    dispose.mockReset().mockResolvedValue(undefined)
    createRequestContainer.mockReset().mockResolvedValue({ dispose })
    bootstrap.mockReset()
    stderrWrite.mockReset().mockReturnValue(true)
    exit.mockReset().mockImplementation(() => { throw halted })
  })

  it('awaits final selected-hasher preparation and disposes its DI scope before readiness', async () => {
    env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    let release: (() => void) | undefined
    prepare.mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
    const register = loadRegister()
    const pending = register()
    const observed = pending.catch((error: unknown) => error)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(createRequestContainer).toHaveBeenCalledTimes(1)
    expect(prepare).toHaveBeenCalledWith()
    expect(dispose).not.toHaveBeenCalled()
    expect(registrationResolved).toBe(false)
    release?.()
    expect(await observed).toBeUndefined()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(registrationResolved).toBe(true)
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(dispose.mock.invocationCallOrder[0])
  })

  it('awaits readiness-scope disposal before publishing readiness', async () => {
    env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    let releaseDisposal: (() => void) | undefined
    dispose.mockImplementation(() => new Promise<void>((resolve) => { releaseDisposal = resolve }))
    const register = loadRegister()
    const observed = register().catch((error: unknown) => error)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(registrationResolved).toBe(false)
    releaseDisposal?.()
    expect(await observed).toBeUndefined()
    expect(registrationResolved).toBe(true)
  })

  it('selects the custom hasher only after asynchronous application registration completes', async () => {
    env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    const customPrepare = jest.fn<Promise<void>, []>().mockResolvedValue(undefined)
    let releaseRegistration: (() => void) | undefined
    createRequestContainer.mockImplementation(async () => {
      await new Promise<void>((resolve) => { releaseRegistration = resolve })
      getPasswordHasher.mockReturnValue({ prepare: customPrepare })
      return { dispose }
    })
    const register = loadRegister()
    const pending = register()
    const observed = pending.catch((error: unknown) => error)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(getPasswordHasher).not.toHaveBeenCalled()
    expect(registrationResolved).toBe(false)
    releaseRegistration?.()
    expect(await observed).toBeUndefined()
    expect(registrationResolved).toBe(true)
    expect(customPrepare).toHaveBeenCalledTimes(1)
    expect(prepare).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('prepares the final caller override after process-container initialization', async () => {
    env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    env.OM_PROCESS_CONTAINER_ROOT = 'true'
    const rootPrepare = jest.fn<Promise<void>, []>().mockResolvedValue(undefined)
    const callerPrepare = jest.fn<Promise<void>, []>().mockResolvedValue(undefined)
    initializeProcessContainer.mockImplementation(async () => {
      getPasswordHasher.mockReturnValue({ prepare: rootPrepare })
      return null
    })
    createRequestContainer.mockImplementation(async () => {
      getPasswordHasher.mockReturnValue({ prepare: callerPrepare })
      return { dispose }
    })
    const register = loadRegister()
    await register()
    expect(initializeProcessContainer).toHaveBeenCalledTimes(1)
    expect(initializeProcessContainer.mock.invocationCallOrder[0]).toBeLessThan(createRequestContainer.mock.invocationCallOrder[0])
    expect(callerPrepare).toHaveBeenCalledTimes(1)
    expect(rootPrepare).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(registrationResolved).toBe(true)
  })

  it('does not initialize DI or passwords after the earlier tenant encryption guard refuses startup', async () => {
    env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    const error = new Error('[internal] encryption policy refuses startup')
    assertTenantEncryptionKeyConfigured.mockImplementation(() => { throw error })
    const register = loadRegister()
    await expect(register()).rejects.toBe(halted)
    expect(assertTenantEncryptionKeyConfigured).toHaveBeenCalledTimes(1)
    expect(stderrWrite).toHaveBeenCalledWith(`${error.message}\n`)
    expect(exit).toHaveBeenCalledWith(1)
    expect(bootstrap).not.toHaveBeenCalled()
    expect(initializeProcessContainer).not.toHaveBeenCalled()
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(getPasswordHasher).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(registrationResolved).toBe(false)
  })

  it('refuses an opted-in custom adapter without preparation support after registration', async () => {
    env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    createRequestContainer.mockImplementation(async () => {
      getPasswordHasher.mockReturnValue({} as ReturnType<typeof getPasswordHasher>)
      return { dispose }
    })
    const register = loadRegister()
    await expect(register()).rejects.toBe(halted)
    expect(stderrWrite).toHaveBeenCalledWith(failureMessage)
    expect(exit).toHaveBeenCalledWith(1)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(registrationResolved).toBe(false)
  })

  it.each(['configuration', 'adapter', 'registration', 'process registration', 'disposal'])('emits a value-free diagnostic on %s failure', async (failure) => {
    env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    const error = new Error('[internal] PRIVATE_CONFIGURATION_OR_ADAPTER_SENTINEL')
    if (failure === 'configuration') getPasswordHasher.mockImplementation(() => { throw error })
    if (failure === 'adapter') prepare.mockRejectedValue(error)
    if (failure === 'registration') createRequestContainer.mockRejectedValue(error)
    if (failure === 'process registration') {
      env.OM_PROCESS_CONTAINER_ROOT = 'true'
      initializeProcessContainer.mockRejectedValue(error)
    }
    if (failure === 'disposal') dispose.mockRejectedValue(error)
    const register = loadRegister()
    await expect(register()).rejects.toBe(halted)
    expect(stderrWrite).toHaveBeenCalledTimes(1)
    expect(stderrWrite).toHaveBeenCalledWith(failureMessage)
    expect(exit).toHaveBeenCalledWith(1)
    expect(registrationResolved).toBe(false)
    if (failure === 'configuration' || failure === 'adapter' || failure === 'disposal') expect(dispose).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['nodejs', 'phase-production-server', undefined],
    ['nodejs', 'phase-production-build', '{}'],
    ['edge', 'phase-production-server', '{}'],
  ])('preserves legacy, build and edge paths for %s/%s/%s', async (runtime, phase, schedule) => {
    env.NEXT_RUNTIME = runtime
    env.NEXT_PHASE = phase
    if (schedule !== undefined) env.OM_PASSWORD_VERIFY_SCHEDULE = schedule
    const register = loadRegister()
    await register()
    expect(getPasswordHasher).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('preserves legacy process-container initialization without preparing passwords', async () => {
    env.OM_PROCESS_CONTAINER_ROOT = 'true'
    const register = loadRegister()
    await register()
    expect(initializeProcessContainer).toHaveBeenCalledTimes(1)
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(getPasswordHasher).not.toHaveBeenCalled()
  })

  it('preserves legacy process-container failure behavior when no schedule is configured', async () => {
    env.OM_PROCESS_CONTAINER_ROOT = 'true'
    const error = new Error('[internal] legacy process-container failure')
    initializeProcessContainer.mockRejectedValue(error)
    const register = loadRegister()
    await expect(register()).rejects.toBe(error)
    expect(stderrWrite).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
    expect(getPasswordHasher).not.toHaveBeenCalled()
  })
})
