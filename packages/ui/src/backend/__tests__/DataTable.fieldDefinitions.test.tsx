/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { LegacyColumnDef } from '@tanstack/react-table/legacy'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable } from '../DataTable'
import { readApiResultOrThrow } from '../utils/apiCall'
import { applyCustomFieldVisibility } from '../utils/customFieldColumns'
import { invalidateCustomFieldDefs, useCustomFieldDefinitionsPayload } from '../utils/customFieldDefs'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

jest.mock('../utils/apiCall', () => ({
  ...jest.requireActual('../utils/apiCall'),
  readApiResultOrThrow: jest.fn(),
}))

const readApi = jest.mocked(readApiResultOrThrow)
const customerEntity = 'customers:customer_entity'
const firstScope = { organizationId: 'org-a', tenantId: 'tenant-a' }
const secondScope = { organizationId: 'org-b', tenantId: 'tenant-b' }
const rows = [{ id: '1', name: 'Ada', cf_segment: 'Partner' }]

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <I18nProvider locale="en" dict={{}}>{children}</I18nProvider>
      </QueryClientProvider>
    )
  }
}

function CrmList({ profile, renderCount }: { profile: string; renderCount: number }) {
  const entityIds = [customerEntity, profile]
  const { data, refetch } = useCustomFieldDefinitionsPayload(entityIds)
  const columns: LegacyColumnDef<(typeof rows)[number]>[] = [{ accessorKey: 'name', header: 'Name' }]

  return (
    <>
      <div>Render {renderCount}</div>
      <button type="button" onClick={() => void refetch()}>Refresh definitions</button>
      <DataTable
        title="Customers"
        columns={applyCustomFieldVisibility(columns, data?.items ?? [])}
        data={rows}
        entityIds={entityIds}
        columnChooser={{ auto: true }}
        filterValues={{}}
        onFiltersApply={() => {}}
      />
    </>
  )
}

function definitionRequests() {
  return readApi.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/entities/definitions?'))
}

function segmentDefinition(label: string) {
  return { items: [{ entityId: customerEntity, key: 'segment', kind: 'text', label, filterable: true }] }
}

describe('DataTable custom field definition requests', () => {
  beforeEach(() => {
    readApi.mockReset()
    emitOrganizationScopeChanged(firstScope)
  })

  it.each([
    'customers:customer_person_profile',
    'customers:customer_company_profile',
  ])('shares the parent, fieldset, chooser and filter reads for %s across rerenders', async (profile) => {
    let label = 'Organization A segment'
    readApi.mockImplementation(async () => segmentDefinition(label))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<CrmList profile={profile} renderCount={0} />, { wrapper: createWrapper(client) })
    try {
      const expectedUrl = `/api/entities/definitions?entityId=${encodeURIComponent(customerEntity)}&entityId=${encodeURIComponent(profile)}`
      expect(await screen.findByRole('columnheader', { name: 'Organization A segment' })).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
      expect((await screen.findAllByText('Organization A segment')).length).toBeGreaterThan(1)

      view.rerender(<CrmList profile={profile} renderCount={1} />)
      view.rerender(<CrmList profile={profile} renderCount={2} />)
      await act(async () => {})
      expect(definitionRequests()).toEqual([expectedUrl])

      label = 'Organization B segment'
      act(() => emitOrganizationScopeChanged(secondScope))
      expect(await screen.findByRole('columnheader', { name: 'Organization B segment' })).toBeVisible()
      expect(screen.queryByRole('columnheader', { name: 'Organization A segment' })).not.toBeInTheDocument()
      expect(definitionRequests()).toEqual([expectedUrl, expectedUrl])

      label = 'Manually refreshed segment'
      fireEvent.click(screen.getByRole('button', { name: 'Refresh definitions' }))
      expect(await screen.findByRole('columnheader', { name: 'Manually refreshed segment' })).toBeVisible()
      expect(definitionRequests()).toEqual([expectedUrl, expectedUrl, expectedUrl])

      label = 'Edited segment'
      await act(async () => { await invalidateCustomFieldDefs(client, profile) })
      expect(await screen.findByRole('columnheader', { name: 'Edited segment' })).toBeVisible()
      expect(definitionRequests()).toEqual([expectedUrl, expectedUrl, expectedUrl, expectedUrl])
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it('uses a separate cache key for each fieldset and reuses an active key', async () => {
    readApi.mockImplementation(async (requestUrl) => {
      const url = new URL(String(requestUrl), 'http://localhost')
      return segmentDefinition(url.searchParams.get('fieldset') ?? 'Default')
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = renderHook(({ fieldset }: { fieldset?: string }) => {
      const definitions = useCustomFieldDefinitionsPayload(customerEntity)
      const filtered = useCustomFieldDefinitionsPayload(customerEntity, { fieldset })
      return { definitions, filtered }
    }, { wrapper: createWrapper(client), initialProps: {} })
    try {
      await waitFor(() => expect(view.result.current.filtered.data?.items?.[0]?.label).toBe('Default'))
      expect(definitionRequests()).toHaveLength(1)

      view.rerender({ fieldset: ' retail ' })
      await waitFor(() => expect(view.result.current.filtered.data?.items?.[0]?.label).toBe('retail'))
      expect(view.result.current.definitions.data?.items?.[0]?.label).toBe('Default')

      view.rerender({ fieldset: 'wholesale' })
      await waitFor(() => expect(view.result.current.filtered.data?.items?.[0]?.label).toBe('wholesale'))
      view.rerender({ fieldset: 'retail' })
      await waitFor(() => expect(view.result.current.filtered.data?.items?.[0]?.label).toBe('retail'))
      expect(definitionRequests()).toEqual([
        `/api/entities/definitions?entityId=${encodeURIComponent(customerEntity)}`,
        `/api/entities/definitions?entityId=${encodeURIComponent(customerEntity)}&fieldset=retail`,
        `/api/entities/definitions?entityId=${encodeURIComponent(customerEntity)}&fieldset=wholesale`,
      ])
    } finally {
      view.unmount()
      client.clear()
    }
  })
})
