/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { RunTierStatus, TooHeavyNotice } from '../widgets/RunTierStatus'
import { readRunTierMeta } from '../widgets/run-result'

describe('RunTierStatus', () => {
  it('shows the sample badge with the sample size and the as-of time', () => {
    const meta = readRunTierMeta({ status: 'ok', meta: { mode: 'sample', sampleRows: 50_000, asOf: '2026-12-03T10:00:00.000Z' } })
    renderWithProviders(<RunTierStatus meta={meta} />)
    expect(screen.getByTestId('reports-tier-mode-sample')).toBeTruthy()
    expect(screen.getByTestId('reports-tier-as-of')).toBeTruthy()
  })

  it('marks materialised results, stale ones as refreshing', () => {
    const meta = readRunTierMeta({ status: 'ok', meta: { mode: 'full', materialized: true, stale: true, asOf: '2026-12-03T10:00:00.000Z' } })
    renderWithProviders(<RunTierStatus meta={meta} />)
    expect(screen.getByTestId('reports-tier-mode-full')).toBeTruthy()
    expect(screen.getByTestId('reports-tier-materialized').textContent).toContain('refreshing')
  })

  it('renders nothing for a too-heavy result or no meta', () => {
    const { container } = renderWithProviders(<RunTierStatus meta={readRunTierMeta({ status: 'too_heavy', meta: {} })} />)
    expect(container.textContent).toBe('')
  })
})

describe('TooHeavyNotice', () => {
  it('shows the estimate and offers a background run', () => {
    const onRun = jest.fn()
    renderWithProviders(<TooHeavyNotice estimateRows={3_200_000} onRunInBackground={onRun} />)
    expect(screen.getByTestId('reports-too-heavy').textContent).toMatch(/3[.,]2M/)
    fireEvent.click(screen.getByRole('button'))
    expect(onRun).toHaveBeenCalled()
  })

  it('omits the button when no background run is possible', () => {
    renderWithProviders(<TooHeavyNotice estimateRows={null} />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
