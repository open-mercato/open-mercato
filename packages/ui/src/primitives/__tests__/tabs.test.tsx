import * as React from 'react'
import { act, render, fireEvent } from '@testing-library/react'
import { Tabs, TabsContent, TabsContext, TabsList, TabsTrigger } from '../tabs'

describe('Tabs context provider', () => {
  it('keeps a stable context value reference across unrelated parent re-renders', () => {
    const captured: unknown[] = []

    function Capture() {
      captured.push(React.useContext(TabsContext))
      return null
    }

    let bump: () => void = () => {}

    function Host() {
      const [n, setN] = React.useState(0)
      bump = () => setN((prev) => prev + 1)
      return (
        <Tabs defaultValue="a">
          <span data-testid="unrelated">{n}</span>
          <Capture />
          <TabsList>
            <TabsTrigger value="a">A</TabsTrigger>
            <TabsTrigger value="b">B</TabsTrigger>
          </TabsList>
          <TabsContent value="a">A content</TabsContent>
        </Tabs>
      )
    }

    render(<Host />)
    const initial = captured[captured.length - 1]

    act(() => {
      bump()
    })
    act(() => {
      bump()
    })

    const afterUnrelated = captured[captured.length - 1]
    expect(afterUnrelated).toBe(initial)
  })

  it('produces a new context value reference when the selected tab changes', () => {
    const captured: unknown[] = []

    function Capture() {
      captured.push(React.useContext(TabsContext))
      return null
    }

    const { getByRole } = render(
      <Tabs defaultValue="a">
        <Capture />
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
        <TabsContent value="a">A content</TabsContent>
        <TabsContent value="b">B content</TabsContent>
      </Tabs>,
    )

    const before = captured[captured.length - 1]
    fireEvent.click(getByRole('tab', { name: 'B' }))
    const after = captured[captured.length - 1]

    expect(after).not.toBe(before)
  })
})

