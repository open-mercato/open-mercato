/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'

const mockReadApiResultOrThrow = jest.fn()
const mockUseCustomFieldDefs = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: (_header: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldDefs'),
  useCustomFieldDefs: (...args: unknown[]) => mockUseCustomFieldDefs(...args),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/ContextHelp', () => ({
  ContextHelp: () => null,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: { children: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: () => null,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({ raiseCrudError: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({ buildOptimisticLockHeader: jest.fn() }))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => (
    <div role="alert">
      {label}
      {action}
    </div>
  ),
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/core/modules/entities/components/useRecordsEntityGuard', () => ({
  useRecordsEntityGuard: () => 'allowed',
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ columns, data, error }: { columns: any[]; data: any[]; error?: React.ReactNode }) => (
    <div>
      {error}
      <table>
        <tbody>
          {data.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {columns.map((column, columnIndex) => {
                const Cell = column.cell
                return (
                  <td key={columnIndex}>
                    {Cell ? <Cell getValue={() => row[column.accessorKey]} /> : null}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ),
}))

const RecordsPage = require('../[entityId]/records/page').default

describe('user entity records page — load error state', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUseCustomFieldDefs.mockReturnValue({
      data: [
        {
          key: 'value',
          kind: 'string',
          label: 'Value',
          listVisible: true,
        },
      ],
    })
  })

  it('shows a localized error state when the records request fails and recovers after retry', async () => {
    let recordCalls = 0
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/entities/records')) {
        recordCalls += 1
        if (recordCalls === 1) {
          throw new Error('Failed to load records')
        }
        return {
          items: [{ id: 'record-1', value: 'First record' }],
          total: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
        }
      }
      return { items: [] }
    })

    render(<RecordsPage params={{ entityId: 'custom%3Astock_in' }} />)

    const error = await screen.findByRole('alert')
    expect(error).toHaveTextContent('Failed to load records')

    const retryButton = screen.getByRole('button', { name: 'Retry' })
    await act(async () => {
      retryButton.click()
    })

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByText('First record')).toBeInTheDocument()
    })

    expect(recordCalls).toBe(2)
  })
})
