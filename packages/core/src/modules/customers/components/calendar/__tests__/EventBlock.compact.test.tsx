/** @jest-environment jsdom */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { EventBlock } from '../EventBlock'
import { buildCalendarItem } from './fixtures'

const NOW_MS = new Date(2026, 7, 10, 9, 0, 0).getTime()
const TITLE = 'Design review session'

function renderBlock(height: number, compact: boolean) {
  renderWithProviders(
    <EventBlock
      item={buildCalendarItem({ title: TITLE })}
      top={0}
      height={height}
      insetInlineStart="0%"
      width="33%"
      compact={compact}
      conflicted={false}
      highlighted={false}
      nowMs={NOW_MS}
    />,
  )
  return screen.getByText(TITLE)
}

describe('EventBlock compact title wrapping (#8878)', () => {
  it('truncates to one line in a 30-minute compact slot so the second line is never clipped', () => {
    const title = renderBlock(58, true)
    expect(title.className).toContain('truncate')
    expect(title.className).not.toContain('line-clamp-2')
  })

  it('truncates to one line just below the two-line compact threshold', () => {
    const title = renderBlock(71, true)
    expect(title.className).toContain('truncate')
    expect(title.className).not.toContain('line-clamp-2')
  })

  it('allows two lines once a compact slot is tall enough for both lines and the time label', () => {
    const title = renderBlock(88, true)
    expect(title.className).toContain('line-clamp-2')
    expect(title.className).not.toContain('truncate')
  })

  it('keeps non-compact short slots single-line and tall slots two-line', () => {
    const shortTitle = renderBlock(58, false)
    expect(shortTitle.className).toContain('truncate')
    expect(shortTitle.className).not.toContain('line-clamp-2')
  })
})
