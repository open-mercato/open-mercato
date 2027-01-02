/**
 * @jest-environment jsdom
 *
 * The caseload, the audit log and the overview name the case of a proposal by the
 * `subjectRef` the server returns on the row. A viewer the server withheld the
 * content from sees that it is hidden, never an id that reads like a case number.
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../i18n/en.json'
import AuditPage from '../backend/audit/page'
import CaseloadPage from '../backend/caseload/page'
import OverviewPage from '../backend/overview/page'
import { shortCaseId } from '../components/subjectRef'

let searchParams = new URLSearchParams('')
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() }

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/caseload',
  useRouter: () => mockRouter,
  useSearchParams: () => searchParams,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(async () => ({})),
  readApiResultOrThrow: jest.fn(async () => ({ items: [] })),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: [] } }),
  useBackendChromePolicy: () => ({ features: [] }),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({ useAppEvent: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))

beforeAll(() => {
  globalThis.ResizeObserver ??= class implements ResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  if (typeof globalThis.CSS === 'undefined') {
    Object.defineProperty(globalThis, 'CSS', { value: { escape: (value: string) => value }, configurable: true })
  }
  if (typeof Element.prototype.scrollIntoView === 'undefined') {
    Object.defineProperty(Element.prototype, 'scrollIntoView', { value: jest.fn(), configurable: true })
  }
})

const dict = en as Record<string, string>
const HIDDEN = dict['agent_orchestrator.contentHidden.label']
const RUN_ID = 'abcdef12-2222-4222-8222-222222222222'

function proposalRow(fields: { subjectRef: string | null; contentRedacted: boolean }) {
  return {
    id: '98765432-1111-4111-8111-111111111111',
    agent_id: 'claims_advisor',
    run_id: RUN_ID,
    payload: null,
    confidence: 0.9,
    disposition: 'pending',
    guard_results: [],
    created_at: '2026-08-11T09:00:00.000Z',
    updated_at: '2026-08-11T09:00:00.000Z',
    ...fields,
  }
}

function serve(proposal: Record<string, unknown>) {
  const overview = { source: 'live', window: '7d', runsTotal: 1, pendingCount: 1, dispositionCounts: { pending: 1 } }
  const hiddenRun = { id: RUN_ID, agent_id: 'claims_advisor', status: 'ok', input: null, output: null, contentRedacted: true }
  ;(apiCall as jest.Mock).mockImplementation(async (url: string) => {
    const result = url.startsWith('/api/agent_orchestrator/metrics/overview')
      ? overview
      : url.startsWith('/api/agent_orchestrator/proposals')
        ? { items: [proposal], total: 1 }
        : url.startsWith('/api/agent_orchestrator/runs?ids=')
          ? { items: [hiddenRun], total: 1 }
          : { items: [], total: 0 }
    return { ok: true, status: 200, result, response: {}, cacheStatus: null }
  })
}

const PAGES: Array<[string, React.ComponentType, string]> = [
  ['caseload list', CaseloadPage, 'view=list&segment=actionRequired'],
  ['caseload inbox', CaseloadPage, 'view=inbox&segment=actionRequired'],
  ['audit log', AuditPage, ''],
  ['overview', OverviewPage, ''],
]

describe.each(PAGES)('case reference in the %s', (_name, PageComponent, query) => {
  const renderPage = () => {
    searchParams = new URLSearchParams(query)
    return renderWithProviders(<PageComponent />, { dict })
  }

  it('shows the reference of the row to a reviewer who may not read the run', async () => {
    serve(proposalRow({ subjectRef: 'CLM-2048', contentRedacted: false }))
    renderPage()
    expect((await screen.findAllByText('CLM-2048')).length).toBeGreaterThan(0)
    expect(screen.queryByText(shortCaseId(RUN_ID))).toBeNull()
  })

  it('shows the short run id when the input names no case', async () => {
    serve(proposalRow({ subjectRef: null, contentRedacted: false }))
    renderPage()
    expect((await screen.findAllByText(shortCaseId(RUN_ID))).length).toBeGreaterThan(0)
  })

  it('says that the reference is hidden instead of showing a run id', async () => {
    serve(proposalRow({ subjectRef: null, contentRedacted: true }))
    renderPage()
    expect((await screen.findAllByText(HIDDEN)).length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain(shortCaseId(RUN_ID))
  })
})

it('searches the caseload page by the reference', async () => {
  serve(proposalRow({ subjectRef: 'CLM-2048', contentRedacted: false }))
  searchParams = new URLSearchParams('view=list&segment=actionRequired')
  renderWithProviders(<CaseloadPage />, { dict })
  await screen.findByText('CLM-2048')
  const search = screen.getByPlaceholderText(dict['agent_orchestrator.caseload.searchPlaceholder'])
  fireEvent.change(search, { target: { value: 'clm-20' } })
  expect(screen.getByText('CLM-2048')).toBeTruthy()
  fireEvent.change(search, { target: { value: 'clm-99' } })
  await waitFor(() => expect(screen.queryByText('CLM-2048')).toBeNull())
})
