/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { RiskConclusionCriteriaWarning, RiskCriteriaField, countAnsweredCriteria } from '../RiskCriteriaField'
import { EUDR_RISK_CRITERIA_GROUPS } from '../../lib/reference-data'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const stableTranslate = (key: string, params?: Record<string, string | number>) =>
    params?.criterion ? `${key} ${params.criterion}` : params ? `${key}:${params.answered}/${params.total}` : key
  return { useT: () => stableTranslate }
})

jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children, status }: { children: React.ReactNode; status?: string }) => (
    <div data-testid={`alert-${status}`}>{children}</div>
  ),
}))

const ALL_CRITERIA = EUDR_RISK_CRITERIA_GROUPS.flatMap((group) => [...group.criteria])

function answeredCriteria(count: number): Record<string, { answer: string }> {
  return Object.fromEntries(ALL_CRITERIA.slice(0, count).map((key) => [key, { answer: 'no_concern' }]))
}

describe('countAnsweredCriteria', () => {
  it('counts only recognized criteria answers', () => {
    const { answered, total } = countAnsweredCriteria({
      ...answeredCriteria(2),
      bogusKey: { answer: 'no_concern' },
    })
    expect(total).toBe(ALL_CRITERIA.length)
    expect(answered).toBe(2)
  })
})

describe('RiskCriteriaField', () => {
  it('focuses the first unanswered criterion without filling it in', () => {
    const onChange = jest.fn()
    render(<RiskCriteriaField id="criteria" value={answeredCriteria(2)} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'eudr.risk.criteria.firstUnanswered' }))
    const group = screen.getByRole('radiogroup', { name: `eudr.risk.criteria.${ALL_CRITERIA[2]}` })
    expect(within(group).getAllByRole('radio')[0]).toHaveFocus()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('labels each concern note and keeps unrelated answers when editing it', () => {
    const onChange = jest.fn()
    const value = { ...answeredCriteria(ALL_CRITERIA.length), [ALL_CRITERIA[0]]: { answer: 'concern' } }
    render(<RiskCriteriaField id="criteria" value={value} onChange={onChange} />)
    expect(screen.queryByRole('button', { name: 'eudr.risk.criteria.firstUnanswered' })).not.toBeInTheDocument()
    const note = screen.getByRole('textbox', { name: `eudr.risk.criteria.noteLabel eudr.risk.criteria.${ALL_CRITERIA[0]}` })
    fireEvent.change(note, { target: { value: 'Verify land records' } })
    expect(onChange).toHaveBeenCalledWith({
      ...value,
      [ALL_CRITERIA[0]]: { answer: 'concern', note: 'Verify land records' },
    })
  })
})

describe('RiskConclusionCriteriaWarning', () => {
  it('warns when negligible is concluded with zero recorded criteria', () => {
    render(<RiskConclusionCriteriaWarning conclusion="negligible" criteria={{}} />)
    expect(screen.getByTestId('alert-warning')).toBeInTheDocument()
    expect(
      screen.getByText(`eudr.riskAssessments.form.negligibleCriteriaWarning:0/${ALL_CRITERIA.length}`),
    ).toBeInTheDocument()
  })

  it('stays silent when every criterion carries a stance', () => {
    const { container } = render(
      <RiskConclusionCriteriaWarning conclusion="negligible" criteria={answeredCriteria(ALL_CRITERIA.length)} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('stays silent for non-negligible conclusions', () => {
    const { container } = render(
      <RiskConclusionCriteriaWarning conclusion="high" criteria={{}} />,
    )
    expect(container).toBeEmptyDOMElement()
  })
})
