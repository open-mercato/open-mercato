import {
  confirmOrganizationSwitch,
  registerOrganizationSwitchGuard,
} from '../organizationEvents'

describe('organization switch guards', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
  })

  function register(...args: Parameters<typeof registerOrganizationSwitchGuard>) {
    const unregister = registerOrganizationSwitchGuard(...args)
    cleanups.push(unregister)
    return unregister
  }

  it('allows the switch when no guard is registered', async () => {
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
  })

  it('cancels the switch when a guard returns false and skips later guards', async () => {
    const later = jest.fn(() => true)
    register(() => false, { priority: 1 })
    register(later, { priority: 2 })
    await expect(confirmOrganizationSwitch()).resolves.toBe(false)
    expect(later).not.toHaveBeenCalled()
  })

  it('runs guards in ascending priority, then registration order', async () => {
    const calls: string[] = []
    register(() => { calls.push('form'); return true }, { priority: 10 })
    register(() => { calls.push('bulk'); return true }, { priority: 0 })
    register(() => { calls.push('form-2'); return true }, { priority: 10 })
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    expect(calls).toEqual(['bulk', 'form', 'form-2'])
  })

  it('awaits async guards', async () => {
    register(() => Promise.resolve(false))
    await expect(confirmOrganizationSwitch()).resolves.toBe(false)
  })

  it('does not block the switch when a guard throws', async () => {
    register(() => { throw new Error('[internal] broken guard') })
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
  })

  it('stops asking a guard once it is unregistered', async () => {
    const guard = jest.fn(() => false)
    const unregister = register(guard)
    unregister()
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    expect(guard).not.toHaveBeenCalled()
  })

  it('shares one confirmation between concurrent calls', async () => {
    let resolveGuard: (value: boolean) => void = () => {}
    const guard = jest.fn(() => new Promise<boolean>((resolve) => { resolveGuard = resolve }))
    register(guard)
    const first = confirmOrganizationSwitch()
    const second = confirmOrganizationSwitch()
    resolveGuard(true)
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(guard).toHaveBeenCalledTimes(1)
  })

  it('runs onConfirmed callbacks only after every guard allowed the switch', async () => {
    const stop = jest.fn()
    register(() => ({ allow: true, onConfirmed: stop }), { priority: 0 })
    const cancel = register(() => false, { priority: 10 })
    await expect(confirmOrganizationSwitch()).resolves.toBe(false)
    expect(stop).not.toHaveBeenCalled()

    cancel()
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('allows the switch when a guard is unregistered while it is still asking', async () => {
    let unregister: () => void = () => {}
    unregister = register(() => new Promise<boolean>(() => {
      queueMicrotask(() => unregister())
    }))
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
  })
})
