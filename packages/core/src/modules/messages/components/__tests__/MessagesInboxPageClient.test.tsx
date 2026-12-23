/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import { I18nProvider, type Dict } from '@open-mercato/shared/lib/i18n/context'
import english from '../../i18n/en.json'
import polish from '../../i18n/pl.json'
import spanish from '../../i18n/es.json'
import german from '../../i18n/de.json'
import korean from '../../i18n/ko.json'
import { MessagesInboxPageClient } from '../MessagesInboxPageClient'

let mockGrantedFeatures: string[] = ['messages.view']
const mockDataTableProps: Array<{ bulkActions?: unknown[]; actions?: React.ReactNode }> = []

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({
  useUrlSearchState: () => ['', jest.fn()],
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: {
      grantedFeatures: mockGrantedFeatures,
    },
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  BRIDGE_RECONNECTED_EVENT_ID: 'bridge.reconnected',
  useAppEvent: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEventCoalesced', () => ({
  useAppEventCoalesced: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn(async () => true),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: jest.fn(async (options: { operation: () => Promise<unknown> }) => options.operation()),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({
    ok: true,
    result: { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 },
  })),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: { bulkActions?: unknown[]; actions?: React.ReactNode }) => {
    mockDataTableProps.push(props)
    return (
      <div data-testid="mock-data-table" data-has-bulk={String(Array.isArray(props.bulkActions) && props.bulkActions.length > 0)}>
        {props.actions}
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: () => null,
}))

function renderInbox(locale: Locale = 'en', dict: Dict = english) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale={locale} dict={dict}>
        <MessagesInboxPageClient />
      </I18nProvider>
    </QueryClientProvider>,
  )
}

function selectFolder(selectorPrefix: RegExp, optionLabel: RegExp) {
  fireEvent.click(screen.getByRole('button', { name: selectorPrefix }))
  fireEvent.click(screen.getByRole('menuitemradio', { name: optionLabel }))
}

describe('MessagesInboxPageClient All-folder notice', () => {
  beforeEach(() => {
    mockGrantedFeatures = ['messages.view']
    mockDataTableProps.length = 0
  })

  it('shows the explanation only in the All folder and hides it in other folders', () => {
    renderInbox()

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getByTestId('mock-data-table')).toHaveAttribute('data-has-bulk', 'true')

    selectFolder(/Folder:/i, /^All$/i)
    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent(english['messages.bulk.allUnavailable'])
    expect(screen.getByTestId('mock-data-table')).toHaveAttribute('data-has-bulk', 'false')

    for (const folderLabel of [/^Inbox$/i, /^Sent$/i, /^Drafts$/i, /^Archived$/i]) {
      selectFolder(/Folder:/i, folderLabel)
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(screen.getByTestId('mock-data-table')).toHaveAttribute('data-has-bulk', 'true')
    }
  })

  it('shows the notice for wildcard messages.* grants and hides it without messages.view', () => {
    mockGrantedFeatures = ['messages.*']
    const { unmount } = renderInbox()
    selectFolder(/Folder:/i, /^All$/i)
    expect(screen.getByRole('status')).toHaveTextContent(english['messages.bulk.allUnavailable'])
    unmount()

    mockGrantedFeatures = []
    renderInbox()
    selectFolder(/Folder:/i, /^All$/i)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getByTestId('mock-data-table')).toHaveAttribute('data-has-bulk', 'false')
  })

  it.each([
    ['en', english, /Folder:/i, /^All$/i],
    ['pl', polish, /Folder:/i, /^Wszystkie$/i],
    ['es', spanish, /Carpeta:/i, /^Todos$/i],
    ['de', german, /Ordner:/i, /^Alle$/i],
    ['ko', korean, /폴더:/i, /^전체$/i],
  ] satisfies Array<[Locale, Dict, RegExp, RegExp]>)(
    'translates the All-folder explanation in %s',
    (locale, dict, selectorPrefix, allLabel) => {
      renderInbox(locale, dict)
      selectFolder(selectorPrefix, allLabel)
      expect(screen.getByRole('status')).toHaveTextContent(dict['messages.bulk.allUnavailable'])
    },
  )
})
