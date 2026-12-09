/** @jest-environment jsdom */

import * as React from 'react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match))
  return { useT: () => translate }
})

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => <a href={href} {...props}>{children}</a>,
}))

const mockReadApiResultOrThrow = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CompanyLinksHierarchySummary } from '../CompanyLinksHierarchySummary'

const COMPANY_ID = 'company-self'

function hierarchyPayload(overrides: Record<string, unknown> = {}) {
  return { parent: null, ancestors: [], children: [], page: 1, pageSize: 5, total: 0, ...overrides }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('CompanyLinksHierarchySummary', () => {
  it('stays hidden when the company has neither a parent nor children', async () => {
    mockReadApiResultOrThrow.mockResolvedValue(hierarchyPayload())
    const { container } = render(<CompanyLinksHierarchySummary companyId={COMPANY_ID} onOpenHierarchy={() => {}} />)
    await waitFor(() => expect(mockReadApiResultOrThrow).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(container.innerHTML).toBe('')
    expect(mockReadApiResultOrThrow.mock.calls[0][0]).toBe(`/api/customers/companies/${COMPANY_ID}/hierarchy?page=1&pageSize=5`)
  })

  it('shows the parent and the first children with a link to the Hierarchy tab', async () => {
    mockReadApiResultOrThrow.mockResolvedValue(
      hierarchyPayload({
        parent: { id: 'company-parent', displayName: 'Holding AG' },
        children: [{ id: 'company-child', displayName: 'Outlet One' }],
        total: 3,
      }),
    )
    const onOpenHierarchy = jest.fn()
    render(<CompanyLinksHierarchySummary companyId={COMPANY_ID} onOpenHierarchy={onOpenHierarchy} />)
    const parentLink = await screen.findByRole('link', { name: 'Holding AG' })
    expect(parentLink.getAttribute('href')).toBe('/backend/customers/companies-v2/company-parent?tab=hierarchy')
    expect(screen.getByRole('link', { name: 'Outlet One' })).toBeTruthy()
    expect(screen.getByText('Child companies (3)')).toBeTruthy()
    expect(screen.getByText('+2 more')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open hierarchy' }))
    expect(onOpenHierarchy).toHaveBeenCalledTimes(1)
  })

  it('degrades to a compact inline error when the hierarchy fails to load', async () => {
    mockReadApiResultOrThrow.mockRejectedValue(new Error('boom'))
    render(<CompanyLinksHierarchySummary companyId={COMPANY_ID} onOpenHierarchy={() => {}} />)
    expect(await screen.findByText('Could not load the company hierarchy.')).toBeTruthy()
  })
})
