/**
 * `caseLabelOf` is the one case label the Caseload list, the Overview
 * "Stuck & breaching" table and the agent run rows share: a deal is named,
 * never shown as its raw UUID or as the run's id, and the same deal reads the
 * same whether the agent got `dealId` or a nested `deal` object (issue #12058).
 */

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { caseLabelOf, loadCaseDealLabels } from '../components/auditLabels'
import { buildRunRows, computeAgentMetrics } from '../backend/agents/[id]/components/workspaceShared'

const mockApiCall = jest.mocked(apiCall)
const DEAL_ID = '736ce36d-4386-4958-8bdf-c363a50ee8c9'
const RUN_ID = '156d2af6-1111-4111-8111-111111111111'
const resolved = new Map([[DEAL_ID, 'Robotic palletizing line 2']])

beforeEach(() => {
  mockApiCall.mockReset()
})

describe('caseLabelOf', () => {
  it('names the deal from the resolved labels for a `dealId` input', () => {
    expect(caseLabelOf({ dealId: DEAL_ID }, RUN_ID, resolved)).toBe('Robotic palletizing line 2')
    expect(caseLabelOf({ deal_id: DEAL_ID.toUpperCase() }, RUN_ID, resolved)).toBe('Robotic palletizing line 2')
  })

  it('names the deal the same way for a nested `deal` object', () => {
    expect(caseLabelOf({ deal: { id: DEAL_ID, name: 'Inline name' } }, RUN_ID, resolved)).toBe('Robotic palletizing line 2')
  })

  it('reads an encrypted (JSON string) input', () => {
    expect(caseLabelOf(JSON.stringify({ dealId: DEAL_ID }), RUN_ID, resolved)).toBe('Robotic palletizing line 2')
  })

  it('falls back to the name carried inline when the lookup has none', () => {
    expect(caseLabelOf({ deal: { id: DEAL_ID, name: 'Inline name' } }, RUN_ID, new Map())).toBe('Inline name')
  })

  it("falls back to the deal's short id, not the run's, when the name is unknown", () => {
    expect(caseLabelOf({ dealId: DEAL_ID }, RUN_ID)).toBe('736CE36D')
    expect(caseLabelOf({ deal: { id: DEAL_ID } }, RUN_ID)).toBe('736CE36D')
  })

  it('keeps the generic subject probe for inputs without a deal', () => {
    expect(caseLabelOf({ claimId: 'CLM-7' }, RUN_ID, resolved)).toBe('CLM-7')
    expect(caseLabelOf({ claimId: 'a3aec409-1111-4111-8111-111111111111' }, RUN_ID, resolved)).toBe('A3AEC409')
    expect(caseLabelOf({ note: 'no reference' }, RUN_ID, resolved)).toBe('156D2AF6')
    expect(caseLabelOf(null, RUN_ID, resolved)).toBe('156D2AF6')
  })
})

describe('loadCaseDealLabels', () => {
  it('resolves every referenced deal in one batched lookup', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { items: [{ id: DEAL_ID, title: 'Robotic palletizing line 2' }] },
      response: {} as Response,
      cacheStatus: null,
    })
    const labels = await loadCaseDealLabels([
      { dealId: DEAL_ID },
      JSON.stringify({ deal: { id: DEAL_ID } }),
      { note: 'no reference' },
    ])
    expect(labels.get(DEAL_ID)).toBe('Robotic palletizing line 2')
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(mockApiCall.mock.calls[0][0]).toBe(`/api/customers/deals?ids=${DEAL_ID}&pageSize=1`)
  })

  it('skips the lookup when no input points at a deal', async () => {
    expect((await loadCaseDealLabels([{ note: 'x' }, null])).size).toBe(0)
    expect(mockApiCall).not.toHaveBeenCalled()
  })
})

describe('agent run rows — the "Subject" column of the Activity tab and Recent runs', () => {
  const runs = [
    { id: RUN_ID, input: { dealId: DEAL_ID }, created_at: '2026-12-09T10:00:00Z' },
    { id: '083c2c43-2222-4222-8222-222222222222', input: { deal: { id: DEAL_ID } }, created_at: '2026-12-09T09:00:00Z' },
    { id: '9f1e0000-3333-4333-8333-333333333333', input: { note: 'x' }, created_at: '2026-12-09T08:00:00Z' },
  ]

  it('names the deal once its label is resolved, for either input shape', () => {
    expect(buildRunRows(runs, [], resolved).map((row) => row.claim)).toEqual([
      'Robotic palletizing line 2',
      'Robotic palletizing line 2',
      '9F1E0000',
    ])
    expect(computeAgentMetrics(runs, [], resolved).recent.map((row) => row.claim)[0]).toBe('Robotic palletizing line 2')
  })

  it("shows the deal's short id, never the raw UUID or the run id, before names resolve", () => {
    expect(buildRunRows(runs, []).map((row) => row.claim)).toEqual(['736CE36D', '736CE36D', '9F1E0000'])
  })
})
