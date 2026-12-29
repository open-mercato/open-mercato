import { asFunction, asValue, createContainer } from 'awilix'
import { register } from '../../di'
import { resolveNotificationService } from '../notificationService'

describe('resolveNotificationService', () => {
  it('uses the override registered in the request scope and preserves service errors', async () => {
    const container = createContainer()
    register(container)
    const scope = container.createScope()
    const failure = new Error('[internal] delivery failed')
    const override = { getUnreadCount: jest.fn().mockRejectedValue(failure) }
    scope.register({ notificationService: asValue(override) })

    const service = resolveNotificationService(scope)
    expect(service).toBe(override)
    await expect(service.getUnreadCount({ tenantId: 'tenant' })).rejects.toBe(failure)
  })

  it('returns the scoped module registration when its dependencies are available', () => {
    const container = createContainer()
    register(container)
    container.register({ em: asValue({}), eventBus: asValue({}), commandBus: asValue({}) })
    expect(resolveNotificationService(container)).toBe(container.resolve('notificationService'))
  })

  it('propagates errors constructing an override', () => {
    const container = createContainer()
    const failure = new Error('[internal] invalid registration')
    container.register({ notificationService: asFunction(() => { throw failure }) })
    expect(() => resolveNotificationService(container)).toThrow(failure)
  })

  it('uses the fallback with a lightweight resolver that returns undefined for missing bindings', () => {
    const bindings = new Map<string, unknown>([['em', {}], ['eventBus', {}]])
    const service = resolveNotificationService({ resolve: (name) => bindings.get(name) })
    expect(service.create).toEqual(expect.any(Function))
  })

  it.each([true, false])('falls back without a command bus (registered module: %s)', (registered) => {
    const container = createContainer()
    if (registered) register(container)
    container.register({ em: asValue({}), eventBus: asValue({}) })
    expect(resolveNotificationService(container).create).toEqual(expect.any(Function))
  })
})
