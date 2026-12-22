/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { LegacyColumnDef } from '@tanstack/react-table/legacy'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable, DataTableWithFieldDefinitions } from '../DataTable'
import { readApiResultOrThrow } from '../utils/apiCall'
import { applyCustomFieldVisibility } from '../utils/customFieldColumns'
import { invalidateCustomFieldDefs, useCustomFieldDefinitionsPayload, useCustomFieldDefs } from '../utils/customFieldDefs'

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
      <DataTableWithFieldDefinitions
        title="Customers"
        columns={applyCustomFieldVisibility(columns, data?.items ?? [])}
        definitions={data}
        data={rows}
        entityIds={entityIds}
        columnChooser={{ auto: true }}
        filters={[{ id: 'status', label: 'Status', type: 'text' }]}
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
  return {
    items: [{
      entityId: customerEntity,
      key: 'segment',
      kind: 'select',
      multi: true,
      label,
      filterable: true,
      options: [{ value: label, label: `${label} option` }],
    }],
  }
}

describe('DataTable custom field definition requests', () => {
  beforeEach(() => {
    readApi.mockReset()
    emitOrganizationScopeChanged(firstScope)
  })

  it.each([
    ['organization', 'customers:customer_person_profile', { ...firstScope, organizationId: 'org-b' }],
    ['tenant', 'customers:customer_company_profile', { ...firstScope, tenantId: 'tenant-b' }],
  ] as const)('shares definition reads across rerenders and isolates filter options during a %s switch', async (_scope, profile, secondScope) => {
    let label = 'Initial scope segment'
    readApi.mockImplementation(async () => segmentDefinition(label))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<CrmList profile={profile} renderCount={0} />, { wrapper: createWrapper(client) })
    try {
      const expectedUrl = `/api/entities/definitions?entityId=${encodeURIComponent(customerEntity)}&entityId=${encodeURIComponent(profile)}`
      expect(await screen.findByRole('columnheader', { name: 'Initial scope segment' })).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
      expect(await screen.findByRole('checkbox', { name: 'Initial scope segment option' })).toBeVisible()

      view.rerender(<CrmList profile={profile} renderCount={1} />)
      view.rerender(<CrmList profile={profile} renderCount={2} />)
      await act(async () => {})
      expect(definitionRequests()).toEqual([expectedUrl])

      const oldScopeResponse = Promise.withResolvers<ReturnType<typeof segmentDefinition>>()
      readApi.mockImplementationOnce(() => oldScopeResponse.promise)
      fireEvent.click(screen.getByRole('button', { name: 'Refresh definitions' }))
      await waitFor(() => expect(definitionRequests()).toEqual([expectedUrl, expectedUrl]))
      expect(screen.getByRole('checkbox', { name: 'Initial scope segment option' })).toBeVisible()

      const newScopeResponse = Promise.withResolvers<ReturnType<typeof segmentDefinition>>()
      readApi.mockImplementationOnce(() => newScopeResponse.promise)
      act(() => emitOrganizationScopeChanged(secondScope))
      await waitFor(() => expect(definitionRequests()).toEqual([expectedUrl, expectedUrl, expectedUrl]))
      expect(screen.getByText('Status')).toBeVisible()
      expect(screen.queryByRole('columnheader', { name: 'Initial scope segment' })).not.toBeInTheDocument()
      expect(screen.queryByRole('columnheader', { name: 'New scope segment' })).not.toBeInTheDocument()
      expect(screen.queryByRole('checkbox', { name: /scope segment option/ })).not.toBeInTheDocument()

      newScopeResponse.resolve(segmentDefinition('New scope segment'))
      expect(await screen.findByRole('columnheader', { name: 'New scope segment' })).toBeVisible()
      expect(await screen.findByRole('checkbox', { name: 'New scope segment option' })).toBeVisible()
      expect(screen.getAllByRole('checkbox', { name: /scope segment option/ })).toHaveLength(1)

      await act(async () => {
        oldScopeResponse.resolve(segmentDefinition('Late old scope segment'))
        await oldScopeResponse.promise
      })
      await waitFor(() => expect(client.isFetching()).toBe(0))
      expect(screen.queryByRole('columnheader', { name: 'Late old scope segment' })).not.toBeInTheDocument()
      expect(screen.queryByRole('checkbox', { name: 'Late old scope segment option' })).not.toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: 'New scope segment option' })).toBeVisible()
      expect(screen.getAllByRole('checkbox', { name: /scope segment option/ })).toHaveLength(1)

      label = 'Manually refreshed segment'
      fireEvent.click(screen.getByRole('button', { name: 'Refresh definitions' }))
      expect(await screen.findByRole('columnheader', { name: 'Manually refreshed segment' })).toBeVisible()
      expect(definitionRequests()).toEqual([expectedUrl, expectedUrl, expectedUrl, expectedUrl])

      label = 'Edited segment'
      await act(async () => { await invalidateCustomFieldDefs(client, profile) })
      expect(await screen.findByRole('columnheader', { name: 'Edited segment' })).toBeVisible()
      expect(definitionRequests()).toEqual([expectedUrl, expectedUrl, expectedUrl, expectedUrl, expectedUrl])
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it('keeps legacy parent refreshes linked to the table filter options', async () => {
    const entityId = 'catalog:catalog_product'
    const entityIds = [entityId]
    const columns = [{ accessorKey: 'name', header: 'Name' }]
    let label = 'Original segment'
    readApi.mockImplementation(async () => ({
      items: [{
        entityId,
        key: 'segment',
        kind: 'select',
        multi: true,
        label: 'Segment',
        filterable: true,
        options: [{ value: 'segment', label }],
      }],
    }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    function ProductsList() {
      const scopeVersion = useOrganizationScopeVersion()
      const { data, refetch } = useCustomFieldDefs(entityId, { keyExtras: [scopeVersion] })
      return (
        <>
          <button type="button" onClick={() => void refetch()}>Refresh product definitions</button>
          <DataTable
            columns={applyCustomFieldVisibility(columns, data ?? [])}
            data={rows}
            entityIds={entityIds}
            customFieldFilterKeyExtras={[scopeVersion]}
            filterValues={{}}
            onFiltersApply={() => {}}
          />
        </>
      )
    }

    const view = render(<ProductsList />, { wrapper: createWrapper(client) })
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Filters' }))
      expect(await screen.findByRole('checkbox', { name: 'Original segment' })).toBeInTheDocument()

      label = 'Refreshed segment'
      fireEvent.click(screen.getByRole('button', { name: 'Refresh product definitions' }))
      expect(await screen.findByRole('checkbox', { name: 'Refreshed segment' })).toBeInTheDocument()
      expect(screen.queryByRole('checkbox', { name: 'Original segment' })).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it('retains a selected fieldset through failed and successful same-key refreshes', async () => {
    const entityIds = [customerEntity]
    const onFieldsetChange = jest.fn()
    let failRefresh = false
    readApi.mockImplementation(async (requestUrl) => {
      const fieldset = new URL(String(requestUrl), 'http://localhost').searchParams.get('fieldset')
      if (!fieldset && failRefresh) throw new Error('Temporary definitions error')
      return {
        ...segmentDefinition(fieldset ?? 'Segment'),
        fieldsetsByEntity: {
          [customerEntity]: [
            { code: 'retail', label: 'Retail' },
            { code: 'wholesale', label: 'Wholesale' },
          ],
        },
      }
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    function TableWithRefresh() {
      const { data, isError, refetch } = useCustomFieldDefinitionsPayload(entityIds)
      return (
        <>
          <button type="button" onClick={() => void refetch()}>Refresh fieldsets</button>
          <div role="status">{isError ? 'Fieldsets refresh failed' : 'Fieldsets ready'}</div>
          <DataTableWithFieldDefinitions
            columns={[{ accessorKey: 'name', header: 'Name' }]}
            data={rows}
            entityIds={entityIds}
            definitions={data}
            onSearchChange={() => {}}
            onCustomFieldFilterFieldsetChange={onFieldsetChange}
          />
        </>
      )
    }

    const previousScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = jest.fn()
    const view = render(<TableWithRefresh />, { wrapper: createWrapper(client) })
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Filters' }))
      const fieldset = await screen.findByRole('combobox')
      expect(fieldset).toHaveTextContent('Retail')
      fireEvent.keyDown(fieldset, { key: 'Enter' })
      fireEvent.keyDown(await screen.findByRole('option', { name: 'Wholesale' }), { key: 'Enter' })
      await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('Wholesale'))
      onFieldsetChange.mockClear()

      failRefresh = true
      fireEvent.click(screen.getByRole('button', { name: 'Refresh fieldsets' }))
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Fieldsets refresh failed'))
      expect(screen.getByRole('combobox')).toHaveTextContent('Wholesale')

      failRefresh = false
      fireEvent.click(screen.getByRole('button', { name: 'Refresh fieldsets' }))
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Fieldsets ready'))
      expect(screen.getByRole('combobox')).toHaveTextContent('Wholesale')
      expect(onFieldsetChange).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      client.clear()
      Element.prototype.scrollIntoView = previousScrollIntoView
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
