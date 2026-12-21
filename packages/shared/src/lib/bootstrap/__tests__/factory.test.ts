import { getApiRouteManifests, registerApiRouteManifests } from '../../../modules/registry'
import type { BootstrapData } from '../types'
import { createBootstrap, isBootstrapped, resetBootstrapState, waitForAsyncRegistration } from '../factory'

const registerCoreInjectionWidgetsMock = jest.fn()
const registerCoreInjectionTablesMock = jest.fn()
const registerEnabledModuleIdsMock = jest.fn()

jest.mock('@open-mercato/core/modules/widgets/lib/injection', () => ({
  registerCoreInjectionWidgets: registerCoreInjectionWidgetsMock,
  registerCoreInjectionTables: registerCoreInjectionTablesMock,
  registerEnabledModuleIds: registerEnabledModuleIdsMock,
}))

const emptyBootstrapData: BootstrapData = {
  modules: [],
  entities: [],
  diRegistrars: [],
  entityIds: {},
  dashboardWidgetEntries: [],
  injectionWidgetEntries: [],
  injectionTables: [],
  searchModuleConfigs: [],
}

describe('partitioned bootstrap registration', () => {
  const originalNodeEnv = process.env.NODE_ENV

  beforeEach(() => {
    resetBootstrapState()
    process.env.NODE_ENV = 'production'
    registerCoreInjectionWidgetsMock.mockReset()
    registerCoreInjectionTablesMock.mockReset()
    registerEnabledModuleIdsMock.mockReset()
    registerApiRouteManifests([])
  })

  afterEach(() => {
    registerApiRouteManifests([])
  })

  afterAll(() => {
    process.env.NODE_ENV = originalNodeEnv
  })

  it('runs distinct registration keys once each', async () => {
    const apiComplete = jest.fn()
    const fullComplete = jest.fn()
    const apiBootstrap = createBootstrap(emptyBootstrapData, {
      registrationKey: 'api',
      skipUiRegistries: true,
      onRegistrationComplete: apiComplete,
    })
    const fullBootstrap = createBootstrap(emptyBootstrapData, {
      registrationKey: 'full',
      onRegistrationComplete: fullComplete,
    })

    apiBootstrap()
    apiBootstrap()
    fullBootstrap()
    fullBootstrap()
    await waitForAsyncRegistration()

    expect(apiComplete).toHaveBeenCalledTimes(1)
    expect(fullComplete).toHaveBeenCalledTimes(1)
    expect(isBootstrapped()).toBe(true)
  })

  it('keeps API-only bootstrap from replacing core injection widgets', async () => {
    const apiBootstrap = createBootstrap(emptyBootstrapData, {
      registrationKey: 'api-only',
      skipUiRegistries: true,
      skipCoreInjectionWidgets: true,
    })

    apiBootstrap()
    await waitForAsyncRegistration()

    expect(registerCoreInjectionWidgetsMock).not.toHaveBeenCalled()
    // The raw widget entries still travel with the tables so a `key`-spelled injection
    // override resolves to the `widgetId` the slots reference (#5152), even though this
    // bootstrap deliberately skips registering the widgets themselves.
    expect(registerCoreInjectionTablesMock).toHaveBeenCalledWith([], [])
    expect(registerEnabledModuleIdsMock).toHaveBeenCalledTimes(1)
  })
})
