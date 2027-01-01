/** @jest-environment jsdom */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../i18n/en.json'
import { EvalResultsDrawer } from '../backend/agents/[id]/components/EvalResultsDrawer'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const SUITE_RUN_ID = '33333333-3333-4333-8333-333333333333'

function caseRun(id: string, evalCaseId: string, extra: Record<string, unknown>) {
  return { id, eval_case_id: evalCaseId, trial_index: 0, status: 'passed', passed: true, score: 1, ...extra }
}

describe('EvalResultsDrawer case labels', () => {
  it('says which case every result belongs to', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        run: {
          id: SUITE_RUN_ID,
          agent_definition_id: 'deals.health_check',
          trigger: 'manual',
          status: 'completed',
          outcome: 'passed',
          case_count: 4,
          error_count: 0,
          repeat_count: 1,
        },
        caseRuns: [
          caseRun('cr-1', 'aaaaaaaa-0000-4000-8000-000000000001', { eval_case_name: 'Refund within 30 days' }),
          caseRun('cr-2', 'bbbbbbbb-0000-4000-8000-000000000002', { eval_case_name: null }),
          caseRun('cr-3', 'cccccccc-0000-4000-8000-000000000003', { eval_case_name: null, eval_case_deleted: true }),
          caseRun('cr-4', 'dddddddd-0000-4000-8000-000000000004', { eval_case_name: null, eval_case_key: 'refund_window' }),
        ],
        nextCursor: null,
      },
    })
    renderWithProviders(
      <EvalResultsDrawer open onOpenChange={jest.fn()} suiteRunId={SUITE_RUN_ID} agentLabel="Deal health" />,
      { dict: en as Record<string, string> },
    )
    const rows = [
      ['Refund within 30 days', 'AAAAAAAA'],
      ['Unnamed case', 'BBBBBBBB'],
      ['Deleted case', 'CCCCCCCC'],
      ['Unnamed case', 'refund_window'],
    ]
    for (const [label, reference] of rows) {
      const row = (await screen.findByText(reference)).closest('li')
      expect(row?.textContent).toContain(label)
    }
  })
})
