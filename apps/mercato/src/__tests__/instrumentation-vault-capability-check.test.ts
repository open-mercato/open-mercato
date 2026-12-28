describe('Vault capability check startup (D68 R1, T7)', () => {
  const originalEnv = { ...process.env }
  const startVaultCapabilityCheck = jest.fn()

  beforeEach(() => {
    jest.resetModules()
    startVaultCapabilityCheck.mockReset().mockReturnValue(new Promise<void>(() => undefined))
    process.env.NEXT_RUNTIME = 'nodejs'
    process.env.NEXT_PHASE = 'phase-production-server'
    process.env.OM_PROCESS_CONTAINER_ROOT = 'off'
    delete process.env.OM_REQUEST_CONTAINER_MEMO
    delete process.env.TELEMETRY_BACKEND
    jest.doMock('@open-mercato/shared/lib/auth/jwt', () => ({ assertJwtSecretPolicy: jest.fn() }))
    jest.doMock('@open-mercato/shared/lib/encryption/kms', () => ({ startVaultCapabilityCheck, VAULT_CAPABILITY_CHECK_START_DELAY_MS: 5_000 }))
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.resetModules()
    jest.dontMock('@open-mercato/shared/lib/auth/jwt')
    jest.dontMock('@open-mercato/shared/lib/encryption/kms')
  })

  it('starts the check once from the Node.js server runtime and resolves without waiting for it', async () => {
    const { register } = await import('../instrumentation')
    await expect(register()).resolves.toBeUndefined()
    expect(startVaultCapabilityCheck).toHaveBeenCalledTimes(1)
    expect(startVaultCapabilityCheck).toHaveBeenCalledWith({ startDelayMs: 5_000 })
  })

  it.each([
    ['edge', 'phase-production-server'],
    ['nodejs', 'phase-production-build'],
  ])('does not start the check for runtime=%s phase=%s', async (runtime, phase) => {
    process.env.NEXT_RUNTIME = runtime
    process.env.NEXT_PHASE = phase
    const { register } = await import('../instrumentation')
    await register()
    expect(startVaultCapabilityCheck).not.toHaveBeenCalled()
  })
})
