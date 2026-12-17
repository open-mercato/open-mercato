/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { useOrganizationScopeDetail } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../../../i18n/en.json'
import { CompanyRelationshipTypeField } from '../CompanyRelationshipTypeField'
import { createCompanyEditFields } from '../../formConfig'
import CustomersCompaniesPage from '../../../backend/customers/companies/page'
import { ensureCustomerDictionary } from '../hooks/useCustomerDictionary'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: jest.fn(), useOrganizationScopeVersion: () => 0,
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('../hooks/useCustomerDictionary', () => ({ ensureCustomerDictionary: jest.fn() }))
jest.mock('next/navigation', () => {
  const router = { replace: jest.fn() }
  const params = new URLSearchParams()
  return { useRouter: () => router, usePathname: () => '/backend/customers/companies', useSearchParams: () => params }
})
jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({ useCustomFieldDefinitionsPayload: () => ({ data: undefined }) }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/DataTable'),
  DataTableWithFieldDefinitions: ({ data, columns }: {
    data: { id: string }[]
    columns: { accessorKey: string; cell: (context: { row: { original: { id: string } } }) => React.ReactNode }[]
  }) => data.map((record) => (
    <React.Fragment key={record.id}>
      {columns.find((column) => column.accessorKey === 'relationshipType')?.cell({ row: { original: record } })}
    </React.Fragment>
  )),
}))
jest.mock('@open-mercato/ui/backend/filters/AdvancedFilterPanel', () => ({
  AdvancedFilterPanel: ({ fields }: { fields: unknown[] }) => {
    mockFilterFields(fields)
    return null
  },
}))

const mockFilterFields = jest.fn()
const read = jest.mocked(apiCall)
const scope = jest.mocked(useOrganizationScopeDetail)
const options = { dict: { ...en, 'ui.inputs.tagsInput.removeTag': 'Remove {label}' } }
const picker = () => screen.getByRole('button', { name: en['customers.companies.relationshipTypes.label'] })
const props = { companyId: 'company', organizationId: 'record-org', value: [], onChange: jest.fn() }
const response = (items: { value: string; label: string }[], status = 200) => ({
  ok: status === 200, status, result: { items }, response: new Response(null, { status }), cacheStatus: null,
})

beforeAll(() => { Element.prototype.scrollIntoView ??= jest.fn() })

beforeEach(() => {
  jest.resetAllMocks()
  scope.mockReturnValue({ tenantId: 'tenant', organizationId: 'picker-org' })
})

it('uses the normalized dictionary labels for company list chips and multi-value filter options', async () => {
  const entry = { value: ' Strategic PARTNER ', label: 'Alliance', color: null, icon: null }
  jest.mocked(ensureCustomerDictionary).mockImplementation(async (_client, kind) => ({
    entries: kind === 'company_relationship_types' ? [entry] : [], map: {}, fullEntries: [],
  }))
  read.mockResolvedValue({ ...response([]), result: {
    items: [{ id: 'existing', relationship_type: ['strategic partner', 'retired'] }, { id: 'legacy' }],
  } })
  const filterLabel = 'Filter by company type'
  renderWithProviders(<CustomersCompaniesPage />, {
    dict: { ...en, 'customers.companies.relationshipTypes.list.filter': filterLabel },
  })
  expect(await screen.findByText('Alliance')).toBeVisible()
  expect(screen.getByText('retired').closest('[data-slot="tag"]')).toHaveClass('bg-status-neutral-bg')
  expect(screen.getByText(en['customers.companies.list.noValue'])).toBeVisible()
  expect(screen.queryByText(en['customers.companies.relationshipTypes.empty'])).toBeNull()
  expect(mockFilterFields).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({
    key: 'relationship_type', type: 'tags', label: filterLabel,
    options: [{ value: 'strategic partner', label: 'Alliance' }],
  })]))
})

