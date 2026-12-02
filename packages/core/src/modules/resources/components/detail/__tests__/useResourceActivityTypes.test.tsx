/** @jest-environment jsdom */

const mockUseModuleEnabled = jest.fn()
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: (moduleId: string) => mockUseModuleEnabled(moduleId),
}))

const mockLoadResourceDictionary = jest.fn()
const mockCreateResourceDictionaryEntry = jest.fn()
jest.mock('../dictionaries', () => ({
  loadResourceDictionary: (...args: unknown[]) => mockLoadResourceDictionary(...args),
  createResourceDictionaryEntry: (...args: unknown[]) => mockCreateResourceDictionaryEntry(...args),
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect', () => {
  class DictionaryOptionsUnavailableError extends Error {}
  return { DictionaryOptionsUnavailableError }
})

import { renderHook, waitFor } from '@testing-library/react'
import { DictionaryOptionsUnavailableError } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import { useResourceActivityTypes } from '../useResourceActivityTypes'

const translate = (_key: string, fallback?: string) => fallback ?? _key
const meeting = { value: 'meeting', label: 'Meeting', color: null, icon: null }

beforeEach(() => {
  mockUseModuleEnabled.mockReset()
  mockLoadResourceDictionary.mockReset().mockResolvedValue({ dictionary: { id: 'dict-1' }, entries: [meeting] })
  mockCreateResourceDictionaryEntry.mockReset().mockResolvedValue(meeting)
})

describe('useResourceActivityTypes', () => {
  it('loads activity types and allows inline creation when dictionaries is enabled', async () => {
    mockUseModuleEnabled.mockReturnValue(true)
    const { result } = renderHook(() => useResourceActivityTypes(translate))
    await waitFor(() => expect(result.current.activityTypeEntries).toEqual([meeting]))
    expect(mockUseModuleEnabled).toHaveBeenCalledWith('dictionaries')
    expect(result.current.activityDictionaryId).toBe('dict-1')
    expect(result.current.createActivityOption).toBeDefined()
    await expect(result.current.createActivityOption?.({ value: 'meeting' })).resolves.toEqual(meeting)
  })

  it('never requests dictionaries and reports the controls as unavailable when dictionaries is disabled', async () => {
    mockUseModuleEnabled.mockReturnValue(false)
    const { result } = renderHook(() => useResourceActivityTypes(translate))
    await expect(result.current.loadActivityOptions()).rejects.toBeInstanceOf(DictionaryOptionsUnavailableError)
    expect(result.current.createActivityOption).toBeUndefined()
    expect(result.current.activityTypeEntries).toEqual([])
    expect(mockLoadResourceDictionary).not.toHaveBeenCalled()
    expect(mockCreateResourceDictionaryEntry).not.toHaveBeenCalled()
  })

  it('waits without requesting while enablement is unknown, then loads once enabled', async () => {
    mockUseModuleEnabled.mockReturnValue(null)
    const { result, rerender } = renderHook(() => useResourceActivityTypes(translate))
    await expect(result.current.loadActivityOptions()).resolves.toEqual([])
    expect(result.current.createActivityOption).toBeUndefined()
    expect(mockLoadResourceDictionary).not.toHaveBeenCalled()

    mockUseModuleEnabled.mockReturnValue(true)
    rerender()
    await waitFor(() => expect(mockLoadResourceDictionary).toHaveBeenCalledWith('activityTypes'))
    await waitFor(() => expect(result.current.activityTypeEntries).toEqual([meeting]))
  })
})
