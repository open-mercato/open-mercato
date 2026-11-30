/** @jest-environment node */
import { AwilixResolutionError, asFunction, asValue, createContainer } from 'awilix'
import { tryResolve } from '../tryResolve'

describe('tryResolve', () => {
  it('returns the registered service', () => {
    const container = createContainer()
    container.register({ peerService: asValue({ ping: () => 'pong' }) })

    const resolved = tryResolve<{ ping: () => string }>(container, 'peerService')

    expect(resolved?.ping()).toBe('pong')
  })

  it('returns undefined when the service is not registered', () => {
    const container = createContainer()

    expect(tryResolve(container, 'missingPeer')).toBeUndefined()
  })

  it('normalizes a registered null value to undefined', () => {
    const container = createContainer()
    container.register({ nullPeer: asValue(null) })

    expect(tryResolve(container, 'nullPeer')).toBeUndefined()
  })

  it('rethrows errors thrown while constructing a registered service', () => {
    const container = createContainer()
    container.register({
      brokenPeer: asFunction(() => {
        throw new Error('[internal] construction failed')
      }),
    })

    expect(() => tryResolve(container, 'brokenPeer')).toThrow('[internal] construction failed')
  })

  it('rethrows when a registered service has an unregistered nested dependency', () => {
    const container = createContainer({ injectionMode: 'PROXY' })
    container.register({
      peerWithDeps: asFunction((cradle: { absentDependency: unknown }) => ({ dep: cradle.absentDependency })),
    })

    expect(() => tryResolve(container, 'peerWithDeps')).toThrow(AwilixResolutionError)
  })

  it('returns undefined when a resolver ignores allowUnregistered and throws a resolution error for the name', () => {
    const resolver = {
      resolve: (name: string) => {
        throw new AwilixResolutionError(name, [])
      },
    }

    expect(tryResolve(resolver, 'missingPeer')).toBeUndefined()
  })

  it('rethrows non-resolution errors from custom resolvers', () => {
    const resolver = {
      resolve: () => {
        throw new Error('[internal] resolver exploded')
      },
    }

    expect(() => tryResolve(resolver, 'anyPeer')).toThrow('[internal] resolver exploded')
  })

  it('asks the resolver to allow unregistered names', () => {
    const resolve = jest.fn(() => 'value')

    expect(tryResolve<string>({ resolve }, 'peer')).toBe('value')
    expect(resolve).toHaveBeenCalledWith('peer', { allowUnregistered: true })
  })
})
