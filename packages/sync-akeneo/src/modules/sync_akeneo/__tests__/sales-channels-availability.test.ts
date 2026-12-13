import type { EntityManager } from '@mikro-orm/postgresql'
import * as enabledModulesRegistry from '@open-mercato/shared/security/enabledModulesRegistry'
import { SalesChannel } from '@open-mercato/core/modules/sales/data/entities'
import { areSalesChannelsAvailable } from '../lib/salesChannelsAvailability'

function emWithMetadata(registered: boolean) {
  const has = jest.fn(() => registered)
  return { em: { getMetadata: () => ({ has }) } as unknown as EntityManager, has }
}

afterEach(() => jest.restoreAllMocks())

describe('areSalesChannelsAvailable', () => {
  it.each([true, false])('follows the enabled-modules registry (sales enabled=%s) once bootstrapped', (enabled) => {
    jest.spyOn(enabledModulesRegistry, 'hasEnabledModulesRegistry').mockReturnValue(true)
    const isModuleEnabled = jest.spyOn(enabledModulesRegistry, 'isModuleEnabled').mockReturnValue(enabled)
    const { em, has } = emWithMetadata(!enabled)

    expect(areSalesChannelsAvailable(em)).toBe(enabled)
    expect(isModuleEnabled).toHaveBeenCalledWith('sales')
    expect(has).not.toHaveBeenCalled()
  })

  it.each([true, false])('falls back to SalesChannel metadata (registered=%s) without a registry', (registered) => {
    jest.spyOn(enabledModulesRegistry, 'hasEnabledModulesRegistry').mockReturnValue(false)
    const isModuleEnabled = jest.spyOn(enabledModulesRegistry, 'isModuleEnabled')
    const { em, has } = emWithMetadata(registered)

    expect(areSalesChannelsAvailable(em)).toBe(registered)
    expect(has).toHaveBeenCalledWith(SalesChannel)
    expect(isModuleEnabled).not.toHaveBeenCalled()
  })
})
