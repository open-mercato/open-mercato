/** @jest-environment jsdom */

import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import enMessages from '../i18n/en.json'
import plMessages from '../i18n/pl.json'

const apiCallMock = jest.fn()
let activeMessages: Record<string, string> = enMessages
let activeLocale = 'en'
const translate = (key: string) => activeMessages[key] ?? key

jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: () => function MockEditorIsland() {
    return <div>editor</div>
  },
}))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => unknown) => operation(),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({ buildOptimisticLockHeader: () => ({}) }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => false), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => activeLocale,
  useT: () => translate,
}))
jest.mock('@open-mercato/ui/primitives/tooltip', () => ({
  SimpleTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('../backend/documents/[id]/CommentsRail', () => ({ CommentsRail: () => null }))
jest.mock('../backend/documents/[id]/ExportMenu', () => ({ ExportMenu: () => <button type="button">{activeMessages['documents.actions.export'] ?? 'Export'}</button> }))
jest.mock('../backend/documents/[id]/RelatedRecordsPanel', () => ({ RelatedRecordsPanel: () => null }))
jest.mock('../backend/documents/[id]/DocumentNavigator', () => ({ DocumentNavigator: () => null }))
jest.mock('../backend/documents/[id]/VersionHistoryPanel', () => ({ VersionHistoryPanel: () => null }))
jest.mock('../backend/documents/[id]/DocumentEditorErrorBoundary', () => ({
  DocumentEditorErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('../backend/documents/components/ShareDialog', () => ({ ShareDialog: () => null }))

import { DocumentPageClient } from '../backend/documents/[id]/DocumentPageClient'

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111'
const UPDATED_AT = '2026-07-15T08:00:00.000Z'

function mockDocument(archivedAt: string | null) {
  apiCallMock.mockImplementation(async (path: string) => {
    if (path === `/api/documents/${DOCUMENT_ID}`) {
      return {
        ok: true,
        status: 200,
        result: {
          id: DOCUMENT_ID,
          title: 'Quarterly report',
          updatedAt: UPDATED_AT,
          archivedAt,
          capabilities: {
            canView: true,
            canComment: true,
            canEdit: true,
            canShare: true,
            canDelete: true,
            canCreate: true,
            canManageTemplates: false,
            canArchive: true,
            canDuplicate: true,
          },
        },
      }
    }
    if (path === `/api/documents/${DOCUMENT_ID}/content`) {
      return { ok: true, status: 200, result: { contentHtml: '<p>Body</p>', updatedAt: UPDATED_AT } }
    }
    throw new Error(`Unexpected API call: ${path}`)
  })
}

describe('document detail header layout', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: jest.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      })),
    })
  })

  it.each([
    { locale: 'pl', messages: plMessages, archivedAt: null, expectedTitle: 'Dokument', expectedBack: 'Wróć do dokumentów', expectedArchive: 'Archiwizuj' },
    { locale: 'pl', messages: plMessages, archivedAt: UPDATED_AT, expectedTitle: 'Dokument', expectedBack: 'Wróć do dokumentów', expectedArchive: 'Przywróć z archiwum' },
    { locale: 'en', messages: enMessages, archivedAt: null, expectedTitle: 'Document', expectedBack: 'Back to documents', expectedArchive: 'Archive' },
    { locale: 'en', messages: enMessages, archivedAt: UPDATED_AT, expectedTitle: 'Document', expectedBack: 'Back to documents', expectedArchive: 'Unarchive' },
  ])('renders the back link above the stacked page header without competing with actions ($locale, archived=$archivedAt)', async ({
    locale,
    messages,
    archivedAt,
    expectedTitle,
    expectedBack,
    expectedArchive,
  }) => {
    activeLocale = locale
    activeMessages = messages
    mockDocument(archivedAt)

    const { container } = render(<DocumentPageClient documentId={DOCUMENT_ID} />)

    const heading = await screen.findByRole('heading', { level: 1, name: expectedTitle })
    const backLink = screen.getByRole('link', { name: expectedBack })
    const header = container.querySelector('[data-slot="page-header"]')
    const actions = container.querySelector('[data-slot="page-header-actions"]')

    expect(header).toBeTruthy()
    expect(actions).toBeTruthy()
    expect(backLink.getAttribute('href')).toBe('/backend/documents')
    expect(actions?.contains(backLink)).toBe(false)
    expect(header?.contains(backLink)).toBe(false)
    expect(Boolean(backLink.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    const headerClasses = header?.className.split(/\s+/) ?? []
    expect(headerClasses).toContain('w-full')
    expect(headerClasses).toContain('sm:flex-col')
    expect(headerClasses).toContain('sm:items-stretch')
    expect(headerClasses).toContain('2xl:flex-row')
    expect(headerClasses).toContain('2xl:items-start')
    expect(headerClasses).not.toContain('sm:flex-row')

    expect(within(actions as HTMLElement).getByRole('button', { name: expectedArchive })).toBeTruthy()
    expect(within(actions as HTMLElement).getByRole('button', { name: messages['documents.actions.versions'] })).toBeTruthy()
  })
})
