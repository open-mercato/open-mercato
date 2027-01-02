import { apiCall } from '../utils/apiCall'
import {
  buildAdvancedFilterFieldsFromCustomFields,
  buildCustomFieldOptionsLoader,
  buildFilterDefsFromCustomFields,
  type CustomFieldDefDto,
} from '../utils/customFieldFilters'
import { CURRENCY_OPTIONS_URL } from '@open-mercato/shared/modules/entities/kinds'

jest.mock('../utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>

describe('buildFilterDefsFromCustomFields', () => {
  it('maps boolean/select/text and respects filterable/multi', () => {
    const defs: CustomFieldDefDto[] = [
      { key: 'blocked', kind: 'boolean', filterable: true },
      {
        key: 'severity',
        kind: 'select',
        filterable: true,
        options: [
          { value: 'low', label: 'low' },
          { value: 'medium', label: 'medium' },
          { value: 'high', label: 'high' },
        ],
      },
      {
        key: 'labels',
        kind: 'select',
        filterable: true,
        options: [
          { value: 'bug', label: 'bug' },
          { value: 'feature', label: 'feature' },
        ],
        multi: true,
      },
      {
        key: 'regions',
        kind: 'dictionary',
        filterable: true,
        optionsUrl: '/api/dictionaries/dictionary-1/entries',
        multi: true,
      },
      { key: 'notes', kind: 'multiline', filterable: true },
      { key: 'work_phone', kind: 'phone', filterable: true },
      { key: 'hidden', kind: 'text', filterable: false },
    ]

    const out = buildFilterDefsFromCustomFields(defs)

    // boolean => checkbox
    expect(out.find(f => f.id === 'cf_blocked')!.type).toBe('checkbox')
    // select single => select with options and multiple false
    const sev = out.find(f => f.id === 'cf_severity')!
    expect(sev.type).toBe('select')
    if (sev.type !== 'select') throw new Error('expected select')
    expect(sev.multiple).toBeFalsy()
    expect((sev.options || []).map((o) => o.value)).toEqual(['low','medium','high'])
    // select multi => select with multiple true and id with In suffix
    const labels = out.find(f => f.id === 'cf_labelsIn')!
    expect(labels.type).toBe('select')
    if (labels.type !== 'select') throw new Error('expected select')
    expect(labels.multiple).toBe(true)
    expect((labels.options || []).map((o) => o.value)).toEqual(['bug','feature'])
    const regions = out.find(f => f.id === 'cf_regionsIn')!
    expect(regions.type).toBe('select')
    if (regions.type !== 'select') throw new Error('expected select')
    expect(regions.multiple).toBe(true)
    expect(typeof regions.loadOptions).toBe('function')
    // text-like (multiline) => text
    expect(out.find(f => f.id === 'cf_notes')!.type).toBe('text')
    // phone filters as free text
    expect(out.find(f => f.id === 'cf_work_phone')!.type).toBe('text')
    // non-filterable omitted
    expect(out.some(f => f.id === 'cf_hidden')).toBe(false)
  })

  it('maps multi text to tags with async suggestions support', () => {
    const defs: CustomFieldDefDto[] = [
      {
        key: 'labels',
        kind: 'text',
        filterable: true,
        multi: true,
        options: [
          { value: 'bug', label: 'bug' },
          { value: 'feature', label: 'feature' },
        ],
      },
    ]
    const out = buildFilterDefsFromCustomFields(defs)
    const labels = out.find(f => f.id === 'cf_labelsIn')!
    expect(labels.type).toBe('tags')
    if (labels.type !== 'tags') throw new Error('expected tags')
    expect((labels.options || []).map((o) => o.value)).toEqual(['bug','feature'])
  })
})

describe('buildCustomFieldOptionsLoader', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('returns undefined when the definition has no remote options source', () => {
    expect(buildCustomFieldOptionsLoader({ kind: 'select' })).toBeUndefined()
  })

  it('loads dictionary entries from optionsUrl', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { items: [{ value: 'north', label: 'North' }, { value: 'south', label: 'South' }] },
      response: {} as Response,
      cacheStatus: null,
    })
    const loader = buildCustomFieldOptionsLoader({ kind: 'dictionary', optionsUrl: '/api/dictionaries/dictionary-1/entries' })
    await expect(loader!()).resolves.toEqual([
      { value: 'north', label: 'North' },
      { value: 'south', label: 'South' },
    ])
    expect(mockApiCall.mock.calls[0][0]).toBe('/api/dictionaries/dictionary-1/entries')
  })

  it('uses the currency options endpoint for currency fields', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { items: [] }, response: {} as Response, cacheStatus: null })
    const loader = buildCustomFieldOptionsLoader({ kind: 'currency' })
    await loader!('eu')
    expect(String(mockApiCall.mock.calls[0][0])).toContain(CURRENCY_OPTIONS_URL)
    expect(String(mockApiCall.mock.calls[0][0])).toContain('query=eu')
  })

  it('returns an empty list when the request fails', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 500, result: null, response: {} as Response, cacheStatus: null })
    const loader = buildCustomFieldOptionsLoader({ kind: 'relation', optionsUrl: '/api/customers/people/options' })
    await expect(loader!()).resolves.toEqual([])
  })
})

describe('buildAdvancedFilterFieldsFromCustomFields', () => {
  it('sets loadOptions for dictionary fields backed by optionsUrl', () => {
    const fields = buildAdvancedFilterFieldsFromCustomFields([
      { key: 'regions', kind: 'dictionary', filterable: true, multi: true, optionsUrl: '/api/dictionaries/dictionary-1/entries' },
      { key: 'severity', kind: 'select', filterable: true, options: [{ value: 'low', label: 'Low' }] },
    ])
    const regions = fields.find((field) => field.key === 'cf_regions')!
    expect(regions.type).toBe('select')
    expect(typeof regions.loadOptions).toBe('function')
    const severity = fields.find((field) => field.key === 'cf_severity')!
    expect(severity.options).toEqual([{ value: 'low', label: 'Low' }])
    expect(severity.loadOptions).toBeUndefined()
  })
})
