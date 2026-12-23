/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../i18n/en.json'
import { ClaimStageProgress } from '../backend/components/ClaimStageProgress'

describe('ClaimStageProgress', () => {
  it.each(['draft', 'approved', 'resolved', 'closed', 'cancelled'])('keeps all stage markers below sticky chrome for %s claims', (status) => {
    const view = renderWithProviders(<ClaimStageProgress status={status} />, { dict: enDict })
    const stages = view.getAllByRole('listitem')

    expect(stages).toHaveLength(5)
    stages.forEach((stage, index) => {
      const marker = stage.querySelector('span')
      expect(marker).not.toBeNull()
      expect(marker?.className).not.toMatch(/(?:^|\s)(?:relative|z-\d+)(?:\s|$)/)
      expect(stage.textContent).toContain(['Intake', 'Review', 'Approved', 'Goods-in', 'Resolved'][index])
    })
  })

  it.each([
    ['draft', 0],
    ['approved', 2],
  ] as const)('marks earlier stages completed and current stage active for %s claims', (status, completedCount) => {
    const view = renderWithProviders(<ClaimStageProgress status={status} />, { dict: enDict })
    const stages = view.getAllByRole('listitem')

    expect(stages.filter((stage) => stage.querySelector('span svg'))).toHaveLength(completedCount)
    const activeMarker = stages[completedCount].querySelector('span')
    expect(activeMarker?.textContent).toBe(String(completedCount + 1))
    expect(activeMarker?.className).toContain('bg-accent-indigo')
    const activeLabel = stages[completedCount].querySelectorAll('span')[1]
    expect(activeLabel?.className).toContain('font-semibold')
  })

  it.each(['resolved', 'closed', 'cancelled'])('marks the final stage as completed for %s claims', (status) => {
    const view = renderWithProviders(<ClaimStageProgress status={status} />, { dict: enDict })
    const stages = view.getAllByRole('listitem')

    expect(stages.filter((stage) => stage.querySelector('span svg'))).toHaveLength(5)
    stages.forEach((stage) => {
      const [marker, label] = stage.querySelectorAll('span')
      expect(marker?.className).toContain('bg-status-success-icon')
      expect(marker?.className).not.toContain('bg-accent-indigo')
      expect(marker?.textContent).toBe('')
      expect(label?.className).toContain('text-muted-foreground')
      expect(label?.className).not.toContain('font-semibold')
    })
  })
})
