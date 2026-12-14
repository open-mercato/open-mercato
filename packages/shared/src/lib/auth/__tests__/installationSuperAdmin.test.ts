import {
  INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY,
  checkLiveInstallationSuperAdmin,
} from '../installationSuperAdmin'

describe('checkLiveInstallationSuperAdmin', () => {
  const auth = { sub: '11111111-1111-4111-8111-111111111111', isSuperAdmin: true } as never

  it('fails closed when container or checker registration is unavailable', async () => {
    await expect(checkLiveInstallationSuperAdmin(null, auth)).resolves.toBe(false)
    await expect(
      checkLiveInstallationSuperAdmin(
        {
          hasRegistration: () => false,
          resolve: jest.fn(),
        },
        auth,
      ),
    ).resolves.toBe(false)
  })

  it('fails closed when the checker throws', async () => {
    await expect(
      checkLiveInstallationSuperAdmin(
        {
          hasRegistration: () => true,
          resolve: () => async () => {
            throw new Error('db down')
          },
        },
        auth,
      ),
    ).resolves.toBe(false)
  })

  it('delegates to the registered checker and returns true only for strict true', async () => {
    const checker = jest.fn(async () => true)
    const resolve = jest.fn((key: string) => {
      if (key === INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY) return checker
      throw new Error(`unexpected key: ${key}`)
    })
    await expect(
      checkLiveInstallationSuperAdmin({ hasRegistration: () => true, resolve }, auth),
    ).resolves.toBe(true)
    expect(checker).toHaveBeenCalledWith(auth)
  })
})
