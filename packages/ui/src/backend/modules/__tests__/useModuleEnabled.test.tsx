/** @jest-environment jsdom */

import { act, renderHook } from '@testing-library/react'
import {
  getEnabledModuleIds,
  subscribeToInjectionRegistryChanges,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import type { BackendChromePayload } from '@open-mercato/shared/modules/navigation/backendChrome'
import { useBackendChrome } from '../../BackendChromeProvider'
import { useModuleEnabled } from '../useModuleEnabled'

jest.mock('../../BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))
jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  getEnabledModuleIds: jest.fn(),
  subscribeToInjectionRegistryChanges: jest.fn(),
}))

function setChrome(enabledModuleIds?: string[]) {
  const payload: BackendChromePayload = {
    groups: [], settingsSections: [], settingsPathPrefixes: [], profileSections: [],
    profilePathPrefixes: [], grantedFeatures: [], roles: [], enabledModuleIds,
  }
  jest.mocked(useBackendChrome).mockReturnValue({
    payload, isReady: true, isLoading: false, refresh: async () => {},
  })
}

beforeEach(() => {
  jest.mocked(getEnabledModuleIds).mockReturnValue(null)
  jest.mocked(subscribeToInjectionRegistryChanges).mockReturnValue(() => {})
  setChrome()
})

it('preserves unknown until chrome provides the enabled module IDs', () => {
  const { result, rerender } = renderHook(() => useModuleEnabled('scheduler'))
  expect(result.current).toBeNull()
  setChrome(['scheduler'])
  rerender()
  expect(result.current).toBe(true)
  setChrome([])
  rerender()
  expect(result.current).toBe(false)
})

it('uses the registered module IDs when they become available', () => {
  const listeners = new Set<() => void>()
  jest.mocked(subscribeToInjectionRegistryChanges).mockImplementation((listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  setChrome(['scheduler'])
  const { result } = renderHook(() => useModuleEnabled('scheduler'))
  expect(result.current).toBe(true)
  act(() => {
    jest.mocked(getEnabledModuleIds).mockReturnValue(new Set(['auth']))
    for (const listener of listeners) listener()
  })
  expect(result.current).toBe(false)
})
