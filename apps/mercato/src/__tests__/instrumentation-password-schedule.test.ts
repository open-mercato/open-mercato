describe.each([
  '../instrumentation',
  '../../../../packages/create-app/template/src/instrumentation',
])('configured password verification startup (%s)', (instrumentationPath) => {
  const originalEnv = { ...process.env }
  const prepare = jest.fn<Promise<void>, []>()
  const getPasswordHasher = jest.fn(() => ({ prepare }))
  const assertEncryptionKeyPolicy = jest.fn<void, []>()
  const laterStartup = jest.fn<Promise<void>, []>()
  const halted = new Error('[internal] intercepted process exit')

  beforeEach(() => {
    jest.resetModules()
    prepare.mockReset().mockResolvedValue(undefined)
    assertEncryptionKeyPolicy.mockReset()
    getPasswordHasher.mockReset().mockReturnValue({ prepare })
    laterStartup.mockReset().mockRejectedValue(new Error('[internal] stop after password startup'))
    process.env.NEXT_RUNTIME = 'nodejs'
    process.env.NEXT_PHASE = 'phase-production-server'
    process.env.TELEMETRY_BACKEND = 'otlp'
    delete process.env.OM_PASSWORD_VERIFY_SCHEDULE
    jest.doMock('@open-mercato/shared/lib/auth/jwt', () => ({ assertJwtSecretPolicy: jest.fn() }))
    jest.doMock('@open-mercato/shared/lib/encryption/keyPolicy', () => ({ assertEncryptionKeyPolicy }))
    jest.doMock('@open-mercato/shared/lib/auth/passwordHasher', () => ({ getPasswordHasher }))
    jest.doMock('@open-mercato/telemetry/nextjs', () => ({ registerTelemetryForNextjs: laterStartup }))
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    jest.spyOn(process, 'exit').mockImplementation(() => { throw halted })
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
    jest.resetModules()
    jest.dontMock('@open-mercato/shared/lib/auth/jwt')
    jest.dontMock('@open-mercato/shared/lib/auth/passwordHasher')
    jest.dontMock('@open-mercato/shared/lib/encryption/keyPolicy')
    jest.dontMock('@open-mercato/telemetry/nextjs')
  })

  it('awaits the configured full schedule before later startup can run', async () => {
    process.env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    let release: (() => void) | undefined
    prepare.mockImplementation(() => new Promise<void>((resolve) => { release = resolve }))
    const { register } = await import(instrumentationPath)
    const pending = register()
    const observed = expect(pending).rejects.toBe(halted)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(getPasswordHasher).toHaveBeenCalledTimes(1)
    expect(prepare).toHaveBeenCalledWith()
    expect(laterStartup).not.toHaveBeenCalled()
    expect(process.exit).not.toHaveBeenCalled()
    release?.()
    await observed
    expect(laterStartup).toHaveBeenCalledTimes(1)
  })

  it('does not prepare passwords or start later services when the earlier encryption policy refuses startup', async () => {
    process.env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    const error = new Error('[internal] encryption policy refuses startup')
    assertEncryptionKeyPolicy.mockImplementation(() => { throw error })
    const { register } = await import(instrumentationPath)
    await expect(register()).rejects.toBe(halted)
    expect(process.stderr.write).toHaveBeenCalledWith(`${error.message}\n`)
    expect(process.exit).toHaveBeenCalledWith(1)
    expect(getPasswordHasher).not.toHaveBeenCalled()
    expect(laterStartup).not.toHaveBeenCalled()
  })

  it('refuses an opted-in custom adapter without startup preparation support', async () => {
    process.env.OM_PASSWORD_VERIFY_SCHEDULE = '{}'
    getPasswordHasher.mockReturnValue({} as ReturnType<typeof getPasswordHasher>)
    const { register } = await import(instrumentationPath)
    await expect(register()).rejects.toBe(halted)
    expect(process.exit).toHaveBeenCalledWith(1)
    expect(laterStartup).not.toHaveBeenCalled()
  })

  it.each(['configuration', 'native capability'])('exits before readiness on %s failure', async (failure) => {
    process.env.OM_PASSWORD_VERIFY_SCHEDULE = failure === 'configuration' ? '' : '{}'
    const error = new Error('[internal] password schedule cannot prepare')
    if (failure === 'configuration') getPasswordHasher.mockImplementation(() => { throw error })
    else prepare.mockRejectedValue(error)
    const { register } = await import(instrumentationPath)
    await expect(register()).rejects.toBe(halted)
    expect(process.exit).toHaveBeenCalledWith(1)
    expect(laterStartup).not.toHaveBeenCalled()
  })

  it.each([
    ['nodejs', 'phase-production-server', undefined],
    ['nodejs', 'phase-production-build', '{}'],
    ['edge', 'phase-production-server', '{}'],
  ])('preserves legacy, build and edge paths for %s/%s/%s', async (runtime, phase, schedule) => {
    process.env.NEXT_RUNTIME = runtime
    process.env.NEXT_PHASE = phase
    if (schedule !== undefined) process.env.OM_PASSWORD_VERIFY_SCHEDULE = schedule
    const { register } = await import(instrumentationPath)
    if (runtime === 'nodejs') await expect(register()).rejects.toBe(halted)
    else await expect(register()).resolves.toBeUndefined()
    expect(getPasswordHasher).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })
})
