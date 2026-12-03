/** @jest-environment jsdom */

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallbackOrParams?: unknown, params?: Record<string, unknown>) => {
    const template = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
    const values = (typeof fallbackOrParams === 'object' ? fallbackOrParams : params) as Record<string, unknown> | undefined
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(values?.[name] ?? ''))
  },
}))

import { fireEvent, render, screen } from '@testing-library/react'
import { QuoteViewTrackingNotice } from '../QuoteViewTrackingNotice'
import type { QuoteViewTrackerApi, QuoteViewTrackingBlock } from '../types'

function tracker(overrides: Partial<QuoteViewTrackerApi> = {}, block: Partial<QuoteViewTrackingBlock> = {}): QuoteViewTrackerApi {
  return {
    viewTracking: { mode: 'consent', controllerName: 'Acme', privacyPolicyUrl: 'https://acme.example/privacy', retentionDays: 90, objected: false, ...block },
    decision: 'none',
    linkInvalid: false,
    choiceNotSaved: false,
    busy: false,
    hasVisit: false,
    allow: jest.fn(),
    decline: jest.fn(),
    acknowledge: jest.fn(),
    object: jest.fn(async () => true),
    ...overrides,
  }
}

describe('QuoteViewTrackingNotice', () => {
  it('renders nothing when tracking is off', () => {
    const { container } = render(<QuoteViewTrackingNotice tracker={tracker({}, { mode: 'off' })} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows Allow and Don\'t allow with the same style and names the controller', () => {
    render(<QuoteViewTrackingNotice tracker={tracker()} />)
    expect(screen.getByText(/Acme collects view statistics/)).toBeInTheDocument()
    const allow = screen.getByRole('button', { name: 'Allow' })
    const deny = screen.getByRole('button', { name: "Don't allow" })
    expect(allow.className).toBe(deny.className)
  })

  it('opens the Details dialog with retention days and a no-referrer privacy link, and ignores Cmd+Enter before a decision', () => {
    const api = tracker()
    render(<QuoteViewTrackingNotice tracker={api} />)
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByText(/kept for 90 days/)).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Privacy policy of Acme' })
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer')
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', metaKey: true })
    expect(api.allow).not.toHaveBeenCalled()
    expect(api.object).not.toHaveBeenCalled()
  })

  it('runs Stop recording with Cmd+Enter in the post-decision dialog', () => {
    const api = tracker({ decision: 'allowed' })
    render(<QuoteViewTrackingNotice tracker={api} />)
    expect(screen.getByText('View statistics: on')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.getByRole('button', { name: 'Stop recording' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ctrlKey: true })
    expect(api.object).toHaveBeenCalledTimes(1)
  })

  it('shows the off status when recording stopped after Allow and still offers Stop recording', () => {
    render(<QuoteViewTrackingNotice tracker={tracker({ decision: 'allowed', recordingStopped: true })} />)
    expect(screen.getByText('View statistics: off')).toBeInTheDocument()
    expect(screen.queryByText('View statistics: on')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.getByRole('button', { name: 'Stop recording' })).toBeInTheDocument()
  })

  it('shows the off status when recording stopped after OK in notice mode', () => {
    render(<QuoteViewTrackingNotice tracker={tracker({ decision: 'acknowledged', recordingStopped: true }, { mode: 'notice' })} />)
    expect(screen.getByText('View statistics: off')).toBeInTheDocument()
  })

  it('offers no re-enable action after an objection', () => {
    render(<QuoteViewTrackingNotice tracker={tracker({}, { objected: true, mode: 'notice' })} />)
    expect(screen.getByText('View statistics: off')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(screen.getByText(/Ask Acme if you want visits/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull()
  })

  it('shows the retry message when the choice was not saved', () => {
    render(<QuoteViewTrackingNotice tracker={tracker({ choiceNotSaved: true }, { mode: 'notice' })} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Your choice may not have been saved')
  })
})
