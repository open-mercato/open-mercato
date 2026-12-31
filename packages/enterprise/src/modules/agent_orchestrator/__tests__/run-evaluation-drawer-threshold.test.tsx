/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../i18n/en.json'
import {
  RunEvaluationDrawer,
  SNAPSHOT_NONE,
  buildEvalRunRequestBody,
  canSubmitEvalRun,
} from '../backend/agents/[id]/components/RunEvaluationDrawer'
import { mapEvalRunDetail, mapEvalRunRow } from '../components/evalRunTypes'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(async () => ({ suiteRunId: 'suite-1' })),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const dict = en as Record<string, string>
const AGENT_ID = 'deals.health_check'
const CASE_ID = '44444444-4444-4444-8444-444444444444'

const apiCallMock = apiCall as jest.Mock
const apiCallOrThrowMock = apiCallOrThrow as jest.Mock

function mockLists() {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/agent_orchestrator/eval-cases')) {
      return { ok: true, status: 200, result: { items: [{ id: CASE_ID, process_type: 'deal_review' }] } }
    }
    return { ok: true, status: 200, result: { items: [] } }
  })
}

function sentBody(): Record<string, unknown> {
  const [, init] = apiCallOrThrowMock.mock.calls[0] as [string, { body: string }]
  return JSON.parse(init.body) as Record<string, unknown>
}

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { value: jest.fn(), configurable: true })
})

beforeEach(() => {
  jest.clearAllMocks()
  mockLists()
})

describe('minPassScore request builder & validation helpers', () => {
  const base = {
    agentId: AGENT_ID,
    caseIds: [CASE_ID],
    selection: '__all__',
    snapshot: SNAPSHOT_NONE,
    repeatCount: 1,
    judgeMayGate: false,
  }

  it('omits minPassScore when empty or omitted', () => {
    expect(buildEvalRunRequestBody(base)).not.toHaveProperty('minPassScore')
    expect(buildEvalRunRequestBody({ ...base, minPassScore: '' })).not.toHaveProperty('minPassScore')
    expect(buildEvalRunRequestBody({ ...base, minPassScore: '   ' })).not.toHaveProperty('minPassScore')
    expect(buildEvalRunRequestBody({ ...base, minPassScore: null })).not.toHaveProperty('minPassScore')
  })

  it('forwards numeric minPassScore in 0..1 including 0 and 1 boundaries', () => {
    expect(buildEvalRunRequestBody({ ...base, minPassScore: '0.8' })).toMatchObject({ minPassScore: 0.8 })
    expect(buildEvalRunRequestBody({ ...base, minPassScore: '0' })).toMatchObject({ minPassScore: 0 })
    expect(buildEvalRunRequestBody({ ...base, minPassScore: '1' })).toMatchObject({ minPassScore: 1 })
    expect(buildEvalRunRequestBody({ ...base, minPassScore: 0 })).toMatchObject({ minPassScore: 0 })
    expect(buildEvalRunRequestBody({ ...base, minPassScore: 1 })).toMatchObject({ minPassScore: 1 })
    expect(buildEvalRunRequestBody({ ...base, minPassScore: 0.75 })).toMatchObject({ minPassScore: 0.75 })
  })

  it('rejects invalid or out-of-range minPassScore values in canSubmitEvalRun', () => {
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE })).toBe(true)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: '' })).toBe(true)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: '0' })).toBe(true)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: '1' })).toBe(true)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: '0.85' })).toBe(true)

    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: -0.1 })).toBe(false)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: 1.5 })).toBe(false)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: 'abc' })).toBe(false)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: '-0.1' })).toBe(false)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: '1.5' })).toBe(false)
    expect(canSubmitEvalRun({ caseCount: 1, snapshot: SNAPSHOT_NONE, minPassScore: Number.NaN })).toBe(false)
  })
})

describe('evalRunTypes minPassScore mapping', () => {
  const baseRow = {
    id: 'run-1',
    agent_definition_id: AGENT_ID,
    trigger: 'manual',
    status: 'completed',
    outcome: 'passed',
    case_count: 5,
    error_count: 0,
    pass_score: 0.8,
  }

  it('maps min_pass_score in mapEvalRunRow including 0, null, and absent', () => {
    expect(mapEvalRunRow({ ...baseRow, min_pass_score: 0.85 })?.minPassScore).toBe(0.85)
    expect(mapEvalRunRow({ ...baseRow, min_pass_score: 0 })?.minPassScore).toBe(0)
    expect(mapEvalRunRow({ ...baseRow, minPassScore: 0.9 })?.minPassScore).toBe(0.9)
    expect(mapEvalRunRow({ ...baseRow, min_pass_score: null })?.minPassScore).toBeNull()
    expect(mapEvalRunRow(baseRow)?.minPassScore).toBeNull()
  })

  it('maps min_pass_score in mapEvalRunDetail', () => {
    expect(mapEvalRunDetail({ ...baseRow, min_pass_score: 0.75 })?.minPassScore).toBe(0.75)
    expect(mapEvalRunDetail({ ...baseRow, min_pass_score: 0 })?.minPassScore).toBe(0)
    expect(mapEvalRunDetail({ ...baseRow, min_pass_score: null })?.minPassScore).toBeNull()
    expect(mapEvalRunDetail(baseRow)?.minPassScore).toBeNull()
  })
})

