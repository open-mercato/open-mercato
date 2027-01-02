/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import de from '../i18n/de.json'
import en from '../i18n/en.json'
import es from '../i18n/es.json'
import ko from '../i18n/ko.json'
import pl from '../i18n/pl.json'
import { ContentHiddenLabel, ContentHiddenNotice } from '../components/ContentHiddenNotice'
import { mapRun, mapRunDetail } from '../components/types'
import { RunFilesCard } from '../components/trace/RunFilesCard'
import { TraceExplorer } from '../components/trace/TraceExplorer'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn().mockResolvedValue({ ok: false, status: 404, result: null }),
}))

const mockedApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const dict = en as Record<string, string>
const LOCALES: Record<string, Record<string, string>> = { de, en, es, ko, pl }
const KEYS = ['label', 'description', 'action'].map((name) => `agent_orchestrator.contentHidden.${name}`)
const RUN_ID = '11111111-1111-4111-8111-111111111111'

const hiddenDetail = mapRunDetail({
  contentRedacted: true,
  run: {
    id: RUN_ID,
    agentId: 'catalog.product_researcher',
    status: 'error',
    createdAt: '2026-12-10T10:00:00.000Z',
    input: null,
    output: null,
    errorMessage: null,
    contentRedacted: true,
  },
  spans: [
    {
      id: 'tool-1',
      sequence: 0,
      name: 'catalog__get_product',
      kind: 'tool',
      startedAt: '2026-12-10T10:00:01.000Z',
      durationMs: 20,
      status: 'error',
      attributes: null,
      contentRedacted: true,
    },
  ],
  toolCalls: [
    {
      id: 'call-1',
      spanId: 'tool-1',
      toolName: 'catalog__get_product',
      status: 'error',
      latencyMs: 20,
      requestSummary: null,
      responseSummary: null,
      errorMessage: null,
      contentRedacted: true,
    },
  ],
})

describe('hidden run content', () => {
  it.each(Object.keys(LOCALES))('is translated in %s', (locale) => {
    for (const key of KEYS) {
      expect(LOCALES[locale][key]).toEqual(expect.any(String))
      if (locale !== 'en') expect(LOCALES[locale][key]).not.toBe(dict[key])
    }
  })

  it('explains who can see it, as a notice and as a label', () => {
    renderWithProviders(
      <>
        <ContentHiddenNotice />
        <ContentHiddenLabel />
      </>,
      { dict },
    )
    expect(screen.getAllByTestId('run-content-hidden')).toHaveLength(2)
    expect(screen.getByText(dict['agent_orchestrator.contentHidden.description'])).toBeTruthy()
    expect(screen.getByText(dict['agent_orchestrator.contentHidden.label'])).toBeTruthy()
  })

  it('reaches the view models as an explicit flag', () => {
    expect(hiddenDetail?.run.contentRedacted).toBe(true)
    expect(hiddenDetail?.toolCalls[0].contentRedacted).toBe(true)
    expect(mapRun({ id: RUN_ID, agent_id: 'a', status: 'ok' })?.contentRedacted).toBe(false)
  })

  it('shows the notice in the trace explorer and keeps the tool name', () => {
    if (!hiddenDetail) throw new Error('[internal] the detail fixture is not valid')
    renderWithProviders(
      <TraceExplorer
        run={hiddenDetail.run}
        agentLabel="Product researcher"
        spans={hiddenDetail.spans}
        toolCalls={hiddenDetail.toolCalls}
        canViewContent={false}
      />,
      { dict },
    )
    const detail = screen.getByTestId('trace-explorer-detail')
    for (const row of screen.getAllByTestId('trace-explorer-row')) {
      fireEvent.click(row)
      for (const tab of ['input', 'output']) {
        fireEvent.click(within(detail).getByRole('tab', { name: dict[`agent_orchestrator.traces.explorer.tab.${tab}`] }))
        expect(within(detail).getByTestId('run-content-hidden')).toBeTruthy()
      }
    }
    expect(screen.getAllByText(/get_product/).length).toBeGreaterThan(0)
  })

  it('lists a hidden file without a name or a download link', async () => {
    mockedApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        contentRedacted: true,
        captureFailure: null,
        items: [
          {
            id: 'a1',
            fileName: null,
            mimeType: 'application/pdf',
            fileSize: 2048,
            caption: null,
            promotedAttachmentId: null,
            createdAt: '2026-11-18T10:00:00.000Z',
            contentRedacted: true,
          },
        ],
      },
    } as Awaited<ReturnType<typeof apiCall>>)
    renderWithProviders(<RunFilesCard runId={RUN_ID} />, { dict })
    expect(await screen.findAllByTestId('run-content-hidden')).toHaveLength(2)
    expect(document.querySelector('a[href*="/artifacts/file/"]')).toBeNull()
  })
})
