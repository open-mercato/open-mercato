import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable } from '../src/backend/DataTable'
import { StatusBadge } from '../src/primitives/status-badge'

jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }))
jest.mock('../src/primitives/tooltip', () => ({
  ...jest.requireActual('../src/primitives/tooltip'),
  SimpleTooltip: ({ children, content }: { children: React.ReactNode; content: React.ReactNode }) => (
    <div data-tooltip={content}>{children}</div>
  ),
}))

describe('TC-UI-8416 boolean DataTable columns', () => {
  afterEach(() => { jest.restoreAllMocks() })

  it.each([
    { requiresApproval: true, label: 'Zatwierdzenie zakończone', override: undefined },
    { requiresApproval: false, label: 'Nie wymaga zatwierdzenia', override: undefined },
    { requiresApproval: true, label: 'Wymaga zatwierdzenia', override: 'Oczekuje na decyzję' },
  ])('uses the localized hint for $label', async ({ requiresApproval, label, override }) => {
    jest.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(300)
    jest.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(120)
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    render(
      <QueryClientProvider client={client}>
        <I18nProvider locale="pl" dict={{}}>
          <DataTable
            columns={[{
              accessorKey: 'requiresApproval',
              header: 'Zatwierdzenie',
              meta: override ? { tooltipContent: () => override, maxWidth: '120px' } : {},
              cell: () => <StatusBadge variant="success" dot>{label}</StatusBadge>,
            }]}
            data={[{ id: 'basket', requiresApproval }]}
          />
        </I18nProvider>
      </QueryClientProvider>,
    )
    const badge = await screen.findByText(label)
    expect(badge.closest('[data-tooltip]')).toHaveAttribute('data-tooltip', override ?? label)
    expect(badge.parentElement).toHaveStyle({ maxWidth: override ? '120px' : '250px' })
  })
})
