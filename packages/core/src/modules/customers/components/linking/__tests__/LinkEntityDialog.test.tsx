/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  LinkEntityDialog,
  type LinkEntityAdapter,
  type LinkEntityOption,
} from '../LinkEntityDialog'

function buildAdapter(
  overrides: Partial<LinkEntityAdapter> = {},
  options: LinkEntityOption[] = [
    { id: 'a', label: 'Acme Corp', subtitle: 'acme.com' },
    { id: 'b', label: 'Globex', subtitle: 'globex.com' },
    { id: 'c', label: 'Initech', subtitle: null },
  ],
): LinkEntityAdapter {
  return {
    kind: 'company',
    dialogTitle: 'Link company',
    dialogSubtitle: 'Link an existing company to this record',
    sectionLabel: 'MATCHING COMPANIES',
    searchPlaceholder: 'Search…',
    searchEmptyHint: 'No results.',
    selectedEmptyHint: 'None selected.',
    confirmButtonLabel: 'Link company',
    searchPage: jest.fn(async () => ({ items: options, totalPages: 1, total: options.length })),
    fetchByIds: jest.fn(async (ids: string[]) =>
      ids.map((id) => options.find((option) => option.id === id) ?? { id, label: id }),
    ),
    ...overrides,
  }
}

function getSearchResultRow(label: string): HTMLElement {
  const row = screen
    .getAllByText(label)
    .map((element) => element.closest('[role="button"]'))
    .find((button): button is HTMLElement => button instanceof HTMLElement && button.getAttribute('aria-pressed') !== null)
  if (!row) {
    throw new Error(`Unable to find search result row for ${label}`)
  }
  return row
}

