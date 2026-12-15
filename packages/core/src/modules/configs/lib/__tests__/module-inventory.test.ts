import { getModules, registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { buildModuleInventory } from '../module-inventory'
import { modulesResponseSchema } from '../../api/openapi'

describe('buildModuleInventory', () => {
  const previousModules = tryGetModules()
  const communicationChannels: Module = {
    id: 'communication_channels',
    info: { title: 'Communication channels', optionalRequires: ['scheduler', 'progress', 'scheduler'] },
  }
  const progress: Module = { id: 'progress', info: { locator: 'npm:@test/progress' } }
  const consumer: Module = {
    id: 'consumer',
    info: { requires: ['progress', 'npm:@test/progress'] },
  }

  afterEach(() => registerModules(previousModules ?? []))

  it('reports one inactive capability for a custom set without Scheduler', () => {
    registerModules([progress, consumer, communicationChannels])
    const inventory = modulesResponseSchema.parse(buildModuleInventory(getModules()))

    expect(inventory.modules.map((entry) => entry.id)).toEqual(['communication_channels', 'consumer', 'progress'])
    expect(inventory.modules[0]).toEqual({
      id: 'communication_channels',
      title: 'Communication channels',
      requires: [],
      optionalRequires: ['progress', 'scheduler'],
      requiredBy: [],
      inactiveOptional: [{
        moduleId: 'scheduler',
        capabilityKey: 'communication_channels.optionalRequires.scheduler',
      }],
    })
    expect(inventory.modules[2]).toMatchObject({ id: 'progress', title: null, requiredBy: ['consumer'] })
  })

  it('marks Scheduler active when enabled and supports modules without metadata', () => {
    registerModules([communicationChannels, progress, { id: 'scheduler' }])
    expect(buildModuleInventory(getModules()).modules).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'communication_channels', inactiveOptional: [] }),
      { id: 'scheduler', title: null, requires: [], optionalRequires: [], requiredBy: [], inactiveOptional: [] },
    ]))
  })
})