describe('RunEvaluationDrawer case set', () => {
  it('names each approved case and always adds its short id', async () => {
    apiCallMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      result: {
        items: url.startsWith('/api/agent_orchestrator/eval-cases')
          ? [
              { id: CASE_ID, name: 'Refund within 30 days' },
              { id: '55555555-4444-4444-8444-444444444444', name: null },
            ]
          : [],
      },
    }))
    renderWithProviders(
      <RunEvaluationDrawer open onOpenChange={jest.fn()} agentId={AGENT_ID} agentLabel="Deal health" onStarted={jest.fn()} />,
      { dict },
    )
    await screen.findByLabelText(dict['agent_orchestrator.agentDetail.evaluation.run.minPassScore'])
    const trigger = screen.getAllByRole('combobox')[0]
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const optionTexts = (await screen.findAllByRole('option')).map((option) => option.textContent)
    expect(optionTexts).toEqual(expect.arrayContaining(['Refund within 30 days44444444', 'Unnamed case55555555']))
  })
})

describe('RunEvaluationDrawer minPassScore input', () => {
  it('submits numeric minPassScore when a valid threshold is entered', async () => {
    renderWithProviders(
      <RunEvaluationDrawer open onOpenChange={jest.fn()} agentId={AGENT_ID} agentLabel="Deal health" onStarted={jest.fn()} />,
      { dict },
    )
    const input = (await screen.findByLabelText(
      dict['agent_orchestrator.agentDetail.evaluation.run.minPassScore'],
    )) as HTMLInputElement

    fireEvent.change(input, { target: { value: '0.8' } })
    fireEvent.click(screen.getByRole('button', { name: dict['agent_orchestrator.agentDetail.evaluation.run.submit'] }))

    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1))
    expect(sentBody()).toEqual({
      agentDefinitionId: AGENT_ID,
      evalCaseIds: [CASE_ID],
      repeatCount: 1,
      judgeMayGate: false,
      minPassScore: 0.8,
    })
  })

  it('blocks submit and displays an inline validation alert on invalid threshold', async () => {
    renderWithProviders(
      <RunEvaluationDrawer open onOpenChange={jest.fn()} agentId={AGENT_ID} agentLabel="Deal health" onStarted={jest.fn()} />,
      { dict },
    )
    const input = (await screen.findByLabelText(
      dict['agent_orchestrator.agentDetail.evaluation.run.minPassScore'],
    )) as HTMLInputElement
    const submitButton = screen.getByRole('button', {
      name: dict['agent_orchestrator.agentDetail.evaluation.run.submit'],
    })

    for (const invalid of ['-0.1', '1.5', 'abc']) {
      fireEvent.change(input, { target: { value: invalid } })
      expect(submitButton.hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('alert').textContent).toBe(
        dict['agent_orchestrator.agentDetail.evaluation.run.minPassScoreInvalid'],
      )
    }

    fireEvent.change(input, { target: { value: '' } })
    expect(submitButton.hasAttribute('disabled')).toBe(false)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('resets minPassScore input when the drawer re-opens', async () => {
    const { rerender } = renderWithProviders(
      <RunEvaluationDrawer open onOpenChange={jest.fn()} agentId={AGENT_ID} agentLabel="Deal health" onStarted={jest.fn()} />,
      { dict },
    )
    const input = (await screen.findByLabelText(
      dict['agent_orchestrator.agentDetail.evaluation.run.minPassScore'],
    )) as HTMLInputElement
    fireEvent.change(input, { target: { value: '0.9' } })
    expect(input.value).toBe('0.9')

    rerender(
      <RunEvaluationDrawer open={false} onOpenChange={jest.fn()} agentId={AGENT_ID} agentLabel="Deal health" onStarted={jest.fn()} />,
    )
    rerender(
      <RunEvaluationDrawer open onOpenChange={jest.fn()} agentId={AGENT_ID} agentLabel="Deal health" onStarted={jest.fn()} />,
    )

    const reopened = (await screen.findByLabelText(
      dict['agent_orchestrator.agentDetail.evaluation.run.minPassScore'],
    )) as HTMLInputElement
    expect(reopened.value).toBe('')
  })
})
