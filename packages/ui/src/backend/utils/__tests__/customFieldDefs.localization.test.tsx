/** @jest-environment jsdom */
import * as React from 'react'
import { renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { useCustomFieldDefs, type CustomFieldDefDto } from '../customFieldDefs'
import { applyCustomFieldVisibility } from '../customFieldColumns'
import { useAutoDiscoveredFields } from '../useAutoDiscoveredFields'

const entityId = 'customers:customer_person_profile'
const prefix = `entities.customFieldText.${entityId}.marketing_birth_date`
const definitions: CustomFieldDefDto[] = [
  { entityId, key: 'marketing_birth_date', kind: 'date', label: 'Birth date', description: 'Used by birthday campaigns.', filterable: true },
  { entityId, key: 'custom_note', kind: 'text', label: 'Our custom note' },
  { entityId: 'other:person', key: 'marketing_birth_date', kind: 'date', label: 'Other birth date' },
  { key: 'legacy', kind: 'text', label: 'Legacy field' },
]
const queryKey = ['customFieldDefs', entityId, 'fieldset:default']
const polishDictionary = { [`${prefix}.label`]: 'Data urodzenia', [`${prefix}.description`]: 'Używana w kampaniach urodzinowych.' }

function cachedClient(): QueryClient {
  const client = new QueryClient()
  client.setQueryData(queryKey, definitions)
  return client
}

describe('custom field definition localization for list consumers', () => {
  it('updates list headers, chooser and filter labels when locale changes without changing cached definitions', () => {
    const client = cachedClient()
    let polish = false
    function Wrapper({ children }: { children?: React.ReactNode }) {
      return (
        <QueryClientProvider client={client}>
          <I18nProvider locale={polish ? 'pl' : 'en'} dict={polish ? polishDictionary : {}}>
            {children}
          </I18nProvider>
        </QueryClientProvider>
      )
    }
    const { result, rerender, unmount } = renderHook(() => {
      const { data = [] } = useCustomFieldDefs(entityId, { enabled: false })
      const listDefinitions = data.filter((item) => item.entityId === entityId || !item.entityId)
      const columns = applyCustomFieldVisibility([], listDefinitions)
      const discovered = useAutoDiscoveredFields({ columns, customFieldDefs: listDefinitions })
      return { data, columns, discovered }
    }, { wrapper: Wrapper })

    expect(result.current.columns[0].header).toBe('Birth date')
    polish = true
    rerender()
    expect(result.current.columns[0].header).toBe('Data urodzenia')
    expect(result.current.discovered.columnChooserFields[0].label).toBe('Data urodzenia')
    expect(result.current.discovered.advancedFilterFields[0].label).toBe('Data urodzenia')
    expect(result.current.data[0].description).toBe('Używana w kampaniach urodzinowych.')
    expect(result.current.data.slice(1)).toEqual(definitions.slice(1))
    expect(client.getQueryData(queryKey)).toEqual(definitions)
    polish = false
    rerender()
    expect(result.current.columns[0].header).toBe('Birth date')
    unmount()
    client.clear()
  })

  it('localizes before an existing custom selector runs', () => {
    const client = cachedClient()
    const { result, unmount } = renderHook(() => useCustomFieldDefs(entityId, {
      enabled: false,
      select: (items) => items.map((item) => item.label),
    }), { wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <I18nProvider locale="pl" dict={polishDictionary}>{children}</I18nProvider>
      </QueryClientProvider>
    ) })
    expect(result.current.data).toEqual(['Data urodzenia', 'Our custom note', 'Other birth date', 'Legacy field'])
    unmount()
    client.clear()
  })

  it('keeps the existing provider-free hook and fallback labels working', () => {
    const client = cachedClient()
    const { result, unmount } = renderHook(() => useCustomFieldDefs(entityId, { enabled: false }), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
    expect(result.current.data).toEqual(definitions)
    unmount()
    client.clear()
  })
})
