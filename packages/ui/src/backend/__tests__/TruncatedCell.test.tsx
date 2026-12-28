/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { TruncatedCell } from '../TruncatedCell'

describe('TruncatedCell', () => {
  it('bounds its direct children to the cell width so inline chips can ellipsize', () => {
    render(
      <TruncatedCell maxWidth="120px">
        <span className="inline-flex items-center gap-1">
          <span className="truncate">workflow.definition.with.a.very.long.identifier</span>
        </span>
      </TruncatedCell>,
    )

    const chip = screen.getByText('workflow.definition.with.a.very.long.identifier').parentElement
    const wrapper = chip?.parentElement
    expect(wrapper).not.toBeNull()
    expect(wrapper?.className).toContain('*:max-w-full')
    expect(wrapper?.className).toContain('overflow-hidden')
    expect(wrapper?.className).toContain('text-ellipsis')
    expect(wrapper?.className).toContain('whitespace-nowrap')
  })
})
