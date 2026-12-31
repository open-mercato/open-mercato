/** @jest-environment jsdom */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { EvalCaseLabel } from '../components/EvalCaseLabel'

const CASE_ID = 'ab12cd34-5555-4555-8555-555555555551'

describe('EvalCaseLabel', () => {
  it('shows the name with the short id, because names are not unique', () => {
    renderWithProviders(<EvalCaseLabel caseId={CASE_ID} name="Refund within 30 days" />)
    expect(screen.getByTitle('Refund within 30 days').textContent).toBe('Refund within 30 days')
    expect(screen.getByTitle(CASE_ID).textContent).toBe('AB12CD34')
  })

  it('tells unnamed and deleted cases apart and keeps the short id for both', () => {
    const { rerender } = renderWithProviders(<EvalCaseLabel caseId={CASE_ID} name={null} />)
    expect(screen.getByText('Unnamed case')).toBeTruthy()
    expect(screen.getByText('AB12CD34')).toBeTruthy()
    rerender(<EvalCaseLabel caseId={CASE_ID} name={null} deleted />)
    expect(screen.getByText('Deleted case')).toBeTruthy()
    expect(screen.getByText('AB12CD34')).toBeTruthy()
  })

  it('shows the readable key of a file case instead of the generated id', () => {
    renderWithProviders(<EvalCaseLabel caseId={CASE_ID} name={null} caseKey="refund_window" />)
    expect(screen.getByText('refund_window')).toBeTruthy()
    expect(screen.queryByText('AB12CD34')).toBeNull()
  })
})
