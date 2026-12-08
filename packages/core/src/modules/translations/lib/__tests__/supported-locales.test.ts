import { AsyncLocalStorage } from 'node:async_hooks'

const getStaffAuthForServerRender = jest.fn()
const createRequestContainer = jest.fn()
const getValue = jest.fn()
const renderCache = new AsyncLocalStorage<Map<() => unknown, unknown>>()

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  cache: (factory: () => unknown) => () => {
    const store = renderCache.getStore()
    if (!store) return factory()
    if (!store.has(factory)) store.set(factory, factory())
    return store.get(factory)
  },
}))

jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({
  getStaffAuthForServerRender: (...args: unknown[]) => getStaffAuthForServerRender(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

import {
  SUPPORTED_LOCALES_CONFIG_MODULE,
  SUPPORTED_LOCALES_CONFIG_NAME,
  resolveTenantSupportedLocales,
} from '../supported-locales'

describe('resolveTenantSupportedLocales', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getStaffAuthForServerRender.mockResolvedValue({ tenantId: 'tenant-1' })
    createRequestContainer.mockResolvedValue({ resolve: () => ({ getValue }) })
    getValue.mockReset().mockResolvedValue(null)
  })

  it('reads the tenant selection scoped to the signed-in tenant', async () => {
    getValue.mockResolvedValue(['en', 'de'])

    await expect(resolveTenantSupportedLocales()).resolves.toEqual(['en', 'de'])
    expect(getValue).toHaveBeenCalledWith(
      SUPPORTED_LOCALES_CONFIG_MODULE,
      SUPPORTED_LOCALES_CONFIG_NAME,
      { defaultValue: null, scope: { tenantId: 'tenant-1' } },
    )
  })

  it('shares successful reads inside one render without sharing across tenants or renders', async () => {
    getValue.mockImplementation(async (_module, _name, options) =>
      options.scope.tenantId === 'tenant-1' ? ['pl'] : ['de'],
    )

    await renderCache.run(new Map(), async () => {
      await expect(Promise.all([resolveTenantSupportedLocales(), resolveTenantSupportedLocales()]))
        .resolves.toEqual([['pl'], ['pl']])
      expect(getValue).toHaveBeenCalledTimes(1)

      getStaffAuthForServerRender.mockResolvedValue({ tenantId: 'tenant-2' })
      await expect(resolveTenantSupportedLocales()).resolves.toEqual(['de'])
      expect(getValue).toHaveBeenCalledTimes(2)
    })

    await renderCache.run(new Map(), async () => {
      await expect(resolveTenantSupportedLocales()).resolves.toEqual(['de'])
      expect(getValue).toHaveBeenCalledTimes(3)
    })
  })

  it('retries a failed config lookup for overlapping consumers in the same render', async () => {
    let failFirstRead = () => {}
    getValue.mockReturnValueOnce(new Promise((_resolve, reject) => {
      failFirstRead = () => reject(new Error('Transient config lookup failure'))
    }))
    getValue.mockResolvedValue(['pl'])

    await renderCache.run(new Map(), async () => {
      const first = resolveTenantSupportedLocales()
      const follower = resolveTenantSupportedLocales()
      await Promise.resolve()
      failFirstRead()
      await expect(Promise.all([first, follower])).resolves.toEqual([null, ['pl']])
    })
    expect(getValue).toHaveBeenCalledTimes(2)
  })

  it('can resolve configured locales after an unavailable auth result in the same render', async () => {
    getStaffAuthForServerRender.mockResolvedValueOnce(null)
    getValue.mockResolvedValue(['de'])

    await renderCache.run(new Map(), async () => {
      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
      await expect(resolveTenantSupportedLocales()).resolves.toEqual(['de'])
    })
    expect(getValue).toHaveBeenCalledTimes(1)
  })

  describe('returns null — "no opinion", leave the served set alone', () => {
    it('for an anonymous request', async () => {
      getStaffAuthForServerRender.mockResolvedValue(null)

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
      // No tenant means no reason to pay for a request container in the root
      // layout, which every anonymous page render goes through.
      expect(createRequestContainer).not.toHaveBeenCalled()
    })

    it('for a session with no tenant', async () => {
      getStaffAuthForServerRender.mockResolvedValue({ sub: 'user-1' })

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
      expect(createRequestContainer).not.toHaveBeenCalled()
    })

    it('when the tenant has never saved a selection', async () => {
      getValue.mockResolvedValue(null)

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })

    it('when the stored value is not an array', async () => {
      getValue.mockResolvedValue('en,de')

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })

    it('when the stored array is empty', async () => {
      getValue.mockResolvedValue([])

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })

    it('when every entry is filtered out as unusable', async () => {
      getValue.mockResolvedValue(['', null, 42, {}])

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })
  })

  it('keeps the usable entries and drops the rest', async () => {
    getValue.mockResolvedValue(['en', '', null, 'de', 7])

    await expect(resolveTenantSupportedLocales()).resolves.toEqual(['en', 'de'])
  })

  describe('never throws — it runs in the root layout', () => {
    it('swallows an auth failure', async () => {
      getStaffAuthForServerRender.mockRejectedValue(new Error('no request context'))

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })

    it('swallows a container that cannot be built yet during boot', async () => {
      createRequestContainer.mockRejectedValue(new Error('orm not initialized'))

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })

    it('swallows a database that is briefly unavailable', async () => {
      getValue.mockRejectedValue(new Error('connection refused'))

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })

    it('swallows a missing moduleConfigService registration', async () => {
      createRequestContainer.mockResolvedValue({
        resolve: () => {
          throw new Error('could not resolve moduleConfigService')
        },
      })

      await expect(resolveTenantSupportedLocales()).resolves.toBeNull()
    })
  })
})