it('reports a failed company list dictionary lookup, shows a retry and loads the labels on retry', async () => {
  const entry = { value: 'partner', label: 'Alliance', color: null, icon: null }
  const failure = new Error('[internal] Dictionary unavailable')
  let failing = true
  jest.mocked(ensureCustomerDictionary).mockImplementation(async (_client, kind) => {
    if (kind === 'company_relationship_types' && failing) throw failure
    return { entries: kind === 'company_relationship_types' ? [entry] : [], map: {}, fullEntries: [] }
  })
  read.mockResolvedValue({ ...response([]), result: { items: [{ id: 'existing', relationship_type: ['partner'] }] } })
  renderWithProviders(<CustomersCompaniesPage />, options)
  expect(await screen.findByRole('alert')).toHaveTextContent(en['customers.companies.list.dictionaryLoadError'])
  expect(screen.getByText('partner')).toBeVisible()
  expect(reportTelemetryError).toHaveBeenCalledWith(failure, {
    module: 'customers', code: 'customers.companies_list_dictionary_lookup_failed',
  })
  failing = false
  fireEvent.click(screen.getByRole('button', { name: en['customers.companies.detail.error.retry'] }))
  expect(await screen.findByText('Alliance')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(reportTelemetryError).toHaveBeenCalledTimes(1)
})

it('explains a create form without a target organization instead of rendering an unexplained disabled picker', async () => {
  scope.mockReturnValue({ tenantId: 'tenant', organizationId: null })
  renderWithProviders(<CompanyRelationshipTypeField {...props} companyId={undefined} organizationId={null} />, options)
  expect(screen.getByText(en['customers.companies.relationshipTypes.organizationRequired'])).toBeVisible()
  expect(picker()).toBeDisabled()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(read).not.toHaveBeenCalled()
})

it('renders a saved token while loading and preserves it when retired until explicitly removed', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof response>>()
  read.mockReturnValueOnce(pending.promise)
  renderWithProviders(<CompanyRelationshipTypeField {...props} value={['retired']} />, options)
  expect(screen.getByText('retired').closest('[data-slot="tag"]')).toBeVisible()
  await act(async () => pending.resolve(response([])))
  expect(screen.getByText('retired').closest('[data-slot="tag"]')).toHaveClass('bg-status-neutral-bg')
  expect(screen.getByText(en['customers.companies.relationshipTypes.retained'])).toBeVisible()
  expect(screen.getByText(en['customers.companies.relationshipTypes.empty'])).toBeVisible()
  expect(props.onChange).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Remove retired' }))
  expect(props.onChange).toHaveBeenCalledWith([])
})

it.each(['network', 'http'])('keeps saved chips through a %s failure and recovers on retry', async (failure) => {
  if (failure === 'network') read.mockRejectedValueOnce(new TypeError())
  else read.mockResolvedValueOnce(response([], 403))
  read.mockResolvedValueOnce(response([{ value: 'supplier', label: 'Licensed supplier' }]))
  renderWithProviders(<CompanyRelationshipTypeField {...props} value={['supplier']} />, options)
  expect(await screen.findByRole('alert')).toHaveTextContent(en['customers.companies.relationshipTypes.loadError'])
  expect(screen.getByRole('button', { name: 'Remove supplier' })).toBeEnabled()
  expect(screen.queryByText(en['customers.companies.relationshipTypes.retained'])).toBeNull()
  if (failure === 'network') {
    expect(reportTelemetryError).toHaveBeenCalledWith(expect.any(TypeError), expect.objectContaining({
      module: 'customers', code: 'customers.company_relationship_type_lookup_failed',
    }))
  }
  fireEvent.click(screen.getByRole('button', { name: en['customers.companies.detail.error.retry'] }))
  expect(await screen.findByRole('button', { name: 'Remove Licensed supplier' })).toBeEnabled()
  expect(props.onChange).not.toHaveBeenCalled()
})

it('matches normalized tokens to dictionary labels and only adds offered options', async () => {
  read.mockResolvedValue(response([
    { value: ' Strategic Partner ', label: 'Alliance' }, { value: ' Key SUPPLIER ', label: 'Vendor' },
  ]))
  renderWithProviders(<CompanyRelationshipTypeField {...props} value={[' Strategic Partner ', 'STRATEGIC PARTNER']} />, options)
  expect(await screen.findByRole('button', { name: 'Remove Alliance' })).toBeVisible()
  fireEvent.click(picker())
  const input = screen.getByRole('combobox')
  fireEvent.change(input, { target: { value: 'unlisted' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(props.onChange).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: 'Vendor' } })
  fireEvent.click(screen.getByRole('option', { name: 'Vendor' }))
  expect(props.onChange).toHaveBeenCalledWith(['strategic partner', 'key supplier'])
  expect(read.mock.calls[0][0]).toBe('/api/customers/dictionaries/company_relationship_types?organizationId=record-org&locale=en')
})

it('clears create selections on a scope change and ignores the aborted lookup even when it finishes late', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof response>>()
  read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response([{ value: 'local', label: 'Local option' }]))
  const createProps = { ...props, organizationId: null, companyId: undefined, value: ['old'] }
  const { rerender } = renderWithProviders(<CompanyRelationshipTypeField {...createProps} />, options)
  expect(read.mock.calls[0][0]).toContain('organizationId=picker-org')
  const oldSignal = read.mock.calls[0][1]?.signal
  expect(createProps.onChange).not.toHaveBeenCalled()
  scope.mockReturnValue({ tenantId: 'tenant', organizationId: 'new-org' })
  rerender(<CompanyRelationshipTypeField {...createProps} />)
  expect(oldSignal?.aborted).toBe(true)
  expect(createProps.onChange).toHaveBeenCalledTimes(1)
  expect(createProps.onChange).toHaveBeenCalledWith([])
  rerender(<CompanyRelationshipTypeField {...createProps} value={[]} />)
  await act(async () => pending.resolve(response([{ value: 'old', label: 'Stale suggestion' }])))
  await waitFor(() => expect(picker()).toBeEnabled())
  fireEvent.click(picker())
  expect(await screen.findByRole('option', { name: 'Local option' })).toBeVisible()
  expect(screen.queryByText('Stale suggestion')).toBeNull()
  expect(screen.queryByText('old')).toBeNull()
  expect(reportTelemetryError).not.toHaveBeenCalled()
})

