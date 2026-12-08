import { AsyncLocalStorage } from 'node:async_hooks'
import { registerSupportedLocalesResolver } from '../../i18n/locale-registry'
import { resolveSupportedLocalesForServerRender } from '../../i18n/server-render'
import { getStaffAuthForServerRender } from '../server-render'

const renderCache = new AsyncLocalStorage<Map<() => unknown, unknown>>()
const resolveAuth = jest.fn()

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  cache: (factory: () => unknown) => () => {
    const store = renderCache.getStore()
    if (!store) return factory()
    if (!store.has(factory)) store.set(factory, factory())
    return store.get(factory)
  },
}))

jest.mock('../server', () => ({
  resolveAuthFromCookiesDetailed: () => resolveAuth(),
}))

const auth = { sub: 'staff-1', tenantId: 'tenant-1', orgId: 'org-1', roles: ['staff'] }

describe('Staff render auth and locale resolution', () => {
  beforeEach(() => {
    resolveAuth.mockReset()
    resolveAuth.mockResolvedValue({ auth, status: 'authenticated' })
  })

  afterEach(() => {
    registerSupportedLocalesResolver(null)
  })

  it('shares one canonical resolution and one locale lookup across the same render', async () => {
    const resolveLocales = jest.fn(async () => {
      expect(await getStaffAuthForServerRender()).toEqual(auth)
      return ['pl']
    })
    registerSupportedLocalesResolver(resolveLocales)

    await renderCache.run(new Map(), async () => {
      const [rootLocales, layoutAuth, layoutLocales, pageAuth] = await Promise.all([
        resolveSupportedLocalesForServerRender(),
        getStaffAuthForServerRender(),
        resolveSupportedLocalesForServerRender(),
        getStaffAuthForServerRender(),
      ])
      expect(rootLocales).toEqual(['en', 'pl'])
      expect(layoutLocales).toBe(rootLocales)
      expect(layoutAuth).toEqual(auth)
      expect(pageAuth).toEqual(auth)
      layoutAuth?.roles?.push('another-role')
      expect(pageAuth?.roles).toEqual(['staff'])
    })

    expect(resolveAuth).toHaveBeenCalledTimes(1)
    expect(resolveLocales).toHaveBeenCalledTimes(1)
  })

  it('resolves auth and languages again for the next render', async () => {
    const nextAuth = { ...auth, tenantId: 'tenant-2', orgId: 'org-2' }
    const resolveLocales = jest.fn(async () => {
      const staff = await getStaffAuthForServerRender()
      return staff?.tenantId === nextAuth.tenantId ? ['de'] : ['pl']
    })
    registerSupportedLocalesResolver(resolveLocales)

    await renderCache.run(new Map(), async () => {
      await expect(resolveSupportedLocalesForServerRender()).resolves.toEqual(['en', 'pl'])
      await expect(getStaffAuthForServerRender()).resolves.toEqual(auth)
    })

    resolveAuth.mockResolvedValueOnce({ auth: nextAuth, status: 'authenticated' })

    await renderCache.run(new Map(), async () => {
      await expect(resolveSupportedLocalesForServerRender()).resolves.toEqual(['en', 'de'])
      await expect(getStaffAuthForServerRender()).resolves.toEqual(nextAuth)
    })
    expect(resolveAuth).toHaveBeenCalledTimes(2)
    expect(resolveLocales).toHaveBeenCalledTimes(2)

    resolveAuth.mockResolvedValueOnce({ auth: null, status: 'invalid' })
    await renderCache.run(new Map(), async () => {
      await expect(getStaffAuthForServerRender()).resolves.toBeNull()
    })
    expect(resolveAuth).toHaveBeenCalledTimes(3)
  })

  it('allows another component to retry transient auth failures in the same render', async () => {
    resolveAuth.mockResolvedValueOnce({ auth: null, status: 'error' })

    await renderCache.run(new Map(), async () => {
      await expect(getStaffAuthForServerRender()).resolves.toBeNull()
      await expect(getStaffAuthForServerRender()).resolves.toEqual(auth)
    })
    expect(resolveAuth).toHaveBeenCalledTimes(2)
  })

  it('does not retain auth returned outside a React render', async () => {
    await expect(getStaffAuthForServerRender()).resolves.toEqual(auth)
    resolveAuth.mockResolvedValueOnce({ auth: null, status: 'missing' })
    await expect(getStaffAuthForServerRender()).resolves.toBeNull()
    expect(resolveAuth).toHaveBeenCalledTimes(2)
  })
})
