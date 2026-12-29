import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { registerDateLocaleSettingsScopeResolver } from '@open-mercato/shared/lib/date-locale/registry'
import { resolveDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/resolve'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { bindRequestScopeContainer, getRequestScopeContainer, runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { resolveStaffRenderSettings } from '../staff-render-settings'

let mockRenderCache = new WeakMap<() => unknown, unknown>()

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  cache: (callback: () => unknown) => () => {
    if (!mockRenderCache.has(callback)) mockRenderCache.set(callback, callback())
    return mockRenderCache.get(callback)
  },
}))

jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({
  getStaffAuthForServerRender: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

const tenantId = 'tenant-1'
const userId = 'user-1'
const auth = jest.mocked(getStaffAuthForServerRender)
const acquire = jest.mocked(createRequestContainer)

describe('staff render settings boundary', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockRenderCache = new WeakMap()
  })

  afterEach(() => registerDateLocaleSettingsScopeResolver(null))

  it('shares one auth read, acquisition and scoped lookup across concurrent layout calls', async () => {
    const dispose = jest.fn(async () => {})
    const container = { resolve: jest.fn(), dispose } as unknown as Awaited<ReturnType<typeof acquire>>
    const settings = resolveDateLocaleSettings({ tenant: { timeZone: 'Europe/Warsaw' } })
    const resolveForScope = jest.fn(async () => settings)
    registerDateLocaleSettingsScopeResolver(resolveForScope)
    acquire.mockImplementation(async () => {
      bindRequestScopeContainer(container)
      return container
    })
    auth.mockResolvedValue({ tenantId, sub: userId, orgId: null })

    const [root, backend] = await Promise.all([resolveStaffRenderSettings(), resolveStaffRenderSettings()])

    expect(root.dateLocaleSettings).toBe(settings)
    expect(backend).toBe(root)
    expect(auth).toHaveBeenCalledTimes(1)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(resolveForScope).toHaveBeenCalledTimes(1)
    expect(resolveForScope).toHaveBeenCalledWith(container, { tenantId, userId })
    expect(dispose).toHaveBeenCalledTimes(1)

    mockRenderCache = new WeakMap()
    await resolveStaffRenderSettings()
    expect(acquire).toHaveBeenCalledTimes(2)
  })

  it('uses the environment defaults without acquiring a container for an anonymous render', async () => {
    auth.mockResolvedValue(null)
    await expect(resolveStaffRenderSettings()).resolves.toEqual({
      auth: null,
      dateLocaleSettings: resolveDateLocaleSettings({}),
    })
    expect(acquire).not.toHaveBeenCalled()
  })

  it('treats a render without a cookie scope as anonymous', async () => {
    auth.mockRejectedValue(new Error('cookies called outside a request scope'))

    await expect(resolveStaffRenderSettings()).resolves.toMatchObject({ auth: null })
    expect(acquire).not.toHaveBeenCalled()
  })

  it('resolves tenant settings without a personal lookup for an API key', async () => {
    const container = { resolve: jest.fn() } as unknown as Awaited<ReturnType<typeof acquire>>
    const resolveForScope = jest.fn(async () => resolveDateLocaleSettings({}))
    registerDateLocaleSettingsScopeResolver(resolveForScope)
    auth.mockResolvedValue({ tenantId, sub: 'api_key:example', orgId: null, isApiKey: true })
    acquire.mockResolvedValue(container)

    await resolveStaffRenderSettings()

    expect(resolveForScope).toHaveBeenCalledWith(container, { tenantId, userId: null })
  })

  it('uses the environment defaults if the settings acquisition fails', async () => {
    auth.mockResolvedValue({ tenantId, sub: userId, orgId: null })
    acquire.mockRejectedValue(new Error('database unavailable'))
    await expect(resolveStaffRenderSettings()).resolves.toMatchObject({
      dateLocaleSettings: resolveDateLocaleSettings({}),
    })
  })

  it('reuses an outer owned request scope container and leaves disposal to the outer scope', async () => {
    const dispose = jest.fn(async () => {})
    const container = { resolve: jest.fn(), dispose } as unknown as Awaited<ReturnType<typeof acquire>>
    const settings = resolveDateLocaleSettings({ tenant: { timeZone: 'Europe/Warsaw' } })
    const resolveForScope = jest.fn(async () => settings)
    registerDateLocaleSettingsScopeResolver(resolveForScope)
    auth.mockImplementation(async () => {
      bindRequestScopeContainer(container)
      return { tenantId, sub: userId, orgId: null }
    })

    await runInOwnedRequestScope(async () => {
      const result = await resolveStaffRenderSettings()
      expect(result.dateLocaleSettings).toBe(settings)
      expect(acquire).not.toHaveBeenCalled()
      expect(getRequestScopeContainer()).toBe(container)
      expect(dispose).not.toHaveBeenCalled()
    })

    expect(dispose).toHaveBeenCalledTimes(1)
  })
})
