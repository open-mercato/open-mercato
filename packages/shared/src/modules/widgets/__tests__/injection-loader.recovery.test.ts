/**
 * @jest-environment jsdom
 */

import type { ModuleInjectionWidgetEntry } from '../../registry'
import type { InjectionDataWidgetModule, InjectionWidgetModule } from '../injection'
import {
  invalidateInjectionWidgetCache,
  loadInjectionDataWidgetsForSpot,
  loadInjectionWidgetsForSpot,
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
  registerEnabledModuleIds,
} from '../injection-loader'

function makeWidgetModule(id: string): InjectionWidgetModule<unknown, unknown> {
  return {
    metadata: {
      id,
      title: id,
    },
    Widget: () => null,
  }
}

function makeDataWidgetModule(id: string): InjectionDataWidgetModule {
  return {
    metadata: {
      id,
    },
    columns: [],
  }
}

describe('injection widget loader transient failure recovery (#11112)', () => {
  beforeEach(() => {
    invalidateInjectionWidgetCache()
    registerEnabledModuleIds(['example'])
  })

  it('shares one load for concurrent spot lookups and recovers after a transient failure', async () => {
    let rejectFirst!: (reason?: unknown) => void
    const flakyLoader = jest.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce(makeWidgetModule('example.flaky'))

    const entries: ModuleInjectionWidgetEntry[] = [
      {
        moduleId: 'example',
        key: 'example:flaky',
        source: 'app',
        loader: flakyLoader,
      },
    ]
    registerCoreInjectionWidgets(entries)
    registerCoreInjectionTables([
      {
        moduleId: 'example',
        table: { 'crud-form:demo:header': ['example.flaky'] },
      },
    ])

    const lookupA = loadInjectionWidgetsForSpot('crud-form:demo:header')
    const lookupB = loadInjectionWidgetsForSpot('crud-form:demo:header')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(flakyLoader).toHaveBeenCalledTimes(1)

    rejectFirst(new Error('transient load error'))
    await expect(lookupA).resolves.toEqual([])
    await expect(lookupB).resolves.toEqual([])

    const recovered = await loadInjectionWidgetsForSpot('crud-form:demo:header')
    expect(recovered.map((widget) => widget.metadata.id)).toEqual(['example.flaky'])
    expect(flakyLoader).toHaveBeenCalledTimes(2)

    // Successful load stays cached
    const cached = await loadInjectionWidgetsForSpot('crud-form:demo:header')
    expect(cached.map((widget) => widget.metadata.id)).toEqual(['example.flaky'])
    expect(flakyLoader).toHaveBeenCalledTimes(2)
  })

  it('keeps healthy siblings usable and includes a recovered widget on a later lookup without reloading healthy siblings', async () => {
    const healthyLoader = jest.fn().mockResolvedValue(makeWidgetModule('example.healthy'))
    const flakyLoader = jest.fn()
      .mockRejectedValueOnce(new Error('temporary error'))
      .mockResolvedValueOnce(makeWidgetModule('example.flaky'))

    registerCoreInjectionWidgets([
      { moduleId: 'example', key: 'example:healthy', source: 'app', loader: healthyLoader },
      { moduleId: 'example', key: 'example:flaky', source: 'app', loader: flakyLoader },
    ])
    registerCoreInjectionTables([
      {
        moduleId: 'example',
        table: { 'crud-form:demo:siblings': ['example.healthy', 'example.flaky'] },
      },
    ])

    const firstPass = await loadInjectionWidgetsForSpot('crud-form:demo:siblings')
    expect(firstPass.map((widget) => widget.metadata.id)).toEqual(['example.healthy'])
    expect(healthyLoader).toHaveBeenCalledTimes(1)
    expect(flakyLoader).toHaveBeenCalledTimes(1)

    const secondPass = await loadInjectionWidgetsForSpot('crud-form:demo:siblings')
    expect(secondPass.map((widget) => widget.metadata.id)).toEqual(['example.healthy', 'example.flaky'])
    expect(healthyLoader).toHaveBeenCalledTimes(1)
    expect(flakyLoader).toHaveBeenCalledTimes(2)

    const thirdPass = await loadInjectionWidgetsForSpot('crud-form:demo:siblings')
    expect(thirdPass.map((widget) => widget.metadata.id)).toEqual(['example.healthy', 'example.flaky'])
    expect(healthyLoader).toHaveBeenCalledTimes(1)
    expect(flakyLoader).toHaveBeenCalledTimes(2)
  })

  it('recovers hinted widgetId entries without double-calling the loader or loading unrelated hinted widgets', async () => {
    const flakyLoader = jest.fn()
      .mockRejectedValueOnce(new Error('hinted failure'))
      .mockResolvedValueOnce(makeWidgetModule('example.hinted'))
    const unrelatedLoader = jest.fn().mockResolvedValue(makeWidgetModule('example.unrelated'))

    registerCoreInjectionWidgets([
      {
        moduleId: 'example',
        key: 'example:hinted',
        widgetId: 'example.hinted',
        source: 'app',
        loader: flakyLoader,
      },
      {
        moduleId: 'example',
        key: 'example:unrelated',
        widgetId: 'example.unrelated',
        source: 'app',
        loader: unrelatedLoader,
      },
    ])
    registerCoreInjectionTables([
      {
        moduleId: 'example',
        table: { 'crud-form:demo:hinted': ['example.hinted'] },
      },
    ])

    await expect(loadInjectionWidgetsForSpot('crud-form:demo:hinted')).resolves.toEqual([])
    expect(flakyLoader).toHaveBeenCalledTimes(1)
    expect(unrelatedLoader).not.toHaveBeenCalled()

    const recovered = await loadInjectionWidgetsForSpot('crud-form:demo:hinted')
    expect(recovered.map((widget) => widget.metadata.id)).toEqual(['example.hinted'])
    expect(flakyLoader).toHaveBeenCalledTimes(2)
    expect(unrelatedLoader).not.toHaveBeenCalled()
  })

  it('leaves a new registration and its cache entry intact when an older in-flight load rejects', async () => {
    let rejectOlder!: (reason?: unknown) => void
    const olderLoader = jest.fn(() => new Promise<ReturnType<typeof makeWidgetModule>>((_, reject) => { rejectOlder = reject }))
    const freshLoader = jest.fn().mockResolvedValue(makeWidgetModule('example.reregistered'))

    registerCoreInjectionWidgets([
      { moduleId: 'example', key: 'example:reregistered', widgetId: 'example.reregistered', source: 'app', loader: olderLoader },
    ])
    registerCoreInjectionTables([
      {
        moduleId: 'example',
        table: { 'crud-form:demo:reregistered': ['example.reregistered'] },
      },
    ])

    const olderPending = loadInjectionWidgetsForSpot('crud-form:demo:reregistered')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(olderLoader).toHaveBeenCalledTimes(1)

    registerCoreInjectionWidgets([
      { moduleId: 'example', key: 'example:reregistered', widgetId: 'example.reregistered', source: 'app', loader: freshLoader },
    ])

    const freshLoaded = await loadInjectionWidgetsForSpot('crud-form:demo:reregistered')
    expect(freshLoaded.map((widget) => widget.metadata.id)).toEqual(['example.reregistered'])
    expect(freshLoader).toHaveBeenCalledTimes(1)

    rejectOlder(new Error('stale rejection'))
    await expect(olderPending).resolves.toEqual([])
    await Promise.resolve()

    const afterStaleReject = await loadInjectionWidgetsForSpot('crud-form:demo:reregistered')
    expect(afterStaleReject.map((widget) => widget.metadata.id)).toEqual(['example.reregistered'])
    expect(freshLoader).toHaveBeenCalledTimes(1)
  })

  it('causes no automatic retry loop on persistent failure', async () => {
    const brokenLoader = jest.fn().mockRejectedValue(new Error('always broken'))
    registerCoreInjectionWidgets([
      { moduleId: 'example', key: 'example:broken', source: 'app', loader: brokenLoader },
    ])
    registerCoreInjectionTables([
      {
        moduleId: 'example',
        table: { 'crud-form:demo:broken': ['example.broken'] },
      },
    ])

    await expect(loadInjectionWidgetsForSpot('crud-form:demo:broken')).resolves.toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(brokenLoader).toHaveBeenCalledTimes(1)
  })

  it('recovers data widgets via loadInjectionDataWidgetsForSpot after a transient failure', async () => {
    const flakyDataLoader = jest.fn()
      .mockRejectedValueOnce(new Error('transient data widget error'))
      .mockResolvedValueOnce(makeDataWidgetModule('example.data.flaky'))

    registerCoreInjectionWidgets([
      {
        moduleId: 'example',
        key: 'example:data-flaky',
        widgetId: 'example.data.flaky',
        source: 'app',
        loader: flakyDataLoader,
      },
    ])
    registerCoreInjectionTables([
      {
        moduleId: 'example',
        table: { 'data-table:demo:columns': ['example.data.flaky'] },
      },
    ])

    await expect(loadInjectionDataWidgetsForSpot('data-table:demo:columns')).resolves.toEqual([])
    expect(flakyDataLoader).toHaveBeenCalledTimes(1)

    const recovered = await loadInjectionDataWidgetsForSpot('data-table:demo:columns')
    expect(recovered.map((widget) => widget.metadata.id)).toEqual(['example.data.flaky'])
    expect(flakyDataLoader).toHaveBeenCalledTimes(2)
  })
})
