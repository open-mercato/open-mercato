import type { EntityManager } from '@mikro-orm/core'
import * as registry from '@open-mercato/shared/security/enabledModulesRegistry'
import { SalesChannel } from '@open-mercato/core/modules/sales/data/entities'
import { isSalesModuleAvailable } from '../salesModuleAvailability'

function emWithMetadata(registered: boolean) {
  const has = jest.fn(() => registered)
  const em = { getMetadata: () => ({ has }) } as unknown as EntityManager
  return { em, has }
}

afterEach(() => jest.restoreAllMocks())

describe('isSalesModuleAvailable', () => {
  it('follows the enabled-modules registry when it is bootstrapped', () => {
    jest.spyOn(registry, 'hasEnabledModulesRegistry').mockReturnValue(true)
    const isModuleEnabled = jest.spyOn(registry, 'isModuleEnabled').mockReturnValue(false)
    const { em, has } = emWithMetadata(true)

    expect(isSalesModuleAvailable(em, SalesChannel)).toBe(false)
    expect(isModuleEnabled).toHaveBeenCalledWith('sales')
    expect(has).not.toHaveBeenCalled()
  })

  it('reports sales as available when the registry enables it', () => {
    jest.spyOn(registry, 'hasEnabledModulesRegistry').mockReturnValue(true)
    jest.spyOn(registry, 'isModuleEnabled').mockReturnValue(true)
    const { em } = emWithMetadata(false)

    expect(isSalesModuleAvailable(em, SalesChannel)).toBe(true)
  })

  it('falls back to entity metadata when the registry is not bootstrapped', () => {
    jest.spyOn(registry, 'hasEnabledModulesRegistry').mockReturnValue(false)
    const isModuleEnabled = jest.spyOn(registry, 'isModuleEnabled')
    const registered = emWithMetadata(true)
    const missing = emWithMetadata(false)

    expect(isSalesModuleAvailable(registered.em, SalesChannel)).toBe(true)
    expect(registered.has).toHaveBeenCalledWith(SalesChannel)
    expect(isSalesModuleAvailable(missing.em, SalesChannel)).toBe(false)
    expect(isModuleEnabled).not.toHaveBeenCalled()
  })
})