it('allows removal at the 32-type limit and enables another option after a removal', async () => {
  const selected = Array.from({ length: 32 }, (_, index) => `type-${index}`)
  read.mockResolvedValue(response([
    { value: selected[0], label: 'Selected' }, { value: 'extra', label: 'Extra' },
  ]))
  const { rerender } = renderWithProviders(<CompanyRelationshipTypeField {...props} value={selected} />, options)
  await waitFor(() => expect(picker()).toBeEnabled())
  fireEvent.click(picker())
  expect(screen.getByRole('option', { name: 'Extra' })).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(screen.getByRole('option', { name: 'Selected' }))
  expect(props.onChange).toHaveBeenCalledWith(selected.slice(1))
  rerender(<CompanyRelationshipTypeField {...props} value={selected.slice(1)} />)
  fireEvent.click(screen.getByRole('option', { name: 'Extra' }))
  expect(props.onChange).toHaveBeenLastCalledWith([...selected.slice(1), 'extra'])
})

it('preserves assigned edit tokens when the record organization is unavailable', async () => {
  read.mockResolvedValue(response([{ value: 'local', label: 'Local option' }]))
  const editProps = { ...props, value: ['local'] }
  const { rerender } = renderWithProviders(<CompanyRelationshipTypeField {...editProps} />, options)
  expect(await screen.findByRole('button', { name: 'Remove Local option' })).toBeEnabled()
  rerender(<CompanyRelationshipTypeField {...editProps} organizationId={null} />)
  expect(screen.getByText('local')).toBeVisible()
  expect(picker()).toBeDisabled()
  expect(read).toHaveBeenCalledTimes(1)
  expect(editProps.onChange).not.toHaveBeenCalled()
})

it('reloads choices after any new field error, whatever its wording, when an option was retired during editing', async () => {
  read.mockResolvedValueOnce(response([{ value: 'local', label: 'Local option' }])).mockResolvedValueOnce(response([]))
  const editProps = { ...props, value: ['local'] }
  const { rerender } = renderWithProviders(<CompanyRelationshipTypeField {...editProps} />, options)
  expect(await screen.findByRole('button', { name: 'Remove Local option' })).toBeEnabled()
  rerender(<CompanyRelationshipTypeField {...editProps} error="Server-worded validation message" />)
  expect(await screen.findByText(en['customers.companies.relationshipTypes.retained'])).toBeVisible()
  expect(screen.getByRole('button', { name: 'Remove local' })).toBeEnabled()
  expect(read).toHaveBeenCalledTimes(2)
  expect(editProps.onChange).not.toHaveBeenCalled()
  rerender(<CompanyRelationshipTypeField {...editProps} />)
  expect(read).toHaveBeenCalledTimes(2)
})

function renderCompanyEditTypeField(readOnlyRelationshipTypes: boolean, value: string[]) {
  const field = createCompanyEditFields((key, fallback) => fallback ?? key, { includeRelationshipTypes: true, readOnlyRelationshipTypes })
    .find((entry) => entry.id === 'relationshipType')
  if (field?.type !== 'custom') throw new Error('[internal] The company edit form must offer the company types field')
  const setValue = jest.fn()
  renderWithProviders(
    <>{field.component({ id: 'relationshipType', value, values: { id: 'company', organizationId: 'record-org' }, setValue })}</>,
    options,
  )
  return setValue
}

it('shows a viewer the assigned company types without the picker or remove controls', async () => {
  read.mockResolvedValue(response([{ value: 'investor', label: 'Investor' }]))
  const setValue = renderCompanyEditTypeField(true, ['investor', 'retired'])
  expect(await screen.findByText('Investor')).toBeVisible()
  expect(screen.getByText(en['customers.companies.relationshipTypes.retained'])).toBeVisible()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByText(en['customers.companies.relationshipTypes.placeholder'])).toBeNull()
  expect(setValue).not.toHaveBeenCalled()
})

it('keeps the picker and remove controls on the company edit form for a company manager', async () => {
  read.mockResolvedValue(response([{ value: 'investor', label: 'Investor' }]))
  const setValue = renderCompanyEditTypeField(false, ['investor'])
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Investor' }))
  expect(setValue).toHaveBeenCalledWith([])
  expect(picker()).toBeEnabled()
})

it('tells a viewer the company has no types and hides a dictionary failure it does not need', async () => {
  read.mockResolvedValue(response([], 503))
  renderWithProviders(<CompanyRelationshipTypeField {...props} readOnly />, options)
  expect(screen.getByText(en['customers.companies.relationshipTypes.empty'])).toBeVisible()
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  await act(async () => {})
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})
