/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import en from '../i18n/en.json'
import { EvalSetExportMenu } from '../backend/agents/[id]/components/EvalSetExportMenu'
import { EvalSetImportDialog } from '../backend/agents/[id]/components/EvalSetImportDialog'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const dict = en as Record<string, string>
const AGENT_ID = 'deals.health_check'
const apiCallMock = apiCall as jest.Mock
const REFUSAL = { ok: false, status: 403, result: { code: 'run_content_forbidden' } }

beforeAll(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Element.prototype.scrollIntoView = jest.fn()
})

beforeEach(() => {
  jest.clearAllMocks()
  apiCallMock.mockResolvedValue(REFUSAL)
})

describe('eval set refusals', () => {
  it('names the run content as the reason when an import is refused', async () => {
    renderWithProviders(
      <EvalSetImportDialog open onOpenChange={jest.fn()} agentId={AGENT_ID} onImported={jest.fn()} />,
      { dict },
    )
    const editor = screen.getAllByRole('textbox')[0]
    fireEvent.change(editor, { target: { value: JSON.stringify({ agentId: AGENT_ID, cases: [] }) } })
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })

    expect(await screen.findByText(dict['agent_orchestrator.evalSets.import.contentForbidden'])).toBeTruthy()
    expect(apiCallMock.mock.calls[0][1].headers).toMatchObject({ 'x-om-forbidden-redirect': '0' })
  })

  it('says that an export is not permitted', async () => {
    renderWithProviders(<EvalSetExportMenu agentId={AGENT_ID} />, { dict })
    fireEvent.click(screen.getByTestId('eval-set-export-trigger'))
    fireEvent.click(await screen.findByText(dict['agent_orchestrator.evalSets.export.json']))

    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith(dict['agent_orchestrator.evalSets.export.forbidden'], 'error'),
    )
    expect(apiCallMock.mock.calls[0][1].headers).toMatchObject({ 'x-om-forbidden-redirect': '0' })
  })
})
