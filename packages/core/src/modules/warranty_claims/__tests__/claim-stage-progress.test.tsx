/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../i18n/en.json'
import { ClaimStageProgress, type ClaimStageTransitionEvent } from '../backend/components/ClaimStageProgress'

function statusChange(from: string, to: string, createdAt = '2026-06-20T10:00:00.000Z'): ClaimStageTransitionEvent {
  return { kind: 'status_changed', payload: { from, to }, createdAt }
}

function stageSummary(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('ol > li')).map(
    (stage) => `${stage.getAttribute('data-stage-id')}:${stage.getAttribute('data-stage-state')}`,
  )
}

describe('ClaimStageProgress', () => {
  it.each(['draft', 'approved', 'resolved', 'closed', 'rejected', 'cancelled'])('keeps all stage markers below sticky chrome for %s claims', (status) => {
    const view = renderWithProviders(
      <ClaimStageProgress
        status={status}
        resolvedAt={status === 'closed' ? '2026-06-20T09:00:00.000Z' : null}
      />,
      { dict: enDict },
    )
    const stages = view.getAllByRole('listitem')

    expect(stages.length).toBeGreaterThan(0)
    stages.forEach((stage) => {
      const marker = stage.querySelector('span')
      expect(marker).not.toBeNull()
      expect(marker?.className).not.toMatch(/(?:^|\s)(?:relative|z-\d+)(?:\s|$)/)
    })
  })

  it.each([
    ['draft', 0],
    ['submitted', 0],
    ['in_review', 1],
    ['info_requested', 1],
    ['approved', 2],
    ['awaiting_return', 3],
    ['received', 3],
    ['inspecting', 3],
  ] as const)('marks earlier stages completed and current stage active for %s claims', (status, completedCount) => {
    const view = renderWithProviders(<ClaimStageProgress status={status} />, { dict: enDict })
    const stages = view.getAllByRole('listitem')

    expect(stages).toHaveLength(5)
    expect(stages.filter((stage) => stage.querySelector('span svg'))).toHaveLength(completedCount)
    const activeMarker = stages[completedCount].querySelector('span')
    expect(activeMarker?.textContent).toBe(String(completedCount + 1))
    expect(activeMarker?.className).toContain('bg-accent-indigo')
    const activeLabel = stages[completedCount].querySelectorAll('span')[1]
    expect(activeLabel?.className).toContain('font-semibold')
  })

  it('marks all five stages completed for resolved claims', () => {
    const view = renderWithProviders(<ClaimStageProgress status="resolved" />, { dict: enDict })
    const stages = view.getAllByRole('listitem')

    expect(stageSummary(view.container)).toEqual([
      'intake:completed',
      'review:completed',
      'approved:completed',
      'goods_in:completed',
      'resolved:completed',
    ])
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

  it('marks all five stages completed for claims closed after resolution', () => {
    const view = renderWithProviders(
      <ClaimStageProgress
        status="closed"
        resolvedAt="2026-06-21T10:00:00.000Z"
        closedAt="2026-06-22T10:00:00.000Z"
        events={[
          statusChange('in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
          statusChange('rejected', 'in_review', '2026-06-19T10:00:00.000Z'),
          statusChange('inspecting', 'resolved', '2026-06-21T10:00:00.000Z'),
          statusChange('resolved', 'closed', '2026-06-22T10:00:00.000Z'),
        ]}
      />,
      { dict: enDict },
    )

    expect(stageSummary(view.container)).toEqual([
      'intake:completed',
      'review:completed',
      'approved:completed',
      'goods_in:completed',
      'resolved:completed',
    ])
  })

  it('preserves a distinct rejected outcome and never marks Resolved complete for rejected claims', () => {
    const view = renderWithProviders(<ClaimStageProgress status="rejected" />, { dict: enDict })
    const stages = view.getAllByRole('listitem')

    expect(stageSummary(view.container)).toEqual([
      'intake:completed',
      'review:completed',
      'rejected:ended',
    ])
    expect(view.queryByText('Resolved')).toBeNull()
    expect(view.queryByText('Approved')).toBeNull()
    const [marker, label] = stages[2].querySelectorAll('span')
    expect(marker?.className).toContain('bg-status-error-icon')
    expect(marker?.querySelector('svg')).not.toBeNull()
    expect(label?.textContent).toBe('Rejected')
    expect(label?.className).toContain('text-status-error-text')
  })

  it('preserves the rejected outcome when a rejected claim is later closed', () => {
    const view = renderWithProviders(
      <ClaimStageProgress
        status="closed"
        resolvedAt={null}
        closedAt="2026-06-20T10:00:00.000Z"
        events={[
          statusChange('in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
          statusChange('rejected', 'closed', '2026-06-20T10:00:00.000Z'),
        ]}
      />,
      { dict: enDict },
    )

    expect(stageSummary(view.container)).toEqual([
      'intake:completed',
      'review:completed',
      'rejected:ended',
    ])
    expect(view.queryByText('Resolved')).toBeNull()
    expect(view.getByText('Rejected')).toBeTruthy()
  })

  it('prefers the current rejected closure over a stale resolvedAt timestamp', () => {
    const view = renderWithProviders(
      <ClaimStageProgress
        status="closed"
        resolvedAt="2026-06-15T10:00:00.000Z"
        closedAt="2026-06-20T10:00:00.000Z"
        events={[
          statusChange('resolved', 'closed', '2026-06-16T10:00:00.000Z'),
          statusChange('closed', 'in_review', '2026-06-17T10:00:00.000Z'),
          statusChange('in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
          statusChange('rejected', 'closed', '2026-06-20T10:00:00.000Z'),
        ]}
      />,
      { dict: enDict },
    )

    expect(stageSummary(view.container)).toEqual([
      'intake:completed',
      'review:completed',
      'rejected:ended',
    ])
    expect(view.queryByText('Resolved')).toBeNull()
  })

  it('falls back to a neutral Closed stage without marking Resolved complete when closed has no resolution proof', () => {
    const view = renderWithProviders(
      <ClaimStageProgress status="closed" submittedAt="2026-06-18T10:00:00.000Z" />,
      { dict: enDict },
    )
    const stages = view.getAllByRole('listitem')

    expect(stageSummary(view.container)).toEqual([
      'intake:completed',
      'closed:closed',
    ])
    expect(view.queryByText('Resolved')).toBeNull()
    const [marker, label] = stages[1].querySelectorAll('span')
    expect(marker?.className).toContain('bg-status-neutral-icon')
    expect(marker?.className).not.toContain('bg-status-success-icon')
    expect(label?.textContent).toBe('Closed')
  })

  it.each([
    ['draft', ['cancelled:ended']],
    ['submitted', ['intake:completed', 'cancelled:ended']],
    ['in_review', ['intake:completed', 'cancelled:ended']],
    ['info_requested', ['intake:completed', 'cancelled:ended']],
    ['approved', ['intake:completed', 'review:completed', 'approved:completed', 'cancelled:ended']],
    ['awaiting_return', ['intake:completed', 'review:completed', 'approved:completed', 'cancelled:ended']],
  ] as const)('stops cancelled claims at their cancellation point from %s without marking Resolved complete', (fromStatus, expectedStages) => {
    const view = renderWithProviders(
      <ClaimStageProgress
        status="cancelled"
        submittedAt={fromStatus === 'draft' ? null : '2026-06-18T10:00:00.000Z'}
        events={[statusChange(fromStatus, 'cancelled', '2026-06-19T10:00:00.000Z')]}
      />,
      { dict: enDict },
    )
    const stages = view.getAllByRole('listitem')

    expect(stageSummary(view.container)).toEqual(expectedStages)
    expect(view.queryByText('Resolved')).toBeNull()
    const lastStage = stages[stages.length - 1]
    const [marker, label] = lastStage.querySelectorAll('span')
    expect(marker?.className).toContain('bg-status-error-icon')
    expect(marker?.querySelector('svg')).not.toBeNull()
    expect(label?.textContent).toBe('Cancelled')
    expect(label?.className).toContain('text-status-error-text')
  })

  it('does not overclaim progress for cancelled claims when transition events are absent', () => {
    const draftCancelled = renderWithProviders(<ClaimStageProgress status="cancelled" />, { dict: enDict })
    expect(stageSummary(draftCancelled.container)).toEqual(['cancelled:ended'])
    expect(draftCancelled.queryByText('Resolved')).toBeNull()

    const submittedCancelled = renderWithProviders(
      <ClaimStageProgress status="cancelled" submittedAt="2026-06-18T10:00:00.000Z" />,
      { dict: enDict },
    )
    expect(stageSummary(submittedCancelled.container)).toEqual(['intake:completed', 'cancelled:ended'])
    expect(submittedCancelled.queryByText('Resolved')).toBeNull()
  })
})
