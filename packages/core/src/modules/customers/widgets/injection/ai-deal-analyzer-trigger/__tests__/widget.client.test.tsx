/**
 * @jest-environment jsdom
 *
 * Regression tests for issue #2053. The DataTable host emits selection state
 * into the injection context under bare keys (`selectedRowIds` /
 * `selectedCount`); the AI Deal Analyzer widget must consume the same keys.
 * Each test asserts on the resolved `DealAnalyzerPageContext` so a future
 * renaming on either side (for example re-introducing `_selectedRowIds` on
 * the DataTable while the widget still reads bare keys) breaks the build.
 */
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { useAiDock } from '@open-mercato/ui/ai/AiDock'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import english from '../../../../i18n/en.json'
import polish from '../../../../i18n/pl.json'
import DealAnalyzerTriggerWidget, {
  buildDealAnalyzerPageContext,
  DEAL_ANALYZER_AGENT_ID,
  useDealAnalyzerSuggestions,
} from '../widget.client'

jest.mock('@open-mercato/ui/ai/AiChat', () => ({ AiChat: () => null }))
jest.mock('@open-mercato/ui/ai/AiDock', () => ({ useAiDock: jest.fn() }))

describe('Deal Analyzer dock and dialog', () => {
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia')
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <I18nProvider locale="en" dict={english}>{children}</I18nProvider>
  )

  function setDock(matchesDesktop: boolean, collapsed = false) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: jest.fn(() => ({ matches: matchesDesktop })),
    })
    const dock = jest.fn()
    jest.mocked(useAiDock).mockReturnValue({
      state: {
        assistant: {
          agent: DEAL_ANALYZER_AGENT_ID,
          label: 'Deal Analyzer',
          pageContext: { view: 'customers.deals.list', recordId: 'old-deal', extra: { selectedCount: 1, totalMatching: 2 } },
        },
        width: 420,
        collapsed,
      },
      dock,
      undock: jest.fn(),
      isDocked: () => true,
    })
    return dock
  }

  afterEach(() => {
    if (originalMatchMedia) Object.defineProperty(window, 'matchMedia', originalMatchMedia)
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it('updates the visible dock on selection changes and clears stale deal IDs', () => {
    const dock = setDock(true)
    const { rerender } = render(<DealAnalyzerTriggerWidget context={{ selectedRowIds: ['current-deal'] }} />, { wrapper })
    expect(dock).toHaveBeenLastCalledWith(expect.objectContaining({
      pageContext: expect.objectContaining({ recordId: 'current-deal' }),
      contextItems: [{ label: '1 deal selected' }],
    }))

    rerender(<DealAnalyzerTriggerWidget context={{ rowCount: 2 }} />)

    expect(dock).toHaveBeenLastCalledWith(expect.objectContaining({
      pageContext: expect.objectContaining({ recordId: null, extra: { selectedCount: 0, totalMatching: 2 } }),
      contextItems: [{ label: '2 deals in view' }],
    }))
  })

  it('reopens a collapsed desktop dock with the current selection', () => {
    const dock = setDock(true, true)
    render(<DealAnalyzerTriggerWidget context={{ selectedRowIds: ['current-deal'] }} />, { wrapper })
    expect(dock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Open Deal Analyzer AI agent' }))

    expect(dock).toHaveBeenCalledWith(expect.objectContaining({
      pageContext: expect.objectContaining({ recordId: 'current-deal' }),
    }))
  })

  it('refreshes a stored dock on mobile, opens the sheet, and restores focus on Escape', async () => {
    const dock = setDock(false)
    render(<DealAnalyzerTriggerWidget context={{ selectedRowIds: ['current-deal'] }} />, { wrapper })
    expect(dock).toHaveBeenCalledWith(expect.objectContaining({
      pageContext: expect.objectContaining({ recordId: 'current-deal' }),
    }))
    dock.mockClear()
    const trigger = screen.getByRole('button', { name: 'Open Deal Analyzer AI agent' })
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog', { name: 'Deal Analyzer' })
    expect(screen.getByText('Acting on 1 deal')).toBeTruthy()
    expect(dock).not.toHaveBeenCalled()
    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

it('keeps analysis suggestions separate from the explicit stage move request', () => {
  const { result, rerender } = renderHook((count: number) => useDealAnalyzerSuggestions(count > 0, count), {
    initialProps: 0,
    wrapper: ({ children }) => <I18nProvider locale="en" dict={english}>{children}</I18nProvider>,
  })
  expect(result.current[0]?.prompt).toContain('summarize the risks by currency')
  expect(result.current[0]?.prompt).not.toMatch(/propose|stage move|highest value/i)
  expect(result.current[1]?.prompt).toContain('only deals denominated in USD')
  expect(result.current[2]?.prompt).toContain('last completed contact')
  rerender(3)
  expect(result.current[0]?.prompt).toContain('only the selected deals (3)')
  expect(result.current[0]?.prompt).not.toMatch(/propose|stage move/i)
  expect(result.current[1]?.prompt).toContain('3 selected deals by currency')
  expect(result.current[1]?.prompt).toContain('choose a stalled deal and a target stage')
})

it.each([
  ['en', english, 'only the selected deal.', 'choose a target stage'],
  ['pl', polish, 'tylko wybraną szansę.', 'wybór etapu docelowego'],
] as const)('uses singular selection prompts and retains stage choice in %s', (locale, dict, analysis, stageChoice) => {
  const { result } = renderHook(() => useDealAnalyzerSuggestions(true, 1), {
    wrapper: ({ children }) => <I18nProvider locale={locale} dict={dict}>{children}</I18nProvider>,
  })
  expect(result.current[0]?.prompt).toContain(analysis)
  expect(result.current[1]?.prompt).toContain(stageChoice)
})

describe('buildDealAnalyzerPageContext (regression for #2053)', () => {
  it('joins selectedRowIds into a comma-separated recordId and reports the selection count', () => {
    const ctx = buildDealAnalyzerPageContext({
      selectedRowIds: ['deal-1', 'deal-2', 'deal-3'],
      selectedCount: 3,
      totalMatching: 10,
    })

    expect(ctx.view).toBe('customers.deals.list')
    expect(ctx.entityType).toBe('customers.deal')
    expect(ctx.recordType).toBeNull()
    expect(ctx.recordId).toBe('deal-1,deal-2,deal-3')
    expect(ctx.extra.selectedCount).toBe(3)
    expect(ctx.extra.totalMatching).toBe(10)
  })

  it('returns null recordId and zero selection count when the host has no selection', () => {
    const ctx = buildDealAnalyzerPageContext({
      selectedRowIds: [],
      selectedCount: 0,
      totalMatching: 10,
    })

    expect(ctx.recordId).toBeNull()
    expect(ctx.extra.selectedCount).toBe(0)
    expect(ctx.extra.totalMatching).toBe(10)
  })

  it('returns null recordId and zero counts when the injection context is empty', () => {
    const ctx = buildDealAnalyzerPageContext({})

    expect(ctx.recordId).toBeNull()
    expect(ctx.extra.selectedCount).toBe(0)
    expect(ctx.extra.totalMatching).toBe(0)
  })

  it('returns null recordId and zero counts when no injection context is supplied at all', () => {
    const ctx = buildDealAnalyzerPageContext(undefined)

    expect(ctx.recordId).toBeNull()
    expect(ctx.extra.selectedCount).toBe(0)
    expect(ctx.extra.totalMatching).toBe(0)
  })

  it('prefers selectedRowIds.length over selectedCount when both are supplied', () => {
    const ctx = buildDealAnalyzerPageContext({
      selectedRowIds: ['deal-1', 'deal-2', 'deal-3'],
      selectedCount: 999,
      totalMatching: 10,
    })

    expect(ctx.extra.selectedCount).toBe(3)
    expect(ctx.recordId).toBe('deal-1,deal-2,deal-3')
  })

  it('falls back to selectedCount when selectedRowIds is missing', () => {
    const ctx = buildDealAnalyzerPageContext({
      selectedCount: 7,
      totalMatching: 12,
    })

    expect(ctx.recordId).toBeNull()
    expect(ctx.extra.selectedCount).toBe(7)
    expect(ctx.extra.totalMatching).toBe(12)
  })

  it('ignores `_selectedRowIds` / `_selectedCount` — the underscore-prefixed shape from before #2053', () => {
    const legacyContext = {
      _selectedRowIds: ['deal-1', 'deal-2'],
      _selectedCount: 2,
      totalMatching: 9,
    } as unknown as Parameters<typeof buildDealAnalyzerPageContext>[0]

    const ctx = buildDealAnalyzerPageContext(legacyContext)

    expect(ctx.recordId).toBeNull()
    expect(ctx.extra.selectedCount).toBe(0)
    expect(ctx.extra.totalMatching).toBe(9)
  })

  it('coerces a stringy selectedCount to a number when selectedRowIds is empty', () => {
    const ctx = buildDealAnalyzerPageContext({
      selectedRowIds: [],
      selectedCount: '4' as unknown as number,
      totalMatching: 20,
    })

    expect(ctx.extra.selectedCount).toBe(4)
  })

  it('falls back to `total` and then `rowCount` for totalMatching', () => {
    const ctxFromTotal = buildDealAnalyzerPageContext({
      total: 17,
    } as unknown as Parameters<typeof buildDealAnalyzerPageContext>[0])
    expect(ctxFromTotal.extra.totalMatching).toBe(17)

    const ctxFromRowCount = buildDealAnalyzerPageContext({
      rowCount: 5,
    } as unknown as Parameters<typeof buildDealAnalyzerPageContext>[0])
    expect(ctxFromRowCount.extra.totalMatching).toBe(5)
  })
})
