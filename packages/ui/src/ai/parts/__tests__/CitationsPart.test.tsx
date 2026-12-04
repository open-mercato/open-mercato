/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CitationsPart } from '../CitationsPart'
import { registerCitationResolver, resetCitationResolversForTests } from '../../citations/registry'
import { defaultAiUiPartRegistry } from '../../ui-part-registry'

const dict = {
  'ui.ai.citations.title': 'Sources',
  'ui.ai.citations.showMore': 'Show more',
  'ui.ai.citations.showLess': 'Show less',
  'ui.ai.citations.openSource': 'Open source: {title} (opens in a new tab)',
  'ui.ai.citations.recordsRead': 'Records read ({count})',
  'ui.ai.citations.showMoreCount': 'Show more ({count})',
  'ui.ai.citations.showLessSources': 'Show fewer sources',
  'ui.ai.citations.andMore': 'and {count} more',
}

function records(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'record',
    ref: `${prefix}:${index + 1}`,
    label: `${prefix} ${index + 1}`,
  }))
}

function renderPart(payload: unknown) {
  return renderWithProviders(<CitationsPart componentId="ai_assistant:citations" payload={payload} />, { dict })
}

afterEach(() => {
  resetCitationResolversForTests()
})

describe('CitationsPart', () => {
  it('is registered in the default UI-part registry', () => {
    expect(defaultAiUiPartRegistry.resolve('ai_assistant:citations')).toBe(CitationsPart)
  })

  it('renders a numbered list with the default title and label/ref fallbacks', () => {
    renderPart({
      citations: [
        { kind: 'unknown', ref: 'doc-1', label: 'Doc one' },
        { kind: 'unknown', ref: 'doc-2', locator: 'p. 4' },
      ],
    })
    const region = screen.getByRole('region', { name: 'Sources' })
    const items = within(region).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('[1]')
    expect(items[0]).toHaveTextContent('Doc one')
    expect(items[1]).toHaveTextContent('doc-2')
    expect(items[1]).toHaveTextContent('p. 4')
  })

  it('uses the payload title when provided', () => {
    renderPart({ citations: [{ kind: 'kb', ref: 'a' }], title: 'Policies' })
    expect(screen.getByRole('region', { name: 'Policies' })).toBeInTheDocument()
  })

  it('renders nothing for an empty or invalid payload', () => {
    const { container } = renderPart({ citations: [{ kind: 'kb' }] })
    expect(container).toBeEmptyDOMElement()
  })

  it('opens external links in a new tab with noopener noreferrer and an accessible label', () => {
    renderPart({ citations: [{ kind: 'web', ref: 'r', label: 'Example', href: 'https://example.com/docs' }] })
    const link = screen.getByRole('link', { name: 'Open source: Example (opens in a new tab)' })
    expect(link).toHaveAttribute('href', 'https://example.com/docs')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('renders same-origin links in-app without target', () => {
    renderPart({ citations: [{ kind: 'record', ref: 'r', label: 'Person', href: '/backend/customers/people/1' }] })
    const link = screen.getByRole('link', { name: 'Person' })
    expect(link).toHaveAttribute('href', '/backend/customers/people/1')
    expect(link).not.toHaveAttribute('target')
  })

  it('does not render a link for an unsafe href', () => {
    renderPart({ citations: [{ kind: 'web', ref: 'r', label: 'Bad', href: 'javascript:alert(1)' }] })
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('Bad')).toBeInTheDocument()
  })

  it('applies a registered resolver and falls back when it throws', async () => {
    registerCitationResolver('kb', async (citation) => ({ title: `KB ${citation.ref}`, href: `/kb/${citation.ref}` }))
    registerCitationResolver('broken', () => {
      throw new Error('boom')
    })
    renderPart({
      citations: [
        { kind: 'kb', ref: 'refund' },
        { kind: 'broken', ref: 'b', label: 'Broken label' },
      ],
    })
    await waitFor(() => expect(screen.getByRole('link', { name: 'KB refund' })).toHaveAttribute('href', '/kb/refund'))
    expect(screen.getByText('Broken label')).toBeInTheDocument()
  })

  it('clamps the quote and toggles it with an expand control', () => {
    renderPart({ citations: [{ kind: 'kb', ref: 'r', quote: 'Refunds are issued within 14 days.' }] })
    const quote = screen.getByText('Refunds are issued within 14 days.')
    expect(quote.tagName).toBe('BLOCKQUOTE')
    expect(quote).toHaveClass('line-clamp-3')
    const toggle = screen.getByRole('button', { name: 'Show more' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(quote).not.toHaveClass('line-clamp-3')
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true')
  })

  describe('two-level turn payload', () => {
    it('shows the first 5 sources and toggles the rest with Show more / Show less', () => {
      renderPart({ citations: records('Deal', 7), read: [] })
      const region = screen.getByRole('region', { name: 'Sources' })
      expect(within(region).getAllByRole('listitem')).toHaveLength(5)
      expect(screen.queryByText('Deal 6')).toBeNull()
      const toggle = screen.getByRole('button', { name: 'Show more (2)' })
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      const list = document.getElementById(toggle.getAttribute('aria-controls') ?? '')
      expect(list?.tagName).toBe('OL')
      fireEvent.click(toggle)
      const items = within(region).getAllByRole('listitem')
      expect(items).toHaveLength(7)
      expect(items[6]).toHaveTextContent('[7]')
      expect(items[6]).toHaveTextContent('Deal 7')
      const collapse = screen.getByRole('button', { name: 'Show fewer sources' })
      expect(collapse).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(collapse)
      expect(within(region).getAllByRole('listitem')).toHaveLength(5)
    })

    it('does not render a Show more control for 5 or fewer sources', () => {
      renderPart({ citations: records('Deal', 5), read: [] })
      expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull()
    })

    it('renders Records read collapsed with unnumbered bullets and the total count', () => {
      renderPart({ citations: records('Deal', 2), read: records('Person', 3) })
      const toggle = screen.getByRole('button', { name: 'Records read (3)' })
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      const regionId = toggle.getAttribute('aria-controls') ?? ''
      const panel = document.getElementById(regionId)
      expect(panel).not.toBeNull()
      expect(panel).not.toBeVisible()
      expect(screen.queryByText('Person 1')).not.toBeVisible()
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(panel).toBeVisible()
      const list = within(panel as HTMLElement).getByRole('list')
      expect(list.tagName).toBe('UL')
      const items = within(list).getAllByRole('listitem')
      expect(items).toHaveLength(3)
      expect(items[0]).toHaveTextContent('Person 1')
      expect(items[0]).not.toHaveTextContent('[1]')
    })

    it('uses readTotal for the count and shows an "and K more" line', () => {
      renderPart({ citations: [], read: records('Person', 2), readTotal: 9 })
      fireEvent.click(screen.getByRole('button', { name: 'Records read (9)' }))
      expect(screen.getByText('and 7 more')).toBeVisible()
    })

    it('omits the Sources heading when nothing was declared (fallback)', () => {
      renderPart({ citations: [], read: records('Person', 1) })
      expect(screen.queryByText('Sources')).toBeNull()
      expect(screen.queryByRole('region', { name: 'Sources' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Records read (1)' })).toBeInTheDocument()
    })

    it('renders nothing when both lists are empty', () => {
      const { container } = renderPart({ citations: [], read: [] })
      expect(container).toBeEmptyDOMElement()
    })

    it('activates Show more and Records read from the keyboard', async () => {
      const user = userEvent.setup()
      renderPart({ citations: records('Deal', 6), read: records('Person', 1) })
      const showMore = screen.getByRole('button', { name: 'Show more (1)' })
      const disclosure = screen.getByRole('button', { name: 'Records read (1)' })
      await user.tab()
      expect(showMore).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(screen.getByRole('button', { name: 'Show fewer sources' })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText('Deal 6')).toBeInTheDocument()
      await user.tab()
      expect(disclosure).toHaveFocus()
      await user.keyboard(' ')
      expect(disclosure).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText('Person 1')).toBeVisible()
    })
  })

  describe('legacy payload (no read field)', () => {
    it('renders every entry under Sources and applies the 5 rule', () => {
      renderPart({ citations: records('Doc', 6) })
      const region = screen.getByRole('region', { name: 'Sources' })
      expect(within(region).getAllByRole('listitem')).toHaveLength(5)
      expect(screen.queryByRole('button', { name: /Records read/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Show more (1)' }))
      expect(within(region).getAllByRole('listitem')).toHaveLength(6)
    })
  })
})
