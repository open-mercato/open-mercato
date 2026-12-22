/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { Dialog, DialogContent, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { ParentCompanySelectField } from '../ParentCompanySelectField'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const dictionary: Record<string, string> = jest.requireActual('../../../i18n/en.json')
  type Params = Record<string, string | number>
  return {
    useT: () => (key: string, fallbackOrParams?: string | Params, params?: Params) => {
      const template = dictionary[key] ?? (typeof fallbackOrParams === 'string' ? fallbackOrParams : key)
      const values = typeof fallbackOrParams === 'object' ? fallbackOrParams : params
      return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => String(values?.[name] ?? match))
    },
  }
})

const read = jest.mocked(readApiResultOrThrow)
const props = { companyId: 'child', organizationId: 'local', value: null, displayName: '', onChange: jest.fn() }
const row = (id: string, displayName: string, organization = 'local') => ({
  id, display_name: displayName, organization_id: organization,
})
const openPicker = () => fireEvent.click(screen.getByRole('button', { name: /^Parent company/ }))

beforeAll(() => {
  Element.prototype.scrollIntoView ??= jest.fn()
})
beforeEach(() => { jest.resetAllMocks() })

it('hydrates the selected label and keeps it through empty results and empty search changes until explicitly cleared', async () => {
  read.mockResolvedValue({ items: [], totalPages: 0 })
  render(<ParentCompanySelectField {...props} value="parent" displayName="Acme" />)
  expect(screen.getByRole('button', { name: 'Parent company: Acme' })).toBeVisible()
  expect(read).not.toHaveBeenCalled()
  openPicker()
  const search = screen.getByRole('combobox')
  fireEvent.change(search, { target: { value: 'unmatched' } })
  fireEvent.change(search, { target: { value: '' } })
  await screen.findByText('No matching companies.')
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(props.onChange).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Clear parent company' }))
  expect(props.onChange).toHaveBeenCalledWith(null, '')
})

it('labels an unresolved stored parent as unavailable without rendering its id as a company name', () => {
  render(<ParentCompanySelectField {...props} value="inaccessible-id" />)
  expect(screen.queryByText('inaccessible-id')).toBeNull()
  expect(screen.getByRole('button', { name: 'Parent company: Unavailable company' })).toHaveTextContent('Unavailable company')
  expect(screen.getByRole('button', { name: 'Clear parent company' })).toBeEnabled()
  expect(props.onChange).not.toHaveBeenCalled()
})

it('pages past excluded records, sorts eligible names, and commits only a chosen company', async () => {
  read.mockResolvedValueOnce({ items: [row('child', 'Self'), row('foreign', 'Outside', 'elsewhere')], totalPages: 2 })
    .mockResolvedValueOnce({ items: [row('z', 'Zulu'), row('a', 'Alpha')], totalPages: 2 })
  render(<ParentCompanySelectField {...props} />)
  openPicker()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'head office' } })
  await screen.findByRole('option', { name: 'Alpha' })
  expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Alpha', 'Zulu'])
  const queries = read.mock.calls.map(([url]) => new URL(String(url), 'http://localhost').searchParams)
  expect(queries.map((query) => [query.get('page'), query.get('pageSize'), query.get('search'), query.get('exactOrganizationId')])).toEqual([
    ['1', '20', 'head office', 'local'], ['2', '20', 'head office', 'local'],
  ])
  fireEvent.click(screen.getByRole('option', { name: 'Alpha' }))
  expect(props.onChange).toHaveBeenCalledWith('a', 'Alpha')
})

it('closes and discards loaded options when the organization is removed while the picker is open', async () => {
  read.mockResolvedValue({ items: [row('a', 'Alpha')], totalPages: 1 })
  const { rerender } = render(<ParentCompanySelectField {...props} />)
  openPicker()
  await screen.findByRole('option', { name: 'Alpha' })
  rerender(<ParentCompanySelectField {...props} organizationId={null} />)
  await waitFor(() => expect(screen.queryByRole('option', { name: 'Alpha' })).toBeNull())
  expect(screen.getByRole('button', { name: /^Parent company/ })).toBeDisabled()
  expect(props.onChange).not.toHaveBeenCalled()
})

it('clears a create-form parent chosen in another organization when the organization changes', () => {
  const onChange = jest.fn()
  const createProps = { organizationId: 'local', value: 'a', displayName: 'Alpha', onChange }
  const { rerender } = render(<ParentCompanySelectField {...createProps} />)
  expect(onChange).not.toHaveBeenCalled()
  rerender(<ParentCompanySelectField {...createProps} organizationId="other" />)
  expect(onChange).toHaveBeenCalledWith(null, '')
})

it('keeps the stored parent of an existing company across re-renders', () => {
  const onChange = jest.fn()
  const { rerender } = render(<ParentCompanySelectField {...props} value="a" displayName="Alpha" onChange={onChange} />)
  rerender(<ParentCompanySelectField {...props} value="a" displayName="Alpha" onChange={onChange} organizationId="other" />)
  expect(onChange).not.toHaveBeenCalled()
})

it('reports a failed lookup as a fixed diagnostic without its search text and shows the inline error', async () => {
  read.mockRejectedValue(new TypeError('GET /api/customers/companies?search=secret+query failed'))
  render(<ParentCompanySelectField {...props} />)
  openPicker()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'secret query' } })
  await screen.findByText('Could not load parent companies.')
  const [[reported, context]] = jest.mocked(reportTelemetryError).mock.calls
  expect(reported).toBeInstanceOf(Error)
  expect((reported as Error).message).toBe('[internal] Parent company lookup failed')
  expect((reported as Error).cause).toBeUndefined()
  expect(context).toEqual({ module: 'customers', code: 'customers.parent_company_lookup_failed', attributes: { failure: 'TypeError' } })
})

