import { AsyncLocalStorage } from 'node:async_hooks'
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
  resolveAuthFromCookiesDetailed: (...args: unknown[]) => resolveAuth(...args),
}))

const auth = { sub: 'staff-1', tenantId: 'tenant-1', orgId: 'org-1', roles: ['staff'] }

describe('Staff server-render auth', () => {
  beforeEach(() => {
    resolveAuth.mockReset()
    resolveAuth.mockResolvedValue({ auth, status: 'authenticated' })
  })

  it('shares canonical resolution while keeping each consumer’s principal independent', async () => {
    await renderCache.run(new Map(), async () => {
      const [layoutAuth, pageAuth] = await Promise.all([
        getStaffAuthForServerRender(),
        getStaffAuthForServerRender(),
      ])
      expect(layoutAuth).toEqual(auth)
      expect(pageAuth).toEqual(auth)
      layoutAuth?.roles?.push('another-role')
      expect(pageAuth?.roles).toEqual(['staff'])
    })
    expect(resolveAuth).toHaveBeenCalledTimes(1)
  })

  it('revalidates each new render and respects a revoked session', async () => {
    const nextAuth = { ...auth, tenantId: 'tenant-2', orgId: 'org-2' }
    await renderCache.run(new Map(), async () => {
      await expect(getStaffAuthForServerRender()).resolves.toEqual(auth)
    })

    resolveAuth.mockResolvedValueOnce({ auth: nextAuth, status: 'authenticated' })
    await renderCache.run(new Map(), async () => {
      await expect(getStaffAuthForServerRender()).resolves.toEqual(nextAuth)
    })

    resolveAuth.mockResolvedValueOnce({ auth: null, status: 'invalid' })
    await renderCache.run(new Map(), async () => {
      await expect(Promise.all([getStaffAuthForServerRender(), getStaffAuthForServerRender()])).resolves.toEqual([null, null])
    })
    expect(resolveAuth).toHaveBeenCalledTimes(3)
  })

  it('allows later consumers to retry transient auth failures', async () => {
    resolveAuth.mockResolvedValueOnce({ auth: null, status: 'error' })
    await renderCache.run(new Map(), async () => {
      await expect(getStaffAuthForServerRender()).resolves.toBeNull()
      await expect(getStaffAuthForServerRender()).resolves.toEqual(auth)
    })
    expect(resolveAuth).toHaveBeenCalledTimes(2)
  })

  it('retries a failed shared read once for overlapping consumers', async () => {
    let completeFirstRead = () => {}
    resolveAuth.mockReturnValueOnce(new Promise((resolve) => {
      completeFirstRead = () => resolve({ auth: null, status: 'error' })
    }))

    await renderCache.run(new Map(), async () => {
      const first = getStaffAuthForServerRender()
      const followers = [getStaffAuthForServerRender(), getStaffAuthForServerRender()]
      expect(resolveAuth).toHaveBeenCalledTimes(1)
      completeFirstRead()
      await expect(Promise.all([first, ...followers])).resolves.toEqual([null, auth, auth])
    })
    expect(resolveAuth).toHaveBeenCalledTimes(2)
  })

  it('stops after one shared retry if the transient error persists', async () => {
    resolveAuth.mockResolvedValue({ auth: null, status: 'error' })
    await renderCache.run(new Map(), async () => {
      await expect(Promise.all([
        getStaffAuthForServerRender(),
        getStaffAuthForServerRender(),
        getStaffAuthForServerRender(),
      ])).resolves.toEqual([null, null, null])
    })
    expect(resolveAuth).toHaveBeenCalledTimes(2)
  })

  it('does not retain auth returned outside a React render', async () => {
    await expect(getStaffAuthForServerRender()).resolves.toEqual(auth)
    resolveAuth.mockResolvedValueOnce({ auth: null, status: 'missing' })
    await expect(getStaffAuthForServerRender()).resolves.toBeNull()
    expect(resolveAuth).toHaveBeenCalledTimes(2)
  })

  it('forwards an injected request container to resolveAuthFromCookiesDetailed', async () => {
    const fakeContainer = { resolve: jest.fn() } as any
    await renderCache.run(new Map(), async () => {
      await expect(getStaffAuthForServerRender(fakeContainer)).resolves.toEqual(auth)
    })
    expect(resolveAuth).toHaveBeenCalledWith(fakeContainer)
  })
})