describe('LinkEntityDialog', () => {
  it.each(['Escape', 'Cancel'])('returns focus to an external controlled launcher after %s', async (action) => {
    function ControlledDialog() {
      const [open, setOpen] = React.useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open controlled link dialog</button>
          <LinkEntityDialog
            open={open}
            onOpenChange={setOpen}
            adapter={buildAdapter()}
            initialSelectedIds={[]}
            onConfirm={async () => undefined}
          />
        </>
      )
    }

    renderWithProviders(<ControlledDialog />)
    const launcher = screen.getByRole('button', { name: 'Open controlled link dialog' })
    launcher.focus()
    fireEvent.click(launcher)
    const dialog = await screen.findByRole('dialog', { name: 'Link company' })
    expect(screen.getByRole('textbox', { name: 'Search…' })).toHaveFocus()

    if (action === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' })
    else fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(launcher).toHaveFocus())
  })

  it('preserves search and return focus for an explicit dialog trigger', async () => {
    function TriggeredDialog() {
      const [open, setOpen] = React.useState(false)
      return (
        <LinkEntityDialog
          open={open}
          onOpenChange={setOpen}
          trigger={<button type="button">Open triggered link dialog</button>}
          adapter={buildAdapter()}
          initialSelectedIds={[]}
          onConfirm={async () => undefined}
        />
      )
    }

    renderWithProviders(<TriggeredDialog />)
    const launcher = screen.getByRole('button', { name: 'Open triggered link dialog' })
    fireEvent.click(launcher)
    const dialog = await screen.findByRole('dialog', { name: 'Link company' })
    expect(screen.getByRole('textbox', { name: 'Search…' })).toHaveFocus()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(launcher).toHaveFocus())
  })

  it.each([1, 2])('reports pluralization failures without exposing locale input and preserves the fallback for %i selections', async (count) => {
    const reporter = jest.fn()
    const unregisterReporter = registerTelemetryErrorReporter(reporter)
    const pluralRules = jest.spyOn(Intl, 'PluralRules').mockImplementation(() => {
      throw new RangeError('private-locale-input')
    })

    try {
      renderWithProviders(
        <LinkEntityDialog
          open
          onOpenChange={() => undefined}
          adapter={buildAdapter()}
          initialSelectedIds={Array.from({ length: count }, (_, index) => `id-${index}`)}
          onConfirm={async () => undefined}
        />,
      )

      expect(await screen.findByText(`${count} ${count === 1 ? 'company' : 'companies'} selected`)).toBeInTheDocument()
      expect(reporter).toHaveBeenCalledWith(
        expect.objectContaining({ message: '[internal] Linking selection pluralization failed' }),
        {
          module: 'customers',
          code: 'customers.link_count_pluralization_failed',
          attributes: { failure: 'RangeError' },
        },
      )
      expect(JSON.stringify(reporter.mock.calls)).not.toContain('private-locale-input')
    } finally {
      pluralRules.mockRestore()
      unregisterReporter()
    }
  })

  it('renders dialog title and subtitle', async () => {
    const adapter = buildAdapter()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={async () => undefined}
      />,
    )
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Link company' })).toBeInTheDocument(),
    )
    expect(
      screen.getByText('Link an existing company to this record'),
    ).toBeInTheDocument()
  })

  it('shows a failed search and retries the same query without losing a selection', async () => {
    const selectedDeal = { id: 'selected', label: 'Selected deal' }
    const matchingDeal = { id: 'matching', label: 'Matching deal' }
    const searchPage = jest.fn(async (query: string) => ({
      items: query ? [matchingDeal] : [selectedDeal],
      totalPages: 1,
      total: 1,
    }))
    const adapter = buildAdapter({ kind: 'deal', confirmButtonLabel: 'Link deal', searchPage })
    const onConfirm = jest.fn(async () => undefined)
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={onConfirm}
      />,
    )

    await screen.findByText('Selected deal')
    fireEvent.click(getSearchResultRow('Selected deal'))
    searchPage.mockRejectedValueOnce(new Error('Network unavailable'))
    const input = screen.getByRole('textbox', { name: 'Search…' })
    fireEvent.change(input, { target: { value: 'matching' } })

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load search results.')
    expect(screen.queryByText('0 results')).not.toBeInTheDocument()
    expect(screen.queryByText('No results.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Matching deal')).toBeInTheDocument()
    expect(searchPage).toHaveBeenNthCalledWith(2, 'matching', 1, undefined)
    expect(searchPage).toHaveBeenNthCalledWith(3, 'matching', 1, undefined)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(input).toHaveValue('matching')
    fireEvent.click(screen.getByRole('button', { name: 'Link deal', exact: true }))
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ nextSelectedIds: ['selected'] }),
    ))
  })

  // Regression guard for #7495: the dialog host is `p-0` + `overflow-hidden`, so the
  // primitive's default bordered footer (`-mx-6`) would push the count and actions
  // past the clipped edges. The footer must keep its own inset instead.
  it('renders the footer without the primitive negative margins so its inset survives the p-0 host', async () => {
    const adapter = buildAdapter()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={async () => undefined}
      />,
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument())
    const footer = screen.getByRole('button', { name: 'Cancel' }).closest('[data-slot="dialog-footer"]')
    expect(footer).not.toBeNull()
    const classes = (footer as HTMLElement).className.split(/\s+/)
    expect(classes).toContain('px-6')
    expect(classes).not.toContain('-mx-6')
    expect(classes).not.toContain('border-input')
    expect(footer).not.toHaveAttribute('data-bordered')
    expect(classes).toContain('border-t')
  })

  // The panes only sit side by side from `lg`. A fixed height below that lets a full
  // results page collapse the stacked right pane to its padding.
  it('fixes the dialog height only for the side-by-side layout', async () => {
    const adapter = buildAdapter()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={async () => undefined}
      />,
    )
    const classes = (await screen.findByRole('dialog')).className.split(/\s+/)
    expect(classes).toContain('lg:h-160')
    expect(classes).not.toContain('sm:h-160')
  })

  // Inline width/maxWidth beat DialogContent's mobile full-width bottom sheet (`w-full`,
  // `inset-x-0`), leaving a 32px gap on the right at 375px (#9230).
  it('applies viewport-gutter width only from sm so mobile renders a full-width sheet', async () => {
    const adapter = buildAdapter()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={async () => undefined}
      />,
    )
    const dialog = await screen.findByRole('dialog')
    const classes = dialog.className.split(/\s+/)
    expect(classes).toContain('sm:max-w-xl')
    expect(classes).toContain('md:max-w-2xl')
    expect(classes).toContain('lg:max-w-4xl')
    expect(classes).not.toContain('sm:max-w-lg')
    expect(classes.some((cls) => /(?:^|:)(?:w|max-w)-\[/.test(cls))).toBe(false)
    expect(dialog.style.width).toBe('')
    expect(dialog.style.maxWidth).toBe('')
    expect(dialog.style.maxHeight).toBe('min(640px, calc(100vh - 4rem))')
  })

  it('toggles selection when a row is clicked and reports diff on save', async () => {
    const adapter = buildAdapter()
    const onConfirm = jest.fn(async () => undefined)
    const onOpenChange = jest.fn()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={onOpenChange}
        adapter={adapter}
        initialSelectedIds={['a']}
        onConfirm={onConfirm}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Globex')).toBeInTheDocument())

    await act(async () => {
      fireEvent.click(getSearchResultRow('Acme Corp'))
    })
    await act(async () => {
      fireEvent.click(getSearchResultRow('Globex'))
    })

    const saveButton = screen.getAllByRole('button', { name: /Link company/ }).find((b) => b.textContent?.includes('Link company'))!
    await act(async () => {
      fireEvent.click(saveButton)
    })

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    const call = onConfirm.mock.calls[0][0] as Parameters<typeof onConfirm>[0]
    expect(call.addedIds).toEqual(['b'])
    expect(call.removedIds).toEqual(['a'])
    expect(call.nextSelectedIds).toEqual(['b'])
  })

  it('allows selecting a different primary item when primarySupported is enabled', async () => {
    const adapter = buildAdapter()
    const onConfirm = jest.fn(async () => undefined)
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={['a']}
        initialPrimaryId="a"
        primarySupported
        onConfirm={onConfirm}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Globex')).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(getSearchResultRow('Globex'))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Set primary' }))
    })

    const saveButton = screen
      .getAllByRole('button', { name: /Link company/ })
      .find((b) => b.textContent?.includes('Link company'))!
    await act(async () => {
      fireEvent.click(saveButton)
    })

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    const call = onConfirm.mock.calls[0][0] as Parameters<typeof onConfirm>[0]
    expect(call.primaryId).toBe('b')
  })

  it('renders computed orphan warning message via fetchDetails adapter behavior', async () => {
    const adapter = buildAdapter({
      kind: 'deal',
      renderPreview: (option) => (
        <div data-testid="preview-card">
          <div>{option.label}</div>
          <div>This deal has no other linked entities.</div>
        </div>
      ),
    })
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={['a']}
        onConfirm={async () => undefined}
      />,
    )
    await waitFor(() => expect(getSearchResultRow('Acme Corp')).toBeInTheDocument())

    const selectedItemButton = screen
      .getAllByRole('button')
      .find((button) => button.getAttribute('aria-pressed') === null && button.textContent?.includes('Acme Corp'))
    expect(selectedItemButton).toBeDefined()

    await act(async () => {
      fireEvent.click(selectedItemButton!)
    })

    await waitFor(() =>
      expect(screen.getByText('This deal has no other linked entities.')).toBeInTheDocument(),
    )
  })

  it('opens the nested Add new renderer and auto-selects created option', async () => {
    type AddNewCtx = Parameters<NonNullable<LinkEntityAdapter['addNew']>['render']>[0]
    let latestCtx: AddNewCtx | null = null
    const adapter = buildAdapter({
      addNew: {
        title: 'Add new company',
        subtitle: 'Creates and auto-links',
        render: (ctx) => {
          latestCtx = ctx
          return <div data-testid="nested">Nested</div>
        },
      },
    })
    const onConfirm = jest.fn(async () => undefined)
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={onConfirm}
      />,
    )

    const cta = await screen.findByRole('button', { name: /Add new company/ })
    await act(async () => {
      fireEvent.click(cta)
    })

    await waitFor(() => expect(latestCtx).not.toBeNull())

    await act(async () => {
      latestCtx?.onCreated({ id: 'new-id', label: 'New Company', subtitle: null })
    })

    const saveButton = screen.getByRole('button', { name: /Link company/ })
    await act(async () => {
      fireEvent.click(saveButton)
    })

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    const call = onConfirm.mock.calls[0][0] as Parameters<typeof onConfirm>[0]
    expect(call.addedIds).toEqual(['new-id'])
  })

  it('disables save button when there are no changes', async () => {
    const adapter = buildAdapter()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={['a']}
        onConfirm={async () => undefined}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Acme Corp')).toBeInTheDocument())
    const saveButton = screen.getByRole('button', { name: /Link company/ })
    expect(saveButton).toBeDisabled()
  })

  it('propagates linkSettings from renderLinkSettings to onConfirm', async () => {
    const adapter = buildAdapter({
      kind: 'person',
      initialLinkSettings: { role: null, isPrimary: false },
      renderLinkSettings: (settings, onChange) => (
        <button
          type="button"
          onClick={() => onChange({ role: 'decision_maker', isPrimary: true })}
        >
          Apply role
        </button>
      ),
    })
    const onConfirm = jest.fn(async () => undefined)
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={onConfirm}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Acme Corp')).toBeInTheDocument())

    await act(async () => {
      fireEvent.click(getSearchResultRow('Acme Corp'))
    })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply role' })).toBeInTheDocument())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Apply role' }))
    })

    const saveButton = screen
      .getAllByRole('button', { name: /Link company/ })
      .find((b) => b.textContent?.includes('Link company'))!
    await act(async () => {
      fireEvent.click(saveButton)
    })

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    const call = onConfirm.mock.calls[0][0] as Parameters<typeof onConfirm>[0]
    expect(call.linkSettings).toEqual({ role: 'decision_maker', isPrimary: true })
  })

  it('restores the empty preview hint after a zero-to-one-to-zero selection', async () => {
    const adapter = buildAdapter()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={async () => undefined}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Acme Corp')).toBeInTheDocument())
    expect(
      screen.getByText('Select an entry on the left to see details here.'),
    ).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(getSearchResultRow('Acme Corp'))
    })
    await waitFor(() =>
      expect(
        screen.queryByText('Select an entry on the left to see details here.'),
      ).not.toBeInTheDocument(),
    )

    await act(async () => {
      fireEvent.click(getSearchResultRow('Acme Corp'))
    })
    await waitFor(() =>
      expect(
        screen.getByText('Select an entry on the left to see details here.'),
      ).toBeInTheDocument(),
    )
  })

  it('restores the empty preview hint when the last entry is deselected via keyboard', async () => {
    const adapter = buildAdapter()
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={async () => undefined}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Acme Corp')).toBeInTheDocument())
    const row = getSearchResultRow('Acme Corp')

    await act(async () => {
      fireEvent.keyDown(row, { key: 'Enter' })
    })
    await waitFor(() =>
      expect(
        screen.queryByText('Select an entry on the left to see details here.'),
      ).not.toBeInTheDocument(),
    )

    await act(async () => {
      fireEvent.keyDown(row, { key: ' ' })
    })
    await waitFor(() =>
      expect(
        screen.getByText('Select an entry on the left to see details here.'),
      ).toBeInTheDocument(),
    )
  })

  it('moves focus to a remaining selection when the focused entry is deselected', async () => {
    const adapter = buildAdapter({
      renderPreview: (option) => <div data-testid="preview-card">{option.label}</div>,
    })
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={['a', 'b']}
        onConfirm={async () => undefined}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Globex')).toBeInTheDocument())

    const selectedGlobexButton = screen
      .getAllByRole('button')
      .find(
        (button) =>
          button.getAttribute('aria-pressed') === null && button.textContent?.includes('Globex'),
      )!
    await act(async () => {
      fireEvent.click(selectedGlobexButton)
    })
    await waitFor(() => expect(screen.getByTestId('preview-card')).toHaveTextContent('Globex'))

    await act(async () => {
      fireEvent.click(getSearchResultRow('Globex'))
    })

    await waitFor(() => expect(screen.getByTestId('preview-card')).toHaveTextContent('Acme Corp'))
  })

  it('ignores a delayed fetchDetails response for an entry that is no longer focused', async () => {
    let resolveDetails: ((value: { note: string }) => void) | null = null
    const adapter = buildAdapter({
      fetchDetails: jest.fn(
        () =>
          new Promise<{ note: string }>((resolve) => {
            resolveDetails = resolve
          }),
      ),
      renderPreview: (option, details) => (
        <div data-testid="preview-card">
          {option.label}
          {details ? (
            <span data-testid="preview-details">{(details as { note: string }).note}</span>
          ) : null}
        </div>
      ),
    })
    renderWithProviders(
      <LinkEntityDialog
        open
        onOpenChange={() => undefined}
        adapter={adapter}
        initialSelectedIds={[]}
        onConfirm={async () => undefined}
      />,
    )

    await waitFor(() => expect(getSearchResultRow('Acme Corp')).toBeInTheDocument())

    await act(async () => {
      fireEvent.click(getSearchResultRow('Acme Corp'))
    })
    await waitFor(() => expect(screen.getByTestId('preview-card')).toBeInTheDocument())

    await act(async () => {
      fireEvent.click(getSearchResultRow('Acme Corp'))
    })
    await waitFor(() =>
      expect(
        screen.getByText('Select an entry on the left to see details here.'),
      ).toBeInTheDocument(),
    )

    await act(async () => {
      resolveDetails?.({ note: 'late details' })
    })

    expect(screen.queryByTestId('preview-details')).not.toBeInTheDocument()
    expect(screen.queryByText('late details')).not.toBeInTheDocument()
    expect(
      screen.getByText('Select an entry on the left to see details here.'),
    ).toBeInTheDocument()
  })

  it.each([
    {
      kind: 'person' as const,
      expectedPl: {
        0: 'Wybrano 0 osób',
        1: 'Wybrano 1 osobę',
        2: 'Wybrano 2 osoby',
        5: 'Wybrano 5 osób',
        12: 'Wybrano 12 osób',
        22: 'Wybrano 22 osoby',
      },
      expectedEn: { 0: '0 people selected', 1: '1 person selected', 2: '2 people selected' },
    },
    {
      kind: 'company' as const,
      expectedPl: {
        0: 'Wybrano 0 firm',
        1: 'Wybrano 1 firmę',
        2: 'Wybrano 2 firmy',
        5: 'Wybrano 5 firm',
        12: 'Wybrano 12 firm',
        22: 'Wybrano 22 firmy',
      },
      expectedEn: { 0: '0 companies selected', 1: '1 company selected', 2: '2 companies selected' },
    },
    {
      kind: 'deal' as const,
      expectedPl: {
        0: 'Wybrano 0 szans',
        1: 'Wybrano 1 szansę',
        2: 'Wybrano 2 szanse',
        5: 'Wybrano 5 szans',
        12: 'Wybrano 12 szans',
        22: 'Wybrano 22 szanse',
      },
      expectedEn: { 0: '0 deals selected', 1: '1 deal selected', 2: '2 deals selected' },
    },
  ])('formats localized footer counts with Polish and English plurals for $kind (#8113)', async ({ kind, expectedPl, expectedEn }) => {
    const plDict = require('../../../i18n/pl.json') as Record<string, string>
    const adapter = buildAdapter({ kind })

    for (const [countStr, expectedText] of Object.entries(expectedPl)) {
      const count = Number(countStr)
      const ids = Array.from({ length: count }, (_, idx) => `id-${idx}`)
      const { unmount } = renderWithProviders(
        <LinkEntityDialog
          open
          onOpenChange={() => undefined}
          adapter={adapter}
          initialSelectedIds={ids}
          onConfirm={async () => undefined}
        />,
        { locale: 'pl', dict: plDict },
      )
      expect(await screen.findByText(expectedText)).toBeInTheDocument()
      unmount()
    }

    for (const [countStr, expectedText] of Object.entries(expectedEn)) {
      const count = Number(countStr)
      const ids = Array.from({ length: count }, (_, idx) => `id-${idx}`)
      const { unmount } = renderWithProviders(
        <LinkEntityDialog
          open
          onOpenChange={() => undefined}
          adapter={adapter}
          initialSelectedIds={ids}
          onConfirm={async () => undefined}
        />,
        { locale: 'en' },
      )
      expect(await screen.findByText(expectedText)).toBeInTheDocument()
      unmount()
    }
  })
})
