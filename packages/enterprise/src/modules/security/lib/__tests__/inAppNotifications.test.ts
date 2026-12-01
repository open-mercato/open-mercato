import { EntityMetadata, MetadataStorage } from '@mikro-orm/core'
import { Notification } from '@open-mercato/core/modules/notifications/data/entities'
import * as enabledModulesRegistry from '@open-mercato/shared/security/enabledModulesRegistry'
import { inAppNotificationsAvailable } from '../inAppNotifications'

const warnMock = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ child: () => ({ warn: (...args: unknown[]) => warnMock(...args) }) }),
}))

function createContext(getMetadata: () => MetadataStorage) {
  return { resolve: <T = unknown>(): T => ({ getMetadata }) as T }
}

describe('in-app notification availability', () => {
  beforeEach(() => jest.clearAllMocks())

  it('warns and skips when Notification has no ORM metadata', () => {
    const metadata = new MetadataStorage()
    expect(metadata.has(Notification)).toBe(false)

    expect(inAppNotificationsAvailable(createContext(() => metadata))).toBe(false)
    expect(warnMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the imported constructor', Notification],
    ['a separately bundled constructor', class Notification {}],
  ])('continues when metadata is registered with %s', (_description, registeredClass) => {
    const metadata = new MetadataStorage({
      Notification: new EntityMetadata({ class: registeredClass, className: 'Notification' }),
    })

    expect(metadata.find(Notification)).toBeDefined()
    expect(inAppNotificationsAvailable(createContext(() => metadata))).toBe(true)
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('propagates unexpected metadata failures instead of treating them as an absent module', () => {
    const failure = new Error('Metadata service unavailable')

    expect(() => inAppNotificationsAvailable(createContext(() => { throw failure }))).toThrow(failure)
    expect(warnMock).not.toHaveBeenCalled()
  })

  it('propagates DI failures so delivery can retry', () => {
    const failure = new Error('Entity manager unavailable')

    expect(() => inAppNotificationsAvailable({ resolve: () => { throw failure } })).toThrow(failure)
    expect(warnMock).not.toHaveBeenCalled()
  })

  describe('once the enabled-modules registry is bootstrapped', () => {
    afterEach(() => jest.restoreAllMocks())

    it.each([
      [true, true, 0],
      [false, false, 1],
    ])('uses isModuleEnabled (enabled=%s) without touching the entity manager', (enabled, expected, warnings) => {
      jest.spyOn(enabledModulesRegistry, 'hasEnabledModulesRegistry').mockReturnValue(true)
      const isModuleEnabled = jest.spyOn(enabledModulesRegistry, 'isModuleEnabled').mockReturnValue(enabled)
      const resolve = jest.fn(() => { throw new Error('[internal] em must not be resolved') })

      expect(inAppNotificationsAvailable({ resolve })).toBe(expected)
      expect(isModuleEnabled).toHaveBeenCalledWith('notifications')
      expect(resolve).not.toHaveBeenCalled()
      expect(warnMock).toHaveBeenCalledTimes(warnings)
    })
  })
})
