/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import SalesChannelsPage from '../page'

const mockReadApiResultOrThrow = jest.fn()
const mockDataTable = jest.fn<void, [{ title?: React.ReactNode; titleHeadingLevel?: 1 | 2 }]>()
const mockT = (key: string, fallback?: string) => fallback ?? key

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/sales/channels',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.ComponentProps<'a'>) => <a {...props}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PageBody: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: (mappedRow: Record<string, unknown>) => mappedRow,
  DataTable: (props: { title?: React.ReactNode; titleHeadingLevel?: 1 | 2 }) => {
    mockDataTable(props)
    const TitleHeading = props.titleHeadingLevel === 1 ? 'h1' : 'h2'
    return (
      <div>
        {typeof props.title === 'string' || props.titleHeadingLevel
          ? <TitleHeading>{props.title}</TitleHeading>
          : props.title}
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({
  useUrlSearchState: () => ['', jest.fn()],
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => unknown) => operation(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: jest.fn(),
  extractOptimisticLockConflict: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: jest.fn(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => mockT,
}))

jest.mock('@open-mercato/core/modules/sales/components/useSalesChannelsEnabled', () => ({
  useSalesChannelsEnabled: () => ({ enabled: true, isLoading: false }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ error: jest.fn(), warn: jest.fn() }),
}))

describe('SalesChannelsPage heading hierarchy (issue #5683)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReadApiResultOrThrow.mockResolvedValue({ items: [], total: 0, totalPages: 1 })
  })

  it('keeps the page title as the sole h1 and the subtitle outside its accessible name', async () => {
    const subtitle = 'Organize catalog offers per marketplace or storefront.'
    render(<SalesChannelsPage />)

    const heading = screen.getByRole('heading', { level: 1, name: 'Sales channels' })
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(heading).toBeVisible()
    expect(heading.querySelector('div')).toBeNull()
    expect(heading).not.toHaveTextContent(subtitle)
    expect(screen.getByText(subtitle)).toBeVisible()
    expect(mockDataTable.mock.calls.at(-1)?.[0]?.titleHeadingLevel).toBeUndefined()
    await waitFor(() => expect(mockReadApiResultOrThrow).toHaveBeenCalled())
  })
})
