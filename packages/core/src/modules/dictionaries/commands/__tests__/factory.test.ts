import { z } from 'zod'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import { registerDictionaryEntryCommands } from '../factory'
import '../entries'
import '../entry-operations'
import { commandIds as salesStatusCommandIds } from '@open-mercato/core/modules/sales/commands/statuses'

describe('registerDictionaryEntryCommands replayAuthorization parameterization', () => {
  it('stamps parameterized requiredFeatures onto custom factory-registered commands', () => {
    registerDictionaryEntryCommands({
      commandPrefix: 'test_custom_dict.items',
      resourceKind: 'test_custom_dict.item',
      requiredFeatures: ['custom.dict.manage'],
      createSchema: z.object({ value: z.string() }),
      updateSchema: z.object({ id: z.string() }),
      resolveDictionaryForCreate: async () => {
        throw new Error('not invoked')
      },
      resolveEntry: async () => {
        throw new Error('not invoked')
      },
    })

    for (const action of ['create', 'update', 'delete'] as const) {
      const handler = commandRegistry.get(`test_custom_dict.items.${action}`)
      expect(handler).toBeDefined()
      expect(handler?.replayAuthorization).toEqual({
        features: ['custom.dict.manage'],
      })
    }
  })

  it('supports an explicit replayAuthorization policy override', () => {
    registerDictionaryEntryCommands({
      commandPrefix: 'test_custom_dict.explicit',
      resourceKind: 'test_custom_dict.explicit',
      replayAuthorization: {
        features: ['custom.dict.admin'],
        tenantWide: true,
      },
      createSchema: z.object({ value: z.string() }),
      updateSchema: z.object({ id: z.string() }),
      resolveDictionaryForCreate: async () => {
        throw new Error('not invoked')
      },
      resolveEntry: async () => {
        throw new Error('not invoked')
      },
    })

    for (const action of ['create', 'update', 'delete'] as const) {
      const handler = commandRegistry.get(`test_custom_dict.explicit.${action}`)
      expect(handler?.replayAuthorization).toEqual({
        features: ['custom.dict.admin'],
        tenantWide: true,
      })
    }
  })

  it('stamps dictionaries.manage on dictionaries.entries.{create,update,delete,reorder,set_default}', () => {
    for (const commandId of [
      'dictionaries.entries.create',
      'dictionaries.entries.update',
      'dictionaries.entries.delete',
      'dictionaries.entries.reorder',
      'dictionaries.entries.set_default',
    ]) {
      const handler = commandRegistry.get(commandId)
      expect(handler).toBeDefined()
      expect(handler?.replayAuthorization).toEqual({
        features: ['dictionaries.manage'],
      })
    }
  })

  it('stamps sales.settings.manage (not dictionaries.manage) on all 15 sales status/adjustment-kind commands', () => {
    expect(salesStatusCommandIds).toHaveLength(15)
    for (const commandId of salesStatusCommandIds) {
      const handler = commandRegistry.get(commandId)
      expect(handler).toBeDefined()
      expect(handler?.replayAuthorization).toEqual({
        features: ['sales.settings.manage'],
      })
    }
  })
})
