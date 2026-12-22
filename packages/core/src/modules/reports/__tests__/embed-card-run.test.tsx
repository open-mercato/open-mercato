/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { TextEncoder as NodeTextEncoder } from 'util'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

if (typeof globalThis.TextEncoder === 'undefined') {
  Object.assign(globalThis, { TextEncoder: NodeTextEncoder })
}

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}))

import { EmbedCard } from '../widgets/injection/record-embed-host/widget.client'

const REPORT_ID = '11111111-1111-4111-8111-111111111111'
const EMBED_ID = '22222222-2222-4222-8222-222222222222'

let runResult: { ok: boolean; status: number; result: unknown }

function runCalls(): unknown[][] {
  return apiCallMock.mock.calls.filter(([url]) => typeof url === 'string' && url.endsWith('/run'))
}

beforeEach(() => {
  apiCallMock.mockReset()
  runResult = {
    ok: true,
    status: 200,
    result: {
      mode: 'sync',
      rows: [{ owner: 'u-1', total: 3 }],
      total: 1,
      meta: {
        fields: ['owner', 'total'],
        columns: [{ key: 'owner', kind: 'fk' }, { key: 'total', kind: 'integer' }],
        fkLabels: { 'u-1': 'Alice Smith' },
        truncated: true,
        cap: 25000,
      },
    },
  }
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/run')) return runResult
    return { ok: true, status: 200, result: { items: [{ name: 'Deals by owner', definition: null }] } }
  })
})

describe('EmbedCard run', () => {
  it('defers a collapsed card until it is expanded, and a lazy card until it is visible', async () => {
    const observers: Array<{ callback: IntersectionObserverCallback }> = []
    const originalObserver = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    Object.assign(globalThis, {
      IntersectionObserver: class {
        constructor(callback: IntersectionObserverCallback) { observers.push({ callback }) }
        observe() {}
        disconnect() {}
      },
    })
    try {
      renderWithProviders(
        <EmbedCard
          embedId={EMBED_ID}
          artifactType="report"
          artifactId={REPORT_ID}
          paramBindings={{ companyId: { source: 'record-field', recordField: 'company.id' } }}
          displayTitle="Deals"
          hostData={{ id: 'p-1', company: { id: 'c-1' } }}
          preloaded={{ name: 'Deals by owner', definition: null }}
          defaultCollapsed
          lazy
        />,
      )
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(runCalls()).toHaveLength(0)
      fireEvent.click(screen.getByTestId('reports-embed-toggle'))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(runCalls()).toHaveLength(0)
      act(() => {
        observers.forEach((observer) => observer.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver))
      })
      await waitFor(() => expect(runCalls()).toHaveLength(1))
    } finally {
      Object.assign(globalThis, { IntersectionObserver: originalObserver })
    }
  })

  it('does not run when a record-field binding resolves empty', async () => {
    renderWithProviders(
      <EmbedCard
        embedId={EMBED_ID}
        artifactType="report"
        artifactId={REPORT_ID}
        paramBindings={{ companyId: { source: 'record-field', recordField: 'company.id' } }}
        displayTitle={null}
        hostData={{ id: 'p-1', company: { id: '' } }}
      />,
    )
    const notice = await screen.findByTestId('reports-embed-binding-missing')
    expect(notice.textContent).toContain('companyId')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(runCalls()).toHaveLength(0)
  })

  it('sends the embed id, renders fk labels and the truncation notice', async () => {
    renderWithProviders(
      <EmbedCard
        embedId={EMBED_ID}
        artifactType="report"
        artifactId={REPORT_ID}
        paramBindings={{ companyId: { source: 'record-field', recordField: 'company.id' } }}
        displayTitle={null}
        hostData={{ id: 'p-1', company: { id: 'c-1' } }}
      />,
    )
    await screen.findByText('Alice Smith')
    expect(screen.getByTestId('reports-truncation-notice')).toBeTruthy()
    const body = JSON.parse(String((runCalls()[0][1] as { body: string }).body))
    expect(body).toEqual({ params: { companyId: 'c-1' }, mode: 'sync', tier: 'interactive', timeZone: expect.any(String), embedId: EMBED_ID })
  })

  it('renders a friendly message for embed_binding_missing', async () => {
    runResult = { ok: false, status: 400, result: { error: { code: 'embed_binding_missing', parameters: ['companyId'] } } }
    renderWithProviders(
      <EmbedCard
        embedId={EMBED_ID}
        artifactType="report"
        artifactId={REPORT_ID}
        paramBindings={{ companyId: { source: 'record-field', recordField: 'company.id' } }}
        displayTitle={null}
        hostData={{ id: 'p-1', company: { id: 'c-1' } }}
      />,
    )
    await waitFor(() => expect(screen.getByText(/no value for the report parameter "companyId"/)).toBeTruthy())
  })

  it('renders a forbidden dashboard tile as no access', async () => {
    runResult = {
      ok: true,
      status: 200,
      result: { mode: 'sync', tiles: [{ tileId: 't1', reportId: REPORT_ID, mode: 'inline', error: { code: 'forbidden', message: 'x' } }] },
    }
    renderWithProviders(
      <EmbedCard artifactType="dashboard" artifactId={REPORT_ID} paramBindings={{}} displayTitle={null} hostData={{}} />,
    )
    await screen.findByText('You do not have access to this report.')
  })

  it('renders per-tile statuses from the v2 dashboard run payload', async () => {
    runResult = {
      ok: true,
      status: 200,
      result: {
        mode: 'sync',
        tiles: [
          { tileId: 't1', kind: 'report', status: 'forbidden', rows: [], error: { code: 'forbidden', message: 'x' } },
          { tileId: 't2', kind: 'report', status: 'too_heavy', rows: [], error: { code: 'too_heavy', message: 'x' } },
          { tileId: 't3', kind: 'text', status: 'ok', rows: [] },
        ],
      },
    }
    renderWithProviders(
      <EmbedCard artifactType="dashboard" artifactId={REPORT_ID} paramBindings={{}} displayTitle={null} hostData={{}} />,
    )
    await screen.findByText('You do not have access to this report.')
    expect(screen.getByText('This report is too heavy to show here.')).toBeTruthy()
  })
})
