/**
 * @jest-environment jsdom
 */

import type { ModuleDashboardWidgetEntry } from '@open-mercato/shared/modules/registry'

function createEntry(loader = jest.fn().mockResolvedValue({ Widget: () => null })): ModuleDashboardWidgetEntry {
  return {
    moduleId: 'example',
    key: 'example.dashboard.widget',
    source: 'app',
    loader,
  }
}

describe('dashboard widget registry', () => {
  beforeEach(() => {
    jest.resetModules()
  })

  it('waits for client bootstrap registration before resolving widget modules', async () => {
    const { loadDashboardWidgetModule, registerDashboardWidgets } = await import('../widgetRegistry')
    const loader = jest.fn().mockResolvedValue({ Widget: () => null })
    const pending = loadDashboardWidgetModule('example.dashboard.widget')
    let resolved = false
    pending.then(() => {
      resolved = true
    })

    await Promise.resolve()
    expect(resolved).toBe(false)
    expect(loader).not.toHaveBeenCalled()

    registerDashboardWidgets([createEntry(loader)])

    await expect(pending).resolves.toEqual({ Widget: expect.any(Function) })
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('uses the latest entries after dashboard widgets are re-registered', async () => {
    const { loadDashboardWidgetModule, registerDashboardWidgets } = await import('../widgetRegistry')
    const firstLoader = jest.fn().mockResolvedValue({ Widget: () => null })
    const secondLoader = jest.fn().mockResolvedValue({ Widget: () => null })

    registerDashboardWidgets([createEntry(firstLoader)])
    await loadDashboardWidgetModule('example.dashboard.widget')

    registerDashboardWidgets([
      {
        ...createEntry(secondLoader),
        key: 'example.dashboard.other',
      },
    ])

    await loadDashboardWidgetModule('example.dashboard.other')

    expect(firstLoader).toHaveBeenCalledTimes(1)
    expect(secondLoader).toHaveBeenCalledTimes(1)
  })

  it('shares one load for concurrent lookups and recovers on a later lookup after a transient failure (#11112)', async () => {
    const { loadDashboardWidgetModule, registerDashboardWidgets } = await import('../widgetRegistry')
    let rejectFirst!: (reason?: unknown) => void
    const recoveredWidget = { Widget: () => null }
    const loader = jest.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce(recoveredWidget)

    registerDashboardWidgets([createEntry(loader)])

    const firstA = loadDashboardWidgetModule('example.dashboard.widget')
    const firstB = loadDashboardWidgetModule('example.dashboard.widget')
    await Promise.resolve()
    await Promise.resolve()
    expect(loader).toHaveBeenCalledTimes(1)

    rejectFirst(new Error('transient chunk error'))
    await expect(firstA).rejects.toThrow('transient chunk error')
    await expect(firstB).rejects.toThrow('transient chunk error')

    await expect(loadDashboardWidgetModule('example.dashboard.widget')).resolves.toBe(recoveredWidget)
    expect(loader).toHaveBeenCalledTimes(2)

    // Subsequent lookups reuse the cached successful resolution
    await expect(loadDashboardWidgetModule('example.dashboard.widget')).resolves.toBe(recoveredWidget)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('leaves a re-registered widget and its cache entry intact when an older in-flight load rejects (#11112)', async () => {
    const { loadDashboardWidgetModule, registerDashboardWidgets } = await import('../widgetRegistry')
    let rejectOlder!: (reason?: unknown) => void
    const olderLoader = jest.fn(() => new Promise((_, reject) => { rejectOlder = reject }))
    const freshWidget = { Widget: () => null }
    const freshLoader = jest.fn().mockResolvedValue(freshWidget)

    registerDashboardWidgets([createEntry(olderLoader)])
    const olderPending = loadDashboardWidgetModule('example.dashboard.widget')
    await Promise.resolve()
    await Promise.resolve()
    expect(olderLoader).toHaveBeenCalledTimes(1)

    registerDashboardWidgets([createEntry(freshLoader)])
    await expect(loadDashboardWidgetModule('example.dashboard.widget')).resolves.toBe(freshWidget)

    rejectOlder(new Error('stale rejection'))
    await expect(olderPending).rejects.toThrow('stale rejection')
    await Promise.resolve()

    // New registration stays cached without re-running freshLoader
    await expect(loadDashboardWidgetModule('example.dashboard.widget')).resolves.toBe(freshWidget)
    expect(freshLoader).toHaveBeenCalledTimes(1)
  })

  it('does not start an automatic retry loop on persistent failure (#11112)', async () => {
    const { loadDashboardWidgetModule, registerDashboardWidgets } = await import('../widgetRegistry')
    const loader = jest.fn().mockRejectedValue(new Error('persistent failure'))

    registerDashboardWidgets([createEntry(loader)])
    await expect(loadDashboardWidgetModule('example.dashboard.widget')).rejects.toThrow('persistent failure')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(loader).toHaveBeenCalledTimes(1)
  })
})