describe('Tabs Phase B.5 — variant + orientation + leading + count', () => {
  it('defaults to variant="pill" + orientation="horizontal" (backward compat)', () => {
    const { container } = render(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
        </TabsList>
        <TabsContent value="a">Content</TabsContent>
      </Tabs>,
    )
    const root = container.querySelector('[data-slot="tabs"]') as HTMLElement
    expect(root.getAttribute('data-variant')).toBe('pill')
    expect(root.getAttribute('data-orientation')).toBe('horizontal')
    const list = container.querySelector('[data-slot="tabs-list"]') as HTMLElement
    expect(list.className).toContain('bg-muted')
    expect(list.className).toContain('rounded-lg')
    expect(list.getAttribute('aria-orientation')).toBe('horizontal')
  })

  it('switches to underline strip when variant="underline"', () => {
    const { container } = render(
      <Tabs defaultValue="a" variant="underline">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    const list = container.querySelector('[data-slot="tabs-list"]') as HTMLElement
    expect(list.className).toContain('border-b')
    expect(list.className).not.toContain('bg-muted')
    const active = container.querySelector('[data-state="active"]') as HTMLElement
    expect(active.getAttribute('data-variant')).toBe('underline')
    expect(active.className).toContain('border-accent-indigo')
    expect(active.className).toContain('font-semibold')
  })

  it('vertical orientation renders list as a column', () => {
    const { container } = render(
      <Tabs defaultValue="a" orientation="vertical">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    const root = container.querySelector('[data-slot="tabs"]') as HTMLElement
    expect(root.getAttribute('data-orientation')).toBe('vertical')
    expect(root.className).toContain('flex')
    expect(root.className).toContain('gap-4')
    const list = container.querySelector('[data-slot="tabs-list"]') as HTMLElement
    expect(list.className).toContain('flex-col')
    expect(list.getAttribute('aria-orientation')).toBe('vertical')
  })

  it('vertical underline switches to right-side border + bg-muted on active item', () => {
    const { container } = render(
      <Tabs defaultValue="a" variant="underline" orientation="vertical">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    const list = container.querySelector('[data-slot="tabs-list"]') as HTMLElement
    expect(list.className).toContain('border-r')
    const active = container.querySelector('[data-state="active"]') as HTMLElement
    expect(active.className).toContain('bg-muted/40')
    expect(active.className).toContain('text-foreground')
  })

  it('renders the leading icon slot when provided (both variants)', () => {
    const Icon = () => <svg data-testid="lead" />
    const { container, rerender } = render(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a" leading={<Icon />}>A</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    expect(container.querySelector('[data-slot="tabs-trigger-leading"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="lead"]')).not.toBeNull()

    rerender(
      <Tabs defaultValue="a" variant="underline">
        <TabsList>
          <TabsTrigger value="a" leading={<Icon />}>A</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    expect(container.querySelector('[data-slot="tabs-trigger-leading"]')).not.toBeNull()
  })

  it('renders the count slot on selected trigger with accent-indigo tone', () => {
    const { container } = render(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a" count={5}>Active</TabsTrigger>
          <TabsTrigger value="b" count={3}>Inactive</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    const counts = Array.from(
      container.querySelectorAll('[data-slot="tabs-trigger-count"]'),
    ) as HTMLElement[]
    expect(counts.length).toBe(2)
    // The first (selected) trigger's count uses accent-indigo tone.
    expect(counts[0].className).toContain('bg-accent-indigo/10')
    expect(counts[0].className).toContain('text-accent-indigo')
    // The second (inactive) trigger's count uses the muted variant.
    expect(counts[1].className).toContain('text-muted-foreground')
    expect(counts[0].textContent).toBe('5')
    expect(counts[1].textContent).toBe('3')
  })

  it('count=0 still renders (typeof check is `!== undefined`)', () => {
    const { container } = render(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a" count={0}>Empty</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    const count = container.querySelector('[data-slot="tabs-trigger-count"]') as HTMLElement
    expect(count).not.toBeNull()
    expect(count.textContent).toBe('0')
  })

  it('omits the count slot entirely when prop is undefined', () => {
    const { container } = render(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">No count</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    expect(container.querySelector('[data-slot="tabs-trigger-count"]')).toBeNull()
  })
})


describe('Tabs source menus and keyboard access', () => {
  it.each(['card', 'list'] as const)('%s uses vertical arrow keys, skips disabled tabs, and connects its panel', (variant) => {
    const { getByRole } = render(<Tabs defaultValue="a" variant={variant} orientation="vertical">
      <TabsList aria-label="Sections">
        <TabsTrigger value="a">Alpha</TabsTrigger>
        <TabsTrigger value="b" disabled>Beta</TabsTrigger>
        <TabsTrigger value="c">Gamma</TabsTrigger>
      </TabsList>
      <TabsContent value="a">Alpha panel</TabsContent>
      <TabsContent value="c">Gamma panel</TabsContent>
    </Tabs>)
    const alpha = getByRole('tab', { name: 'Alpha' })
    const gamma = getByRole('tab', { name: 'Gamma' })
    alpha.focus()
    fireEvent.keyDown(alpha, { key: 'ArrowDown' })
    expect(gamma).toHaveFocus()
    expect(gamma).toHaveAttribute('aria-selected', 'true')
    expect(alpha).toHaveAttribute('tabindex', '-1')
    expect(getByRole('tabpanel')).toHaveAttribute('id', gamma.getAttribute('aria-controls'))
    expect(getByRole('tabpanel')).toHaveAttribute('aria-labelledby', gamma.id)
    fireEvent.keyDown(gamma, { key: 'Home' })
    expect(alpha).toHaveFocus()
    expect(alpha).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(alpha, { key: 'End' })
    expect(gamma).toHaveFocus()
  })

  it('gives repeated tab values unique panel relationships in separate tab groups', () => {
    const { getAllByRole } = render(<>{[1, 2].map(key => <Tabs key={key} defaultValue="same value">
      <TabsList><TabsTrigger value="same value">Shared</TabsTrigger></TabsList>
      <TabsContent value="same value">Content</TabsContent>
    </Tabs>)}</>)
    const tabs = getAllByRole('tab')
    expect(tabs[0].id).not.toBe(tabs[1].id)
    expect(tabs.every(tab => document.getElementById(tab.getAttribute('aria-controls') ?? '') !== null)).toBe(true)
  })
})
<<<<<<< HEAD
=======

// A tab's `aria-controls` must reference an element that exists. Pages that
// use the tab strip as a section switcher and render the content themselves
// have no `TabsContent`, so the selected tab used to point at a missing id.
describe('Tabs panel relationship', () => {
  const VARIANTS = ['pill', 'underline', 'card', 'list'] as const

  it.each(VARIANTS)('%s leaves aria-controls off when the page renders the content itself', (variant) => {
    const { getByRole, queryByRole } = render(
      <Tabs defaultValue="a" variant={variant}>
        <TabsList aria-label="Sections">
          <TabsTrigger value="a">Alpha</TabsTrigger>
          <TabsTrigger value="b">Beta</TabsTrigger>
        </TabsList>
        <div>Content rendered by the page</div>
      </Tabs>,
    )

    expect(queryByRole('tabpanel')).toBeNull()
    expect(getByRole('tab', { name: 'Alpha' })).toHaveAttribute('aria-selected', 'true')
    expect(getByRole('tab', { name: 'Alpha' })).not.toHaveAttribute('aria-controls')
  })

  it.each(VARIANTS)('%s points the selected tab at its rendered panel', (variant) => {
    const { getByRole } = render(
      <Tabs defaultValue="a" variant={variant}>
        <TabsList aria-label="Sections">
          <TabsTrigger value="a">Alpha</TabsTrigger>
          <TabsTrigger value="b">Beta</TabsTrigger>
        </TabsList>
        <TabsContent value="a">Alpha panel</TabsContent>
        <TabsContent value="b">Beta panel</TabsContent>
      </Tabs>,
    )

    expect(getByRole('tab', { name: 'Alpha' })).toHaveAttribute('aria-controls', getByRole('tabpanel').id)
    expect(getByRole('tab', { name: 'Beta' })).not.toHaveAttribute('aria-controls')
  })

  it('follows the selection when only some tabs have a panel', () => {
    const { getByRole, queryByRole } = render(
      <Tabs defaultValue="a">
        <TabsList aria-label="Sections">
          <TabsTrigger value="a">Alpha</TabsTrigger>
          <TabsTrigger value="b">Beta</TabsTrigger>
        </TabsList>
        <TabsContent value="a">Alpha panel</TabsContent>
      </Tabs>,
    )
    const alpha = getByRole('tab', { name: 'Alpha' })
    const beta = getByRole('tab', { name: 'Beta' })

    fireEvent.click(beta)
    expect(queryByRole('tabpanel')).toBeNull()
    expect(beta).not.toHaveAttribute('aria-controls')
    expect(alpha).not.toHaveAttribute('aria-controls')

    fireEvent.click(alpha)
    expect(alpha).toHaveAttribute('aria-controls', getByRole('tabpanel').id)
  })
})

// Tab parts used to destructure a fixed prop list and drop everything else,
// so `data-testid`, `title` or handlers passed by a page never reached the DOM.
describe('Tabs forward remaining HTML props', () => {
  const VARIANTS = ['pill', 'underline', 'card', 'list'] as const

  it.each(VARIANTS)('%s passes data-* and title to the tablist, trigger and panel', (variant) => {
    const { getByTestId } = render(
      <Tabs defaultValue="a" variant={variant}>
        <TabsList data-testid="strip" title="Sections">
          <TabsTrigger value="a" data-testid="tab-a" title="Alpha tab">Alpha</TabsTrigger>
        </TabsList>
        <TabsContent value="a" data-testid="panel-a" title="Alpha panel">Alpha content</TabsContent>
      </Tabs>,
    )

    expect(getByTestId('strip')).toHaveAttribute('role', 'tablist')
    expect(getByTestId('strip')).toHaveAttribute('title', 'Sections')
    expect(getByTestId('tab-a')).toHaveAttribute('role', 'tab')
    expect(getByTestId('tab-a')).toHaveAttribute('title', 'Alpha tab')
    expect(getByTestId('panel-a')).toHaveAttribute('role', 'tabpanel')
    expect(getByTestId('panel-a')).toHaveAttribute('title', 'Alpha panel')
  })

  it.each(VARIANTS)('%s keeps its own role, id and tab wiring over passed attributes', (variant) => {
    const override = { role: 'presentation', id: 'custom-id', tabIndex: 5, 'aria-selected': false } as Record<string, unknown>
    const { getByRole } = render(
      <Tabs defaultValue="a" variant={variant}>
        <TabsList aria-label="Sections" {...override}>
          <TabsTrigger value="a" {...override}>Alpha</TabsTrigger>
        </TabsList>
        <TabsContent value="a" {...override}>Alpha content</TabsContent>
      </Tabs>,
    )

    const tab = getByRole('tab', { name: 'Alpha' })
    const panel = getByRole('tabpanel')
    expect(getByRole('tablist')).toBeInTheDocument()
    expect(tab.id).not.toBe('custom-id')
    expect(tab).toHaveAttribute('aria-selected', 'true')
    expect(tab).toHaveAttribute('tabindex', '0')
    expect(tab).toHaveAttribute('aria-controls', panel.id)
    expect(panel.id).not.toBe('custom-id')
    expect(panel).toHaveAttribute('aria-labelledby', tab.id)
    expect(panel).toHaveAttribute('tabindex', '0')
  })

  it('runs passed onClick and onKeyDown before the built-in behaviour', () => {
    const onClick = jest.fn()
    const onKeyDown = jest.fn()
    const { getByRole } = render(
      <Tabs defaultValue="a">
        <TabsList aria-label="Sections" onKeyDown={onKeyDown}>
          <TabsTrigger value="a">Alpha</TabsTrigger>
          <TabsTrigger value="b" onClick={onClick}>Beta</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    const alpha = getByRole('tab', { name: 'Alpha' })
    const beta = getByRole('tab', { name: 'Beta' })

    fireEvent.click(beta)
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(beta).toHaveAttribute('aria-selected', 'true')

    beta.focus()
    fireEvent.keyDown(beta, { key: 'ArrowLeft' })
    expect(onKeyDown).toHaveBeenCalledTimes(1)
    expect(alpha).toHaveFocus()
    expect(alpha).toHaveAttribute('aria-selected', 'true')
  })

  it('lets a passed handler skip the built-in behaviour with preventDefault', () => {
    const { getByRole } = render(
      <Tabs defaultValue="a">
        <TabsList aria-label="Sections" onKeyDown={(event) => event.preventDefault()}>
          <TabsTrigger value="a">Alpha</TabsTrigger>
          <TabsTrigger value="b" onClick={(event) => event.preventDefault()}>Beta</TabsTrigger>
        </TabsList>
      </Tabs>,
    )
    const alpha = getByRole('tab', { name: 'Alpha' })
    const beta = getByRole('tab', { name: 'Beta' })

    fireEvent.click(beta)
    expect(alpha).toHaveAttribute('aria-selected', 'true')

    alpha.focus()
    fireEvent.keyDown(alpha, { key: 'ArrowRight' })
    expect(alpha).toHaveFocus()
    expect(alpha).toHaveAttribute('aria-selected', 'true')
  })
})
>>>>>>> 4a86c584b3 (fix(ui): consolidate 15 DataTable, CrudForm, CSP, accessibility, and frontend i18n fixes (#12793))