it('stops paging once it has twenty distinct eligible companies', async () => {
  const first = Array.from({ length: 19 }, (_, index) => row(String(index), `Company ${index}`))
  read.mockResolvedValueOnce({ items: [...first, row('foreign', 'Outside', 'elsewhere')], totalPages: 8 })
    .mockResolvedValueOnce({ items: [first[0], row('last', 'Twentieth'), row('extra', 'Extra')], totalPages: 8 })
  render(<ParentCompanySelectField {...props} />)
  openPicker()
  await screen.findByRole('option', { name: 'Twentieth' })
  expect(screen.getAllByRole('option')).toHaveLength(20)
  expect(read).toHaveBeenCalledTimes(2)
})

it('limits a search to five pages and distinguishes a capped search from an exhausted one', async () => {
  read.mockResolvedValue({ items: [row('foreign', 'Outside', 'other-org')], totalPages: 6 })
  render(<ParentCompanySelectField {...props} />)
  openPicker()
  await screen.findByText('Narrow your search to see more companies.')
  expect(read).toHaveBeenCalledTimes(5)
  expect(screen.queryByText('No matching companies.')).toBeNull()
})

it('aborts the previous page loop as soon as the query changes and ignores its late result', async () => {
  let finish!: (value: { items: ReturnType<typeof row>[]; totalPages: number }) => void
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValueOnce({ items: [row('match', 'New match')], totalPages: 1 })
  render(<ParentCompanySelectField {...props} />)
  openPicker()
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  const signal = read.mock.calls[0][1]?.signal
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'new' } })
  expect(signal?.aborted).toBe(true)
  await act(async () => { finish({ items: [row('old', 'Old match')], totalPages: 6 }) })
  await screen.findByRole('option', { name: 'New match' })
  expect(screen.queryByRole('option', { name: 'Old match' })).toBeNull()
  expect(read).toHaveBeenCalledTimes(2)
})

it('shows a load error separately from an empty successful search', async () => {
  read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: [], totalPages: 0 })
  render(<ParentCompanySelectField {...props} />)
  openPicker()
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load parent companies.')
  expect(screen.queryByText('No matching companies.')).toBeNull()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'another' } })
  await screen.findByText('No matching companies.')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps an inactive company selectable and labels it inactive', async () => {
  read.mockResolvedValue({ items: [row('a', 'Alpha'), { ...row('b', 'Archived'), is_active: false }], totalPages: 1 })
  render(<ParentCompanySelectField {...props} />)
  openPicker()
  await screen.findByRole('option', { name: 'Alpha' })
  expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Alpha', 'ArchivedInactive'])
  fireEvent.click(screen.getByRole('option', { name: /Archived/ }))
  expect(props.onChange).toHaveBeenCalledWith('b', 'Archived')
})

it('uses the caller labels in place of the parent-company texts', async () => {
  read.mockRejectedValue(new TypeError('offline'))
  const labels = { label: 'Company', placeholder: 'Search companies…', loadError: 'Companies failed to load.', clear: 'Clear company' }
  render(<ParentCompanySelectField {...props} value="b" displayName="Beta" labels={labels} />)
  expect(screen.getByRole('button', { name: 'Company: Beta' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Clear company' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: /^Company/ }))
  expect(screen.getByRole('combobox')).toHaveAttribute('placeholder', 'Search companies…')
  expect(await screen.findByText('Companies failed to load.')).toBeVisible()
  expect(screen.queryByText(/parent company/i)).toBeNull()
})

it('uses the caller text when no organization is known', () => {
  render(<ParentCompanySelectField {...props} organizationId={null} labels={{ label: 'Company', selectOrganization: 'Select an organization to choose a company' }} />)
  expect(screen.getByRole('button', { name: 'Company' })).toHaveTextContent('Select an organization to choose a company')
  expect(screen.getByRole('button', { name: 'Company' })).toBeDisabled()
})

it.each(['wheel', 'touchMove'] as const)('keeps %s events off the dialog scroll lock so a long company list stays scrollable', async (eventName) => {
  read.mockResolvedValue({ items: [row('a', 'Alpha')], totalPages: 1 })
  render(
    <Dialog open>
      <DialogContent>
        <DialogTitle>Add relationship</DialogTitle>
        <ParentCompanySelectField {...props} />
      </DialogContent>
    </Dialog>,
  )
  openPicker()
  const option = await screen.findByRole('option', { name: 'Alpha' })
  const init = eventName === 'wheel'
    ? { deltaY: 120 }
    : { touches: [{ clientX: 0, clientY: 0 }], changedTouches: [{ clientX: 0, clientY: 0 }] }
  const onDocumentEvent = jest.fn()
  document.addEventListener(eventName.toLowerCase(), onDocumentEvent)
  try {
    fireEvent[eventName](option, init)
    expect(onDocumentEvent).not.toHaveBeenCalled()
    fireEvent[eventName](screen.getByText('Add relationship'), init)
    expect(onDocumentEvent).toHaveBeenCalledTimes(1)
  } finally {
    document.removeEventListener(eventName.toLowerCase(), onDocumentEvent)
  }
})
