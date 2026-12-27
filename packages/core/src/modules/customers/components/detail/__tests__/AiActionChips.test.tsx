/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { AiActionChips } from '../AiActionChips'
import { AI_TIMELINE_ACTIONS_BY_TYPE, resolveAiActions } from '../aiActionCatalog'

describe('AiActionChips', () => {
  it('renders each action chip through the shared Button primitive (no raw <button>)', async () => {
    const expectedActions = resolveAiActions('meeting', AI_TIMELINE_ACTIONS_BY_TYPE)
    expect(expectedActions.length).toBeGreaterThan(0)

    await act(async () => {
      renderWithProviders(<AiActionChips activityType="meeting" />)
    })

    const chipButtons = screen
      .getAllByRole('button')
      .filter((node) => node.getAttribute('data-slot') === 'button')
    expect(chipButtons.length).toBe(expectedActions.length)
  })

  it('wraps the chip row so narrow timelines do not overflow the viewport (#9013)', async () => {
    await act(async () => {
      renderWithProviders(<AiActionChips activityType="call" />)
    })

    const row = screen.getByText('AI:').parentElement
    expect(row).not.toBeNull()
    expect(row!.className.split(/\s+/)).toEqual(expect.arrayContaining(['flex', 'flex-wrap']))
  })

  it('offers only the Reply placeholder on email rows', async () => {
    await act(async () => {
      renderWithProviders(<AiActionChips activityType="email" chipSize="sm" />)
    })

    const chipButtons = screen
      .getAllByRole('button')
      .filter((node) => node.getAttribute('data-slot') === 'button')
    expect(chipButtons.map((node) => node.textContent)).toEqual(['Reply'])
    expect(screen.queryByRole('button', { name: 'Summarize' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Show email' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sentiment' })).toBeNull()
  })

  it('renders sm chips at the standard small button height and compact chips with scale tokens only', async () => {
    await act(async () => {
      renderWithProviders(
        <>
          <AiActionChips activityType="email" chipSize="sm" />
          <AiActionChips activityType="note" />
        </>,
      )
    })

    const reply = screen.getByRole('button', { name: 'Reply' })
    expect(reply).toHaveClass('h-8')
    expect(reply).not.toHaveClass('h-auto')

    const compact = screen.getByRole('button', { name: 'Expand' })
    expect(compact).toHaveClass('h-auto', 'rounded-sm', 'text-overline')
    for (const node of [reply, compact, ...screen.getAllByText('AI:')]) {
      expect(node.className).not.toMatch(/(?:^|\s)(?:text|rounded|p[xytrbl]?)-\[/)
    }
  })

  it('renders the leading slot between the AI prefix and the chips', async () => {
    await act(async () => {
      renderWithProviders(
        <AiActionChips activityType="email" chipSize="sm" leading={<span data-testid="leading-slot" />} />,
      )
    })

    const row = screen.getByText('AI:').parentElement
    const children = Array.from(row!.children)
    expect(children.indexOf(screen.getByTestId('leading-slot'))).toBe(1)
    expect(children.indexOf(screen.getByRole('button', { name: 'Reply' }))).toBe(2)
  })
})
