/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { CrudField, CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'

const mockUseModuleEnabled = jest.fn()
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: (moduleId: string) => mockUseModuleEnabled(moduleId),
}))

const mockApiCall = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: { resources: { resources_resource: 'resources:resources_resource' } },
}), { virtual: true })

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({ CrudForm: () => null }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  AttachmentsSection: () => null,
  TagsSection: () => null,
}))
jest.mock('@open-mercato/core/modules/dictionaries/components/DictionarySelectControl', () => ({
  DictionarySelectControl: ({ dictionaryId }: { dictionaryId: string }) => (
    <div data-testid="capacity-unit-select">{dictionaryId}</div>
  ),
}))
jest.mock('@open-mercato/core/modules/dictionaries/components/AppearanceSelector', () => ({
  AppearanceSelector: () => null,
}))
jest.mock('next/link', () => ({ children }: { children: React.ReactNode }) => <>{children}</>)

import { useResourcesResourceFormConfig } from '../ResourceCrudForm'

function dictionaryCalls(): unknown[][] {
  return mockApiCall.mock.calls.filter(([url]) => typeof url === 'string' && url.startsWith('/api/dictionaries'))
}

function detailsGroupFields(groups: CrudFormGroup[]): unknown[] {
  return groups.find((group) => group.id === 'details')?.fields ?? []
}

function renderCapacityUnitField(fields: CrudField[]) {
  const field = fields.find((entry) => entry.id === 'capacityUnitValue')
  if (!field || field.type !== 'custom') throw new Error('capacity unit field missing')
  const Component = field.component
  return render(<Component id="capacityUnitValue" value="" setValue={() => {}} />)
}

beforeEach(() => {
  mockUseModuleEnabled.mockReset()
  mockApiCall.mockReset().mockImplementation(async (url: string) => {
    if (url === '/api/dictionaries') {
      return { ok: true, result: { items: [{ id: 'unit-dict', key: 'resources.capacity_unit', isInherited: false }] } }
    }
    return { ok: true, result: { items: [] } }
  })
})

it('preserves the saved type and fieldset during native select synchronization', async () => {
  mockUseModuleEnabled.mockReturnValue(false)
  mockApiCall.mockResolvedValue({
    ok: true,
    result: { items: [{ id: 'laptop', name: 'Laptop' }, { id: 'room', name: 'Room' }] },
  })
  const { result } = renderHook(() => useResourcesResourceFormConfig())
  const setValue = jest.fn()
  const setFormValue = jest.fn()
  function renderType(value: string) {
    const field = result.current.fields.find(({ id }) => id === 'resourceTypeId')
    if (!field || field.type !== 'custom') throw new Error('resource type field missing')
    const Component = field.component
    return <form><Component id="resourceTypeId" value={value} setValue={setValue} setFormValue={setFormValue} /></form>
  }
  const { container, rerender } = render(renderType(''))
  rerender(renderType('laptop'))
  await waitFor(() => expect(result.current.resourceTypesLoaded).toBe(true))
  rerender(renderType('laptop'))
  expect(screen.getByRole('combobox').textContent).toContain('Laptop')
  const native = container.querySelector('select')
  if (!native) throw new Error('native form control missing')
  expect(setValue).not.toHaveBeenCalled()
  expect(setFormValue).not.toHaveBeenCalled()
  fireEvent.change(native, { target: { value: 'room' } })
  expect(setValue).toHaveBeenCalledWith('room')
  expect(setFormValue).toHaveBeenCalledWith('customFieldsetCode', 'resources_resource_room')
})

describe('useResourcesResourceFormConfig capacity unit', () => {
  it('loads the capacity unit dictionary and renders the select when dictionaries is enabled', async () => {
    mockUseModuleEnabled.mockReturnValue(true)
    const { result } = renderHook(() => useResourcesResourceFormConfig())
    await waitFor(() => expect(dictionaryCalls()).toHaveLength(1))
    expect(mockUseModuleEnabled).toHaveBeenCalledWith('dictionaries')
    expect(detailsGroupFields(result.current.groups)).toContain('capacityUnitValue')
    await waitFor(() => {
      renderCapacityUnitField(result.current.fields)
      expect(screen.getByTestId('capacity-unit-select').textContent).toBe('unit-dict')
    })
  })

  it('hides the capacity unit field without requesting dictionaries when dictionaries is disabled', async () => {
    mockUseModuleEnabled.mockReturnValue(false)
    const { result } = renderHook(() => useResourcesResourceFormConfig())
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(dictionaryCalls()).toHaveLength(0)
    expect(result.current.fields.some((field) => field.id === 'capacityUnitValue')).toBe(false)
    expect(detailsGroupFields(result.current.groups)).not.toContain('capacityUnitValue')
  })

  it('keeps the field but renders nothing and fires no request while enablement is unknown', async () => {
    mockUseModuleEnabled.mockReturnValue(null)
    const { result } = renderHook(() => useResourcesResourceFormConfig())
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(dictionaryCalls()).toHaveLength(0)
    expect(detailsGroupFields(result.current.groups)).toContain('capacityUnitValue')
    const { container } = renderCapacityUnitField(result.current.fields)
    expect(container.textContent).toBe('')
  })
})
