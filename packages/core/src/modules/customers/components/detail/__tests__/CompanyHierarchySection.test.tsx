/** @jest-environment jsdom */

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

const mockPush = jest.fn()
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }))

const mockReadApiResultOrThrow = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, pagination, onRowClick }: {
    data: Array<{ id: string; displayName: string }>
    pagination: { page: number; totalPages: number; onPageChange: (page: number) => void }
    onRowClick: (row: { id: string }) => void
  }) => (
    <div>
      <ul>
        {data.map((row) => (
          <li key={row.id}>
            <button type="button" onClick={() => onRowClick(row)}>{row.displayName}</button>
          </li>
        ))}
      </ul>
      <span>{`page ${pagination.page} of ${pagination.totalPages}`}</span>
      <button type="button" onClick={() => pagination.onPageChange(pagination.page + 1)}>next page</button>
    </div>
  ),
}))

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CompanyHierarchySection } from '../CompanyHierarchySection'

const ref = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  displayName: `Company ${id}`,
  isActive: true,
  updatedAt: '2026-12-01T10:00:00.000Z',
  ...overrides,
})

beforeEach(() => {
  mockPush.mockReset()
  mockReadApiResultOrThrow.mockReset()
})

describe('CompanyHierarchySection', () => {
  it('renders the ancestor path root first and labels inactive companies', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({
      parent: ref('parent', { isActive: false }),
      ancestors: [ref('root'), ref('parent', { isActive: false })],
      children: [],
      page: 1,
      pageSize: 20,
      total: 0,
    })
    render(<CompanyHierarchySection companyId="self" companyName="Self Co" />)
    const path = await screen.findByRole('navigation', { name: 'Company hierarchy path' })
    const links = Array.from(path.querySelectorAll('a')).map((link) => [link.textContent, link.getAttribute('href')])
    expect(links).toEqual([
      ['Company root', '/backend/customers/companies-v2/root?tab=hierarchy'],
      ['Company parent (Inactive)', '/backend/customers/companies-v2/parent?tab=hierarchy'],
    ])
    expect(path.textContent).toContain('Self Co')
    expect(screen.getByText('No child companies')).toBeTruthy()
    expect(mockReadApiResultOrThrow.mock.calls[0][0]).toBe('/api/customers/companies/self/hierarchy?page=1&pageSize=20')
  })

  it('explains a top-level company and pages through its children', async () => {
    mockReadApiResultOrThrow
      .mockResolvedValueOnce({ parent: null, ancestors: [], children: [ref('a')], page: 1, pageSize: 20, total: 21 })
      .mockResolvedValueOnce({ parent: null, ancestors: [], children: [ref('b')], page: 2, pageSize: 20, total: 21 })
    render(<CompanyHierarchySection companyId="self" companyName="Self Co" />)
    expect(await screen.findByText('This company has no parent company.')).toBeTruthy()
    expect(screen.getByText('page 1 of 2')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'next page' }))
    expect(await screen.findByText('Company b')).toBeTruthy()
    expect(mockReadApiResultOrThrow.mock.calls[1][0]).toBe('/api/customers/companies/self/hierarchy?page=2&pageSize=20')
    fireEvent.click(screen.getByRole('button', { name: 'Company b' }))
    expect(mockPush).toHaveBeenCalledWith('/backend/customers/companies-v2/b?tab=hierarchy')
  })

  it('shows a retryable error when the hierarchy cannot be loaded', async () => {
    mockReadApiResultOrThrow
      .mockRejectedValueOnce(new Error('Failed to load the company hierarchy.'))
      .mockResolvedValueOnce({ parent: null, ancestors: [], children: [], page: 1, pageSize: 20, total: 0 })
    render(<CompanyHierarchySection companyId="self" companyName="Self Co" />)
    expect(await screen.findByText('Failed to load the company hierarchy.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByText('No child companies')).toBeTruthy())
  })
})
