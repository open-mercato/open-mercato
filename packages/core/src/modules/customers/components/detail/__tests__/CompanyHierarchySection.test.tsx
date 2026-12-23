/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CompanyHierarchySection } from '../CompanyHierarchySection'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
type StatusColumn = { accessorKey?: string; header?: unknown; cell?: (context: { row: { original: { isActive: boolean } } }) => React.ReactNode }
type TableProps = {
  columns: StatusColumn[]
  data: { displayName: string }[]
  isLoading?: boolean
  pagination: { page: number; totalPages: number; onPageChange: (page: number) => void }
}
let lastTable: TableProps | null = null
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: TableProps) => {
    lastTable = props
    return <div>{props.data.map((child) => child.displayName).join(', ')}</div>
  },
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const dictionary: Record<string, string> = jest.requireActual('../../../i18n/en.json')
  return { useT: () => (key: string, fallback?: string) => dictionary[key] ?? fallback ?? key }
})

const read = jest.mocked(readApiResultOrThrow)
const company = { id: 'company', displayName: 'Current company' }
const empty = { company, parent: null, ancestors: [], children: [], total: 0, page: 1 }
const emptyLabel = 'This company has no parent or child companies.'

beforeEach(() => {
  lastTable = null
  read.mockReset()
  jest.mocked(reportTelemetryError).mockReset()
})

it('shows loading followed by the shared empty state for an isolated company', async () => {
  let finish!: (tree: typeof empty) => void
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  render(<CompanyHierarchySection companyId="company" />)
  expect(screen.getByText('Loading…')).toBeVisible()
  await act(async () => { finish(empty) })
  expect(await screen.findByText(emptyLabel)).toBeVisible()
  expect(screen.getByText(/business profile determines its parent/)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Set parent company' })).toBeNull()
})

it('explains both directions of the relationship and offers the parent picker when editable', async () => {
  read.mockResolvedValueOnce(empty)
  const onSetParent = jest.fn()
  const { rerender } = render(<CompanyHierarchySection companyId="company" onSetParent={onSetParent} />)
  const button = await screen.findByRole('button', { name: 'Set parent company' })
  expect(screen.getByText(/Choose a parent in Business profile and save.*To add a child/)).toBeVisible()
  fireEvent.click(button)
  expect(onSetParent).toHaveBeenCalledTimes(1)
  rerender(<CompanyHierarchySection companyId="company" onSetParent={onSetParent} isSaving />)
  expect(button).toBeDisabled()
})

it('shows the inline error on failure and reloads after a successful form save', async () => {
  read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(empty)
  const { rerender } = render(<CompanyHierarchySection companyId="company" refreshKey={0} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the company hierarchy.')
  expect(reportTelemetryError).toHaveBeenCalledWith(expect.objectContaining({ message: '[internal] Company hierarchy load failed' }), {
    module: 'customers', code: 'customers.company_hierarchy_load_failed', attributes: { failure: 'Error' },
  })
  rerender(<CompanyHierarchySection companyId="company" refreshKey={1} />)
  expect(await screen.findByText(emptyLabel)).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('does not report a load aborted by unmounting', async () => {
  let fail!: (error: Error) => void
  read.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  const { unmount } = render(<CompanyHierarchySection companyId="company" />)
  unmount()
  await act(async () => { fail(new Error('aborted')) })
  expect(reportTelemetryError).not.toHaveBeenCalled()
})

it('lists the root, direct parent, then the current company and shows the children separately', async () => {
  const root = { id: 'root', displayName: 'Root' }
  const parent = { id: 'parent', displayName: 'Parent' }
  read.mockResolvedValue({
    ...empty, parent, ancestors: [root, parent], children: [{ id: 'child', displayName: 'Child' }], total: 1,
  })
  render(<CompanyHierarchySection companyId="company" />)
  const breadcrumb = await screen.findByRole('navigation', { name: 'Company hierarchy' })
  expect(within(breadcrumb).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Root', 'Parent', 'Current company'])
  expect(within(breadcrumb).getByRole('link', { name: 'Parent' })).toHaveAttribute('href', '/backend/customers/companies-v2/parent')
  expect(screen.getByText('Child')).toBeVisible()
  expect(read).toHaveBeenCalledWith('/api/customers/companies/company/hierarchy?page=1&pageSize=20', expect.objectContaining({ signal: expect.anything() }))
})

const childPage = (page: number, total: number) => ({
  ...empty, page, total, children: [{ id: `child-${page}`, displayName: `Child on page ${page}` }],
})
const requestedPages = () => read.mock.calls.map(([url]) => new URL(String(url), 'http://localhost').searchParams.get('page'))

it('shows the requested page in the pager while that page loads', async () => {
  let finish!: (tree: ReturnType<typeof childPage>) => void
  read.mockResolvedValueOnce(childPage(1, 25)).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  render(<CompanyHierarchySection companyId="company" />)
  expect(await screen.findByText('Child on page 1')).toBeVisible()
  expect(lastTable?.pagination).toMatchObject({ page: 1, totalPages: 2 })
  act(() => { lastTable!.pagination.onPageChange(2) })
  expect(lastTable).toMatchObject({ isLoading: true, pagination: { page: 2 } })
  expect(requestedPages()).toEqual(['1', '2'])
  await act(async () => { finish(childPage(2, 25)) })
  expect(screen.getByText('Child on page 2')).toBeVisible()
  expect(lastTable).toMatchObject({ isLoading: false, pagination: { page: 2 } })
})

it('moves back to the last page when the requested page no longer exists', async () => {
  read
    .mockResolvedValueOnce(childPage(1, 25))
    .mockResolvedValueOnce({ ...empty, page: 2, total: 5 })
    .mockResolvedValueOnce(childPage(1, 5))
  render(<CompanyHierarchySection companyId="company" />)
  expect(await screen.findByText('Child on page 1')).toBeVisible()
  act(() => { lastTable!.pagination.onPageChange(2) })
  await act(async () => {})
  expect(requestedPages()).toEqual(['1', '2', '1'])
  expect(lastTable).toMatchObject({ isLoading: false, pagination: { page: 1, totalPages: 1 } })
})

it('shows each child status as an active or inactive badge', async () => {
  read.mockResolvedValue(childPage(1, 1))
  render(<CompanyHierarchySection companyId="company" />)
  expect(await screen.findByText('Child on page 1')).toBeVisible()
  const status = lastTable!.columns.find((column) => column.accessorKey === 'isActive')!
  expect(status.header).toBe('Status')
  const { container, rerender } = render(<>{status.cell!({ row: { original: { isActive: true } } })}</>)
  expect(container).toHaveTextContent('Active')
  rerender(<>{status.cell!({ row: { original: { isActive: false } } })}</>)
  expect(container).toHaveTextContent('Inactive')
})
