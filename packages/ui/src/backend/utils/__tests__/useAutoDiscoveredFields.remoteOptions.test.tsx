/**
 * @jest-environment jsdom
 */
import { renderHook } from '@testing-library/react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { apiCall } from '../apiCall'
import { useAutoDiscoveredFields } from '../useAutoDiscoveredFields'
import type { CustomFieldDefDto } from '../customFieldDefs'

jest.mock('../apiCall', () => ({
  apiCall: jest.fn(),
}))

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>

type Row = { id: string }

const COLUMNS: ColumnDef<Row>[] = []

const CUSTOM_FIELD_DEFS = [
  { key: 'regions', label: 'Regions', kind: 'dictionary', multi: true, optionsUrl: '/api/dictionaries/dictionary-1/entries' },
  { key: 'severity', label: 'Severity', kind: 'select', options: [{ value: 'low', label: 'Low' }] },
  { key: 'note', label: 'Note', kind: 'text', optionsUrl: '/api/ignored' },
] as unknown as CustomFieldDefDto[]

function renderFields() {
  return renderHook(() => useAutoDiscoveredFields<Row>({ columns: COLUMNS, customFieldDefs: CUSTOM_FIELD_DEFS })).result.current
}

describe('useAutoDiscoveredFields remote custom field options', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('loads dictionary entries for dictionary custom fields', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { items: [{ value: 'north', label: 'North' }] },
      response: {} as Response,
      cacheStatus: null,
    })
    const { advancedFilterFields } = renderFields()
    const regions = advancedFilterFields.find((field) => field.key === 'cf_regions')!
    expect(regions.type).toBe('select')
    expect(typeof regions.loadOptions).toBe('function')
    await expect(regions.loadOptions!()).resolves.toEqual([{ value: 'north', label: 'North' }])
    expect(mockApiCall.mock.calls[0][0]).toBe('/api/dictionaries/dictionary-1/entries')
  })

  it('keeps static options for select fields without a remote source', () => {
    const { advancedFilterFields } = renderFields()
    const severity = advancedFilterFields.find((field) => field.key === 'cf_severity')!
    expect(severity.options).toEqual([{ value: 'low', label: 'Low' }])
    expect(severity.loadOptions).toBeUndefined()
  })

  it('does not attach remote options to non-select fields', () => {
    const { advancedFilterFields } = renderFields()
    expect(advancedFilterFields.find((field) => field.key === 'cf_note')!.loadOptions).toBeUndefined()
  })
})
