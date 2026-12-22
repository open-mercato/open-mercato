/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { GaugeTileView } from '../backend/reports/dashboards/[id]/TileKinds'
import { gaugeFraction, gaugeSegments, resolveTone } from '../lib/dashboard-tiles'

describe('GaugeTileView', () => {
  it('colours the dial by band (reports feedback: 0..1,000,000, 300,000 Critical, 600,000 Good)', () => {
    const bands = [{ upTo: 600000, tone: 'success' as const }, { upTo: 300000, tone: 'error' as const }]
    const { container, getByTestId } = renderWithProviders(
      <GaugeTileView gauge={{ value: 816000, min: 0, max: 1000000, fraction: gaugeFraction(816000, 0, 1000000), tone: resolveTone(816000, bands), segments: gaugeSegments(0, 1000000, bands) }} />,
    )
    const arcs = Array.from(container.querySelectorAll('path')).map((path) => path.getAttribute('class'))
    expect(arcs).toEqual(['text-status-error-icon', 'text-status-success-icon', 'text-muted'])
    expect(getByTestId('reports-gauge-needle')).toBeTruthy()
  })
})
