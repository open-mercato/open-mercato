/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../i18n/en.json'
import { RubricLibraryField } from '../backend/agents/[id]/components/RubricLibraryField'
import type { RubricDescriptor } from '../lib/eval/rubrics'
import { BUILTIN_RUBRICS_BY_KEY } from '../lib/eval/rubrics/builtins'
import { judgeRubricSchema } from '../lib/eval/judgeRubric'

const dict = en as Record<string, string>

const groundedness = BUILTIN_RUBRICS_BY_KEY.get('groundedness')!

const rubrics: RubricDescriptor[] = [
  {
    key: 'house_style',
    title: 'house_style',
    source: 'agent',
    rubric: judgeRubricSchema.parse({
      promptTemplate: 'Judge whether the reply follows the house style.',
      scoring: { kind: 'binary', passDescription: 'Follows the style guide.', failDescription: 'Breaks the style guide.' },
    }),
  },
  {
    key: groundedness.key,
    title: groundedness.title,
    titleKey: groundedness.titleKey,
    source: 'builtin',
    rubric: groundedness.rubric,
  },
]

function renderField(value: string, wildcard = false) {
  return renderWithProviders(
    <RubricLibraryField id="rubricRef" value={value} onChange={() => undefined} rubrics={rubrics} wildcard={wildcard} />,
    { dict },
  )
}

describe('RubricLibraryField', () => {
  it('shows no preview while no rubric is chosen', () => {
    renderField('')
    expect(screen.queryByTestId('rubric-preview')).toBeNull()
  })

  it('shows a built-in rubric’s title, wording, steps and choices read-only', () => {
    renderField('groundedness')
    const preview = screen.getByTestId('rubric-preview')
    expect(preview.textContent).toContain(dict['agent_orchestrator.evalRubrics.builtin.groundedness.title'])
    expect(preview.textContent).toContain(dict['agent_orchestrator.evalRubrics.source.builtin'])
    expect(preview.textContent).toContain(groundedness.rubric.promptTemplate)
    for (const step of groundedness.rubric.evaluationSteps ?? []) expect(preview.textContent).toContain(step)
    if (groundedness.rubric.scoring.kind !== 'choice') throw new Error('expected choice scoring')
    for (const choice of groundedness.rubric.scoring.choices) expect(preview.textContent).toContain(choice.description)
  })

  it('shows an agent rubric with binary scoring', () => {
    renderField('house_style')
    const preview = screen.getByTestId('rubric-preview')
    expect(preview.textContent).toContain(dict['agent_orchestrator.evalRubrics.source.agent'])
    expect(preview.textContent).toContain('Follows the style guide.')
    expect(preview.textContent).toContain('Breaks the style guide.')
  })

  it('warns that an unlisted key will be refused for an agent-specific assertion', () => {
    renderField('other_agent_rubric')
    expect(screen.queryByTestId('rubric-preview')).toBeNull()
    expect(screen.getByText(dict['agent_orchestrator.evalRubrics.preview.unknown'])).toBeTruthy()
  })

  it('explains that a wildcard assertion resolves an unlisted key per agent', () => {
    renderField('other_agent_rubric', true)
    expect(screen.getByText(dict['agent_orchestrator.evalRubrics.preview.notListed'])).toBeTruthy()
  })
})
