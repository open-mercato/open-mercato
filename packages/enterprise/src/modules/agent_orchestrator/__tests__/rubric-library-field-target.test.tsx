/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { RubricLibraryField, TargetedRubricLibraryField } from '../backend/agents/[id]/components/RubricLibraryField'
import type { RubricDescriptor } from '../lib/eval/rubrics'
import { judgeRubricSchema } from '../lib/eval/judgeRubric'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const { apiCall } = jest.requireMock('@open-mercato/ui/backend/utils/apiCall') as { apiCall: jest.Mock }

const dict = en as Record<string, string>

function sharedKeyRubric(prompt: string): RubricDescriptor {
  return {
    key: 'tone',
    title: 'tone',
    source: 'agent',
    rubric: judgeRubricSchema.parse({
      promptTemplate: prompt,
      scoring: { kind: 'binary', passDescription: 'Pass.', failDescription: 'Fail.' },
    }),
  }
}

const LIBRARIES: Record<string, RubricDescriptor[]> = {
  page_agent: [sharedKeyRubric('Judge the page agent tone.')],
  other_agent: [sharedKeyRubric('Judge the other agent tone.')],
}

function renderTargeted(appliesTo: string) {
  return renderWithProviders(
    <TargetedRubricLibraryField id="rubricRef" value="tone" onChange={() => undefined} appliesTo={appliesTo} fallbackAgentId="page_agent" />,
    { dict },
  )
}

describe('TargetedRubricLibraryField', () => {
  beforeEach(() => {
    apiCall.mockReset()
    apiCall.mockImplementation(async (url: string) => {
      const agentId = new URL(url, 'http://localhost').searchParams.get('agentDefinitionId') ?? ''
      return { ok: true, status: 200, result: { rubrics: LIBRARIES[agentId] ?? [] } }
    })
  })

  it('previews the rubric of the agent the assertion applies to, not the page agent', async () => {
    renderTargeted('other_agent')
    await waitFor(() => expect(screen.getByTestId('rubric-preview').textContent).toContain('Judge the other agent tone.'))
    expect(screen.getByTestId('rubric-preview').textContent).not.toContain('Judge the page agent tone.')
    expect(apiCall).toHaveBeenCalledWith(
      '/api/agent_orchestrator/eval-scorers?agentDefinitionId=other_agent',
      undefined,
      expect.anything(),
    )
  })

  it('refetches when Applies to changes between two agents that share a key', async () => {
    const view = renderTargeted('page_agent')
    await waitFor(() => expect(screen.getByTestId('rubric-preview').textContent).toContain('Judge the page agent tone.'))
    view.rerender(
      <TargetedRubricLibraryField id="rubricRef" value="tone" onChange={() => undefined} appliesTo="other_agent" fallbackAgentId="page_agent" />,
    )
    await waitFor(() => expect(screen.getByTestId('rubric-preview').textContent).toContain('Judge the other agent tone.'))
    expect(screen.queryByText(dict['agent_orchestrator.evalRubrics.preview.unknown'])).toBeNull()
  })

  it('previews a wildcard assertion against the page agent', async () => {
    renderTargeted('*')
    await waitFor(() => expect(screen.getByTestId('rubric-preview').textContent).toContain('Judge the page agent tone.'))
  })
})

describe('RubricLibraryField without rubric text', () => {
  it('names the rubric and explains that its text needs agents.view', () => {
    renderWithProviders(
      <RubricLibraryField
        id="rubricRef"
        value="tone"
        onChange={() => undefined}
        rubrics={[{ key: 'tone', title: 'tone', source: 'agent' }]}
      />,
      { dict },
    )
    const preview = screen.getByTestId('rubric-preview')
    expect(preview.textContent).toContain(dict['agent_orchestrator.evalRubrics.source.agent'])
    expect(preview.textContent).toContain(dict['agent_orchestrator.evalRubrics.preview.hidden'])
  })
})
