/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { CompanyDetailTabs, resolveLegacyTab } from '../CompanyDetailTabs'

let mockGrantedFeatures: string[] = []

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: { grantedFeatures: mockGrantedFeatures },
    isReady: true,
  }),
}))

function renderTabs() {
  return render(
    <CompanyDetailTabs activeTab="people" onTabChange={() => {}}>
      <div>content</div>
    </CompanyDetailTabs>,
  )
}

// Tabs past the inline limit live in the More menu, so the order spans both lists.
function tabOrder() {
  const inline = screen.getAllByRole('tab').map((tab) => tab.textContent?.trim())
  const more = screen.queryByRole('button', { name: /^More/ })
  if (!more) return inline
  fireEvent.click(more)
  const overflow = screen.queryAllByRole('menuitem').map((item) => item.textContent?.trim())
  return [...inline, ...overflow]
}

describe('CompanyDetailTabs', () => {
  beforeEach(() => {
    mockGrantedFeatures = ['customers.*']
  })

  it('selects the built-in Addresses tab for an addresses deep link', () => {
    mockGrantedFeatures = ['customers.*']
    const onTabChange = jest.fn()
    render(
      <CompanyDetailTabs activeTab={resolveLegacyTab('addresses')} onTabChange={onTabChange}>
        <div>content</div>
      </CompanyDetailTabs>,
    )

    expect(screen.getByRole('tab', { name: 'Addresses' })).toHaveAttribute('aria-selected', 'true')
    expect(onTabChange).not.toHaveBeenCalled()
  })

  it('places the built-in Relationships tab right after Hierarchy with its count badge', () => {
    mockGrantedFeatures = ['customers.*']
    render(
      <CompanyDetailTabs activeTab="people" onTabChange={() => {}} relationshipsCount={7}>
        <div>content</div>
      </CompanyDetailTabs>,
    )
    const order = tabOrder()
    expect(order.indexOf('Relationships7')).toBe(order.indexOf('Hierarchy') + 1)
  })

  it('shows the Relationships tab to a company viewer and keeps a relationships deep link', () => {
    mockGrantedFeatures = ['customers.companies.view']
    const onTabChange = jest.fn()
    render(
      <CompanyDetailTabs activeTab={resolveLegacyTab('relationships')} onTabChange={onTabChange}>
        <div>content</div>
      </CompanyDetailTabs>,
    )
    expect(resolveLegacyTab('relationships')).toBe('relationships')
    expect(screen.getByRole('tab', { name: 'Relationships' })).toHaveAttribute('aria-selected', 'true')
    expect(onTabChange).not.toHaveBeenCalled()
  })

  it('preserves a pending injected selection and native defaults while sorting deduplicated tabs', () => {
    const onTabChange = jest.fn()
    const { rerender } = render(
      <CompanyDetailTabs activeTab="crm.pending" onTabChange={onTabChange} isLoadingInjectedTabs>
        <div>content</div>
      </CompanyDetailTabs>,
    )
    expect(onTabChange).not.toHaveBeenCalled()
    const injectedTabs = [
      { id: 'crm.pending', label: 'Pending', priority: 1000 },
      { id: 'crm.pending', label: 'Duplicate', priority: 2000 },
      { id: 'people', label: 'Spoofed native', priority: 3000 },
    ]
    rerender(
      <CompanyDetailTabs activeTab="crm.pending" onTabChange={onTabChange} injectedTabs={injectedTabs}>
        <div>content</div>
      </CompanyDetailTabs>,
    )
    expect(screen.getAllByRole('tab')[0]).toHaveTextContent('Pending')
    expect(screen.getByRole('tab', { name: 'Pending', exact: true })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tab', { name: 'Duplicate', exact: true })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Spoofed native', exact: true })).toBeNull()
    expect(onTabChange).not.toHaveBeenCalled()
    rerender(
      <CompanyDetailTabs activeTab="people" onTabChange={onTabChange} injectedTabs={injectedTabs}>
        <div>content</div>
      </CompanyDetailTabs>,
    )
    expect(screen.getByRole('tab', { name: /^People/ })).toHaveAttribute('aria-selected', 'true')
    expect(onTabChange).not.toHaveBeenCalled()
  })

  it('renders the Deals tab when the user has customers.deals.view', () => {
    mockGrantedFeatures = ['customers.companies.view', 'customers.deals.view']
    renderTabs()
    expect(screen.getByRole('tab', { name: /deals/i })).toBeInTheDocument()
  })

  it('hides the Deals tab when the user lacks customers.deals.view', () => {
    mockGrantedFeatures = ['customers.companies.view', 'customers.people.view']
    renderTabs()
    expect(screen.queryByRole('tab', { name: /deals/i })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /people/i })).toBeInTheDocument()
  })

  it('hides the People tab and falls back to the first visible tab without customers.people.view', () => {
    mockGrantedFeatures = ['customers.companies.view', 'customers.deals.view']
    const onTabChange = jest.fn()
    render(
      <CompanyDetailTabs activeTab="people" onTabChange={onTabChange}>
        <div>content</div>
      </CompanyDetailTabs>,
    )
    expect(screen.queryByRole('tab', { name: /people/i })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /deals/i })).toBeInTheDocument()
    expect(onTabChange).toHaveBeenCalledWith('hierarchy')
  })

  it('folds overflowing tabs into a More menu instead of scrolling the strip (#7487)', () => {
    mockGrantedFeatures = ['customers.*']
    const onTabChange = jest.fn()
    render(
      <CompanyDetailTabs
        activeTab="people"
        onTabChange={onTabChange}
        injectedTabs={[
          { id: 'pending-work', label: 'Pending work', priority: 75 },
          { id: 'groups', label: 'Groups', priority: 45 },
          { id: 'claims', label: 'Claims', priority: 40 },
        ]}
      >
        <div>content</div>
      </CompanyDetailTabs>,
    )
    // Injected tabs with a positive priority precede the built-ins (#8020); the rail keeps
    // six inline and folds the rest into More.
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Pending work',
      'Groups',
      'Claims',
      'People',
      'Hierarchy',
      'Relationships',
    ])
    expect(screen.getByRole('tablist').className).not.toMatch(/overflow-x-auto/)
    fireEvent.click(screen.getByRole('button', { name: /^More/ }))
    expect(screen.getByRole('menuitem', { name: /activity log/i })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: /changelog/i }))
    expect(onTabChange).toHaveBeenCalledWith('changelog')
  })

  it('renders the Deals tab for a wildcard customers.* grant', () => {
    mockGrantedFeatures = ['customers.*']
    renderTabs()
    expect(screen.getByRole('tab', { name: /deals/i })).toBeInTheDocument()
  })

  describe('injected tab ordering', () => {
    beforeEach(() => {
      mockGrantedFeatures = ['customers.*']
    })

    it('places an injected tab before the built-in tabs when its priority is higher', () => {
      render(
        <CompanyDetailTabs
          activeTab="people"
          onTabChange={() => {}}
          injectedTabs={[{ id: 'crm.overview', label: 'Overview', priority: 1000 }]}
        >
          <div>content</div>
        </CompanyDetailTabs>,
      )
      expect(tabOrder()[0]).toBe('Overview')
    })

    it('keeps an injected tab without a priority after every built-in tab', () => {
      render(
        <CompanyDetailTabs
          activeTab="people"
          onTabChange={() => {}}
          injectedTabs={[{ id: 'crm.overview', label: 'Overview' }]}
        >
          <div>content</div>
        </CompanyDetailTabs>,
      )
      const order = tabOrder()
      expect(order[0]).not.toBe('Overview')
      expect(order[order.length - 1]).toBe('Overview')
    })

    it('keeps the declared order of injected tabs that share a priority', () => {
      render(
        <CompanyDetailTabs
          activeTab="people"
          onTabChange={() => {}}
          injectedTabs={[
            { id: 'crm.first', label: 'First', priority: 10 },
            { id: 'crm.second', label: 'Second', priority: 10 },
          ]}
        >
          <div>content</div>
        </CompanyDetailTabs>,
      )
      const order = tabOrder()
      expect(order.slice(0, 2)).toEqual(['First', 'Second'])
    })
  })
})
