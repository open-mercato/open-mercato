/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CollapsibleSection, SectionHeader } from '../SectionHeader'

const plDict = {
  'ui.sectionHeader.collapse': 'Zwiń sekcję {title}',
  'ui.sectionHeader.expand': 'Rozwiń sekcję {title}',
}

describe('CollapsibleSection', () => {
  it('translates the toggle aria-label for the active locale', () => {
    renderWithProviders(
      <CollapsibleSection title="Skrzynka">
        <p>Treść</p>
      </CollapsibleSection>,
      { locale: 'pl', dict: plDict },
    )

    expect(screen.getByRole('button', { name: 'Zwiń sekcję Skrzynka' })).toBeTruthy()
  })

  it('switches to the expand key once collapsed', () => {
    renderWithProviders(
      <CollapsibleSection title="Skrzynka">
        <p>Treść</p>
      </CollapsibleSection>,
      { locale: 'pl', dict: plDict },
    )

    fireEvent.click(screen.getByRole('button', { name: 'Zwiń sekcję Skrzynka' }))

    expect(screen.getByRole('button', { name: 'Rozwiń sekcję Skrzynka' })).toBeTruthy()
  })

  it('falls back to English when the locale has no translation', () => {
    renderWithProviders(
      <CollapsibleSection title="Billing details">
        <p>Content</p>
      </CollapsibleSection>,
      { locale: 'en', dict: {} },
    )

    expect(screen.getByRole('button', { name: 'Collapse Billing details section' })).toBeTruthy()
  })

  it('renders outside an I18nProvider using the English fallback', () => {
    render(
      <CollapsibleSection title="Billing details">
        <p>Content</p>
      </CollapsibleSection>,
    )

    expect(screen.getByRole('button', { name: 'Collapse Billing details section' })).toBeTruthy()
  })

  it('applies titleClassName and lets the header row shrink so truncation works', () => {
    renderWithProviders(
      <CollapsibleSection title="a-fairly-long-identifier@example.com" titleClassName="truncate">
        <p>Content</p>
      </CollapsibleSection>,
      { locale: 'en', dict: {} },
    )

    const heading = screen.getByRole('heading', { level: 3 })
    expect(heading.className).toContain('truncate')
    expect(heading.className).toContain('min-w-0')
    expect(heading.className).toContain('text-sm')
    expect(screen.getByRole('button').className).toContain('min-w-0')
  })

  it('keeps the header row unconstrained when no titleClassName is supplied', () => {
    renderWithProviders(
      <CollapsibleSection title="Billing details">
        <p>Content</p>
      </CollapsibleSection>,
      { locale: 'en', dict: {} },
    )

    expect(screen.getByRole('heading', { level: 3 }).className).not.toContain('min-w-0')
    expect(screen.getByRole('button').className).not.toContain('min-w-0')
  })

  // #8382: a narrow viewport must not force horizontal page scroll — the header row and
  // its action group need to wrap instead of overflowing. jsdom has no layout engine, so
  // this only pins the classes that make wrapping possible.
  it('allows the header row and action group to wrap at narrow widths', () => {
    renderWithProviders(
      <CollapsibleSection title="Related documents" action={<button type="button">Link existing</button>}>
        <p>Content</p>
      </CollapsibleSection>,
      { locale: 'en', dict: {} },
    )

    const actionGroup = screen.getByRole('button', { name: 'Link existing' }).parentElement as HTMLElement
    expect(actionGroup.className).toContain('flex-wrap')

    const headerRow = actionGroup.parentElement as HTMLElement
    expect(headerRow.className).toContain('flex-wrap')
  })
})

describe('SectionHeader', () => {
  it('applies titleClassName to the title element', () => {
    renderWithProviders(<SectionHeader title="a-fairly-long-identifier@example.com" titleClassName="truncate" />, {
      locale: 'en',
      dict: {},
    })

    const heading = screen.getByRole('heading', { level: 3 })
    expect(heading.className).toContain('truncate')
    expect(heading.className).toContain('min-w-0')
  })

  it('keeps the title unconstrained when no titleClassName is supplied', () => {
    renderWithProviders(<SectionHeader title="Billing details" />, { locale: 'en', dict: {} })

    expect(screen.getByRole('heading', { level: 3 }).className).not.toContain('min-w-0')
  })

  // #8382: see the matching CollapsibleSection test above for the failure this guards.
  it('allows the header row and action group to wrap at narrow widths', () => {
    renderWithProviders(
      <SectionHeader title="Related documents" action={<button type="button">Link existing</button>} />,
      { locale: 'en', dict: {} },
    )

    const actionGroup = screen.getByRole('button', { name: 'Link existing' }).parentElement as HTMLElement
    expect(actionGroup.className).toContain('flex-wrap')

    const headerRow = actionGroup.parentElement as HTMLElement
    expect(headerRow.className).toContain('flex-wrap')
  })
})

describe('section help', () => {
  it('offers the help affordance beside a plain section title', () => {
    renderWithProviders(<SectionHeader title="Referrals" help={{ title: 'Referrals', body: 'One code per customer.' }} />)

    fireEvent.click(screen.getByRole('button', { name: 'What is this?: Referrals' }))

    expect(screen.getByText('One code per customer.')).toBeTruthy()
  })

  it('keeps the help button out of the collapse toggle', () => {
    renderWithProviders(
      <CollapsibleSection title="Referrals" help={{ title: 'Referrals', body: 'One code per customer.' }}>
        <p>Body</p>
      </CollapsibleSection>,
    )

    // A button may not nest inside a button, and asking for help is not asking to collapse:
    // opening the card must leave the section expanded.
    fireEvent.click(screen.getByRole('button', { name: 'What is this?: Referrals' }))

    expect(screen.getByText('One code per customer.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Collapse Referrals section' })).toBeTruthy()
  })

  it('renders no affordance when a section declares no help', () => {
    renderWithProviders(<SectionHeader title="Referrals" />)

    expect(screen.queryByRole('button', { name: /What is this\?/ })).toBeNull()
  })
})

// A header with a long title or several actions used to stay on one line and
// push its actions past the card edge, which made the page scroll sideways at
// 320 CSS px (the related-documents section on a person record: 158 px).
describe('section header layout at narrow widths', () => {
  const classesOf = (element: Element | null) => (element?.className ?? '').split(/\s+/)

  it('lets SectionHeader wrap its actions under the title', () => {
    const { container } = render(
      <SectionHeader
        title="Related documents"
        count={0}
        action={<><button type="button">Link existing</button><button type="button">New from template</button></>}
      />,
    )
    const row = container.firstElementChild
    const actions = row?.lastElementChild ?? null

    expect(classesOf(row)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'justify-between']))
    expect(classesOf(actions)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'min-w-0']))
    expect(actions?.querySelectorAll('button')).toHaveLength(2)
  })

  it('lets CollapsibleSection wrap its actions under the toggle', () => {
    const { container } = render(
      <CollapsibleSection title="Notes" action={<button type="button">Add note</button>}>
        <p>Content</p>
      </CollapsibleSection>,
    )
    const row = container.firstElementChild?.firstElementChild ?? null
    const actions = row?.lastElementChild ?? null

    expect(classesOf(row)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'justify-between']))
    expect(classesOf(actions)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'min-w-0']))
  })
})
