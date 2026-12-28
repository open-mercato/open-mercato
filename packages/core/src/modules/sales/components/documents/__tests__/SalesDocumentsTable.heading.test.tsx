/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import { SalesDocumentsTable } from '../SalesDocumentsTable'

jest.mock('../../useSalesChannelsEnabled', () => ({
  SALES_CHANNELS_TOGGLE_ID: 'sales_channels_enabled',
  useSalesChannelsEnabled: () => ({ enabled: true, isLoading: false }),
}))

type CapturedDataTableProps = {
  title?: React.ReactNode
  titleHeadingLevel?: 1 | 2
}

const mockDataTable = jest.fn<void, [CapturedDataTableProps]>()
const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: (mappedRow: Record<string, unknown>) => mappedRow,
  DataTable: (props: CapturedDataTableProps) => {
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

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => <>{children}</>,
  PageBody: ({ children }: React.PropsWithChildren) => <main>{children}</main>,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_header: unknown, callback: () => unknown) => callback?.(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  buildCrudExportUrl: () => '/export.csv',
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return { useT: () => translate, useLocale: () => 'en' }
})

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  DictionaryValue: ({ value }: { value?: React.ReactNode }) => <span>{value}</span>,
  createDictionaryMap: () => ({}),
  normalizeDictionaryEntries: () => [],
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.ComponentProps<'a'>) => <a {...props}>{children}</a>,
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/sales/orders',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}))

describe('SalesDocumentsTable heading hierarchy (issue #5683)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
  })

  it.each([
    ['order', 'Sales orders'],
    ['quote', 'Sales quotes'],
  ] as const)(
    'keeps %s title as the sole h1 accessible name with the subtitle outside it',
    async (kind, expectedTitle) => {
      const subtitle = 'Review documents with customer context, totals, and channels.'
      await act(async () => {
        render(<SalesDocumentsTable kind={kind} />)
      })

      const heading = screen.getByRole('heading', { level: 1, name: expectedTitle })
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
      expect(heading).toBeVisible()
      expect(heading.querySelector('div')).toBeNull()
      expect(heading).not.toHaveTextContent(subtitle)
      expect(screen.getByText(subtitle)).toBeVisible()
      expect(mockDataTable.mock.calls.at(-1)?.[0]?.titleHeadingLevel).toBeUndefined()
    },
  )
})
