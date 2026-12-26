jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) => {
    if (!vars) return fallback
    return Object.entries(vars).reduce((s, [k, v]) => s.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)), fallback)
  },
}))

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { AdvancedFilterPanel } from '../AdvancedFilterPanel'
import { useAdvancedFilterTree } from '../../hooks/useAdvancedFilter'
import { workspaceStorageKey } from '../../utils/workspaceStorage'
import { createEmptyTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import type { FilterFieldDef } from '@open-mercato/shared/lib/query/advanced-filter'

const fields: FilterFieldDef[] = [{ key: 'name', label: 'Name', type: 'text', group: 'CRM' }]
const flashMock = jest.fn()
const north = { tenantId: 'tenant', organizationId: 'north' }
const south = { tenantId: 'tenant', organizationId: 'south' }
const peopleKey = workspaceStorageKey('advanced-filters:customers.people.list', 'u1', north)!
const legacyKey = 'open-mercato:advanced-filters:customers.people.list'

function panel(userId: string, value: string, onChange = jest.fn(), list = 'customers.people.list') {
  const tree = createEmptyTree()
  tree.root.children.push({ id: 'name', type: 'rule', field: 'name', operator: 'contains', value })
  return (
    <AdvancedFilterPanel
      fields={fields}
      value={tree}
      onChange={onChange}
      onApply={jest.fn()}
      onClear={jest.fn()}
      pendingErrors={[]}
      userId={userId}
      presets={[]}
      open
      onOpenChange={jest.fn()}
      savedFilterStorageKey={list}
    />
  )
}

async function saveFilter(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Save filter' }))
  fireEvent.change(screen.getByLabelText('Filter name'), { target: { value: name } })
  const dialog = screen.getByRole('dialog', { name: 'Save filter' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save filter' }))
  await screen.findByRole('button', { name })
}

jest.mock('../../FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

describe('AdvancedFilterPanel', () => {
  beforeEach(() => {
    window.localStorage.clear()
    flashMock.mockReset()
    emitOrganizationScopeChanged(north)
  })

  it('keeps same-name criteria separate across mounted switches and remounts', async () => {
    const onChange = jest.fn()
    const view = render(panel('u1', 'North fixture', onChange))
    await saveFilter('Follow up')
    fireEvent.click(screen.getByRole('button', { name: 'Save filter' }))
    fireEvent.change(screen.getByLabelText('Filter name'), { target: { value: 'Draft' } })
    act(() => emitOrganizationScopeChanged(south))
    expect(screen.queryByLabelText('Filter name')).toBeNull()
    expect(screen.queryByText('Follow up')).toBeNull()
    view.rerender(panel('u1', 'South fixture', onChange))
    await saveFilter('Follow up')

    view.rerender(panel('u2', 'Other user'))
    expect(screen.queryByText('Follow up')).toBeNull()
    act(() => emitOrganizationScopeChanged({ ...south, tenantId: 'other' }))
    view.rerender(panel('u1', 'Other tenant'))
    expect(screen.queryByText('Follow up')).toBeNull()
    act(() => emitOrganizationScopeChanged(north))
    view.rerender(panel('u1', '', onChange))
    fireEvent.click(screen.getByRole('button', { name: 'Follow up' }))
    expect(onChange.mock.lastCall?.[0].root.children[0].value).toBe('North fixture')
    view.unmount()

    emitOrganizationScopeChanged(south)
    const restored = render(panel('u1', '', onChange))
    fireEvent.click(screen.getByRole('button', { name: 'Follow up' }))
    expect(onChange.mock.lastCall?.[0].root.children[0].value).toBe('South fixture')
    restored.rerender(panel('u1', 'Updated South', onChange))
    await saveFilter('Follow up')
    fireEvent.click(screen.getByRole('button', { name: 'Follow up' }))
    expect(onChange.mock.lastCall?.[0].root.children[0].value).toBe('Updated South')
    fireEvent.click(screen.getByRole('button', { name: 'Delete saved filter: Follow up' }))
    act(() => emitOrganizationScopeChanged(north))
    fireEvent.click(screen.getByRole('button', { name: 'Follow up' }))
    expect(onChange.mock.lastCall?.[0].root.children[0].value).toBe('North fixture')
    act(() => emitOrganizationScopeChanged(south))
    expect(screen.queryByText('Follow up')).toBeNull()
  })

  it('waits for the user and tenant and separates all-organizations from single-organization lists', async () => {
    emitOrganizationScopeChanged({ tenantId: null, organizationId: null })
    const view = render(panel('u1', 'Fixture'))
    expect(screen.queryByText('Save filter')).toBeNull()
    view.rerender(panel('', 'Fixture'))
    act(() => emitOrganizationScopeChanged({ ...north, organizationId: null }))
    expect(screen.queryByText('Save filter')).toBeNull()
    view.rerender(panel('u1', 'Fixture'))
    await saveFilter('All organizations')
    for (const list of ['customers.companies.list', 'customers.deals.list']) {
      view.rerender(panel('u1', 'Fixture', jest.fn(), list))
      expect(screen.queryByText('All organizations')).toBeNull()
    }
    act(() => emitOrganizationScopeChanged(north))
    view.rerender(panel('u1', 'Fixture'))
    expect(screen.queryByText('All organizations')).toBeNull()
  })

  it('renders the empty state when tree has no rules and popover is open', () => {
    render(
      <AdvancedFilterPanel
        fields={fields}
        value={createEmptyTree()}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={() => {}}
        triggerRef={{ current: null }}
      />,
    )
    expect(screen.getByText(/no filters applied/i)).toBeInTheDocument()
  })

  it('shows validation banner when pendingErrors is non-empty', () => {
    const tree = { root: { id: 'r', type: 'group' as const, combinator: 'and' as const, children: [
      { id: 'a', type: 'rule' as const, field: 'name', operator: 'contains' as const, value: '' } as any,
    ] } }
    render(
      <AdvancedFilterPanel
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[{ ruleId: 'a', messageKey: 'ui.advancedFilter.error.missingValue', message: 'Pick a value' }]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={() => {}}
        triggerRef={{ current: null }}
      />,
    )
    expect(screen.getByText(/1 filter is incomplete/i)).toBeInTheDocument()
  })

  it('renders quick filters in empty state when presets provided', () => {
    const presets = [{ id: 'p1', labelKey: 'p1', build: () => createEmptyTree() }]
    render(
      <AdvancedFilterPanel
        fields={fields}
        value={createEmptyTree()}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[]}
        userId="u1"
        presets={presets}
        open
        onOpenChange={() => {}}
        triggerRef={{ current: null }}
      />,
    )
    expect(screen.getByText(/quick filters/i)).toBeInTheDocument()
  })

  it('does not render the empty state when tree has rules', () => {
    const tree = { root: { id: 'r', type: 'group' as const, combinator: 'and' as const, children: [
      { id: 'a', type: 'rule' as const, field: 'name', operator: 'contains' as const, value: 'X' } as any,
    ] } }
    render(
      <AdvancedFilterPanel
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={() => {}}
        triggerRef={{ current: null }}
      />,
    )
    expect(screen.queryByText(/no filters applied/i)).not.toBeInTheDocument()
  })

  it('closes the panel on Escape even when a closing dropdown layer marked the event prevented', () => {
    const onOpenChange = jest.fn()
    const onFlush = jest.fn()
    render(
      <AdvancedFilterPanel
        fields={fields}
        value={createEmptyTree()}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        onFlush={onFlush}
        pendingErrors={[]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={onOpenChange}
        triggerRef={{ current: null }}
      />,
    )

    // Simulate a just-closed Select whose dismissable layer is still mounted during
    // its exit animation: it consumes Escape (defaultPrevented) but its trigger has
    // already flipped aria-expanded to "false". The panel must still close.
    const swallow = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault()
    }
    window.addEventListener('keydown', swallow, true)
    try {
      fireEvent.keyDown(window, { key: 'Escape' })
    } finally {
      window.removeEventListener('keydown', swallow, true)
    }

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onFlush).toHaveBeenCalled()
  })

  it('keeps the panel open on Escape while an inner dropdown is actually open', () => {
    const onOpenChange = jest.fn()
    render(
      <AdvancedFilterPanel
        fields={fields}
        value={createEmptyTree()}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={onOpenChange}
        triggerRef={{ current: null }}
      />,
    )

    // A genuinely-open Radix Select keeps its trigger at aria-expanded="true".
    const openSelect = document.createElement('div')
    openSelect.setAttribute('role', 'combobox')
    openSelect.setAttribute('aria-expanded', 'true')
    document.body.appendChild(openSelect)
    try {
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(onOpenChange).not.toHaveBeenCalled()
    } finally {
      document.body.removeChild(openSelect)
    }
  })

  it('saves filters separately from perspectives', async () => {
    const tree = { root: { id: 'r', type: 'group' as const, combinator: 'and' as const, children: [
      { id: 'a', type: 'rule' as const, field: 'name', operator: 'contains' as const, value: 'Alice' } as any,
    ] } }
    const originalFetch = globalThis.fetch
    const fetchMock = jest.fn()
    ;(globalThis as typeof globalThis & { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch

    try {
      render(
        <AdvancedFilterPanel
          fields={fields}
          value={tree}
          onChange={() => {}}
          onApply={() => {}}
          onClear={() => {}}
          pendingErrors={[]}
          userId="u1"
          presets={[]}
          open
          onOpenChange={() => {}}
          triggerRef={{ current: null }}
          savedFilterStorageKey="customers.people.list"
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: 'Save filter' }))
      fireEvent.change(screen.getByLabelText('Filter name'), { target: { value: 'Owned leads' } })
      const dialog = screen.getByRole('dialog', { name: 'Save filter' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save filter' }))

      await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Filter saved', 'success'))
      expect(fetchMock).not.toHaveBeenCalled()
      expect(window.localStorage.getItem(legacyKey)).toBeNull()
      const raw = window.localStorage.getItem(peopleKey)
      expect(raw).toBeTruthy()
      const saved = JSON.parse(String(raw))
      expect(saved).toEqual({
        v: 1,
        filters: [
          expect.objectContaining({
            name: 'Owned leads',
            tree: expect.objectContaining({ v: 2 }),
          }),
        ],
      })
    } finally {
      if (originalFetch) {
        globalThis.fetch = originalFetch
      } else {
        delete (globalThis as typeof globalThis & { fetch?: typeof fetch }).fetch
      }
    }
  })

  it('applies a saved filter from the filter panel', async () => {
    window.localStorage.setItem(peopleKey, JSON.stringify([
      {
        id: 'saved-1',
        name: 'Owned leads',
        tree: {
          v: 2,
          root: {
            id: 'saved-root',
            type: 'group',
            combinator: 'and',
            children: [
              { id: 'saved-rule', type: 'rule', field: 'name', operator: 'contains', value: 'Alice' },
            ],
          },
        },
        createdAt: '2026-05-10T00:00:00.000Z',
        updatedAt: '2026-05-10T00:00:00.000Z',
      },
    ]))
    window.localStorage.setItem(legacyKey, window.localStorage.getItem(peopleKey)!.replace('Owned leads', 'Unknown owner'))
    const onChange = jest.fn()
    const onOpenChange = jest.fn()

    render(
      <AdvancedFilterPanel
        fields={fields}
        value={createEmptyTree()}
        onChange={onChange}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={onOpenChange}
        triggerRef={{ current: null }}
        savedFilterStorageKey="customers.people.list"
      />,
    )

    expect(screen.queryByText('Unknown owner')).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Owned leads' }))

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      root: expect.objectContaining({
        children: [expect.objectContaining({ field: 'name', value: 'Alice' })],
      }),
    }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('closes and flushes the panel when Escape is pressed after manual filter editing', () => {
    const onOpenChange = jest.fn()
    const onFlush = jest.fn()
    const tree = { root: { id: 'r', type: 'group' as const, combinator: 'and' as const, children: [
      { id: 'a', type: 'rule' as const, field: 'name', operator: 'contains' as const, value: 'Alice' } as any,
    ] } }

    render(
      <AdvancedFilterPanel
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        onFlush={onFlush}
        pendingErrors={[]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={onOpenChange}
        triggerRef={{ current: null }}
      />,
    )

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onFlush).toHaveBeenCalledTimes(1)
  })

  it('shows invalid-filter banner and blocks saving for a reversed date range', () => {
    const dateFields: FilterFieldDef[] = [{ key: 'created_at', label: 'Created', type: 'date', group: 'Dates' }]
    const tree = {
      root: {
        id: 'r',
        type: 'group' as const,
        combinator: 'and' as const,
        children: [
          {
            id: 'date-rule',
            type: 'rule' as const,
            field: 'created_at',
            operator: 'between' as const,
            value: ['2026-10-13', '2026-10-11'],
          },
        ],
      },
    }
    render(
      <AdvancedFilterPanel
        fields={dateFields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[
          {
            ruleId: 'date-rule',
            messageKey: 'ui.advancedFilter.error.betweenReversed',
            message: 'End date must be on or after start date',
          },
        ]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={() => {}}
        triggerRef={{ current: null }}
        savedFilterStorageKey="customers.people.list"
      />,
    )

    expect(screen.getByTestId('filter-rule-error')).toHaveTextContent('End date must be on or after start date')
    expect(screen.getByTestId('filter-validation-banner')).toHaveTextContent(/1 filter is invalid/i)
    expect(screen.getByTestId('advanced-filter-save-trigger')).toBeDisabled()
  })

  it('shows plural attention banner when multiple errors include an invalid date range', () => {
    const mixedFields: FilterFieldDef[] = [
      { key: 'created_at', label: 'Created', type: 'date', group: 'Dates' },
      { key: 'name', label: 'Name', type: 'text', group: 'CRM' },
    ]
    const tree = {
      root: {
        id: 'r',
        type: 'group' as const,
        combinator: 'and' as const,
        children: [
          { id: 'date-rule', type: 'rule' as const, field: 'created_at', operator: 'between' as const, value: ['2026-10-13', '2026-10-11'] },
          { id: 'name-rule', type: 'rule' as const, field: 'name', operator: 'contains' as const, value: '' },
        ],
      },
    }
    render(
      <AdvancedFilterPanel
        fields={mixedFields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={[
          { ruleId: 'date-rule', messageKey: 'ui.advancedFilter.error.betweenReversed', message: 'End date must be on or after start date' },
          { ruleId: 'name-rule', messageKey: 'ui.advancedFilter.error.missingValue', message: 'Pick a value to apply this filter' },
        ]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={() => {}}
        triggerRef={{ current: null }}
      />,
    )

    expect(screen.getByTestId('filter-validation-banner')).toHaveTextContent(/2 filters need attention/i)
  })

  it('blocks applying a reversed date range through useAdvancedFilterTree and applies once corrected', () => {
    const dateFields: FilterFieldDef[] = [{ key: 'created_at', label: 'Created', type: 'date', group: 'Dates' }]
    const appliedTrees: unknown[] = []

    function Harness() {
      const initial = React.useMemo(
        () => ({
          root: {
            id: 'r',
            type: 'group' as const,
            combinator: 'and' as const,
            children: [
              {
                id: 'date-rule',
                type: 'rule' as const,
                field: 'created_at',
                operator: 'between' as const,
                value: ['2026-10-13', ''],
              },
            ],
          },
        }),
        [],
      )
      const panelState = useAdvancedFilterTree({
        initial,
        fields: dateFields,
        debounceMs: 10,
        onApply: (nextTree) => { appliedTrees.push(nextTree) },
      })
      return (
        <AdvancedFilterPanel
          fields={dateFields}
          value={panelState.tree}
          onChange={panelState.setTree}
          onApply={panelState.flush}
          onClear={panelState.clear}
          onFlush={panelState.flush}
          pendingErrors={panelState.pendingErrors}
          userId="u1"
          presets={[]}
          open
          onOpenChange={() => {}}
          triggerRef={{ current: null }}
        />
      )
    }

    render(<Harness />)

    const endInput = screen.getByLabelText('End')
    fireEvent.change(endInput, { target: { value: '2026-10-11' } })
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })

    expect(appliedTrees).toHaveLength(0)
    expect(screen.getByTestId('filter-rule-error')).toHaveTextContent('End date must be on or after start date')
    expect(screen.getByTestId('filter-validation-banner')).toHaveTextContent(/1 filter is invalid/i)

    fireEvent.change(endInput, { target: { value: '2026-10-13' } })
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })

    expect(appliedTrees).toHaveLength(1)
    expect(screen.queryByTestId('filter-rule-error')).toBeNull()
    expect(screen.queryByTestId('filter-validation-banner')).toBeNull()
  })

  it('keeps the panel open and shows validation feedback when applying a saved reversed date range', async () => {
    const dateFields: FilterFieldDef[] = [{ key: 'created_at', label: 'Created', type: 'date', group: 'Dates' }]
    window.localStorage.setItem(peopleKey, JSON.stringify({
      v: 1,
      filters: [
        {
          id: 'saved-reversed',
          name: 'Legacy reversed dates',
          tree: {
            v: 2,
            root: {
              id: 'saved-root',
              type: 'group',
              combinator: 'and',
              children: [
                { id: 'saved-rule', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-13', '2026-10-11'] },
              ],
            },
          },
          createdAt: '2026-05-10T00:00:00.000Z',
          updatedAt: '2026-05-10T00:00:00.000Z',
        },
      ],
    }))
    const appliedTrees: unknown[] = []
    const onOpenChange = jest.fn()

    function SavedHarness() {
      const initial = React.useMemo(() => createEmptyTree(), [])
      const panelState = useAdvancedFilterTree({
        initial,
        fields: dateFields,
        debounceMs: 1000,
        onApply: (nextTree) => { appliedTrees.push(nextTree) },
      })
      return (
        <AdvancedFilterPanel
          fields={dateFields}
          value={panelState.tree}
          onChange={panelState.setTree}
          onApply={panelState.flush}
          onClear={panelState.clear}
          onFlush={panelState.flush}
          pendingErrors={panelState.pendingErrors}
          userId="u1"
          presets={[]}
          open
          onOpenChange={onOpenChange}
          triggerRef={{ current: null }}
          savedFilterStorageKey="customers.people.list"
        />
      )
    }

    render(<SavedHarness />)

    fireEvent.click(await screen.findByRole('button', { name: 'Legacy reversed dates' }))

    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(appliedTrees).toHaveLength(0)
    expect(screen.getByTestId('filter-rule-error')).toHaveTextContent('End date must be on or after start date')
    expect(screen.getByTestId('filter-validation-banner')).toHaveTextContent(/1 filter is invalid/i)
    expect(screen.getByTestId('advanced-filter-save-trigger')).toBeDisabled()
  })

  it('submits the Save filter dialog with Ctrl+Enter or Cmd+Enter without applying the builder underneath', async () => {
    const onApply = jest.fn()

    render(
      <AdvancedFilterPanel
        fields={fields}
        value={{
          root: {
            id: 'r',
            type: 'group',
            combinator: 'and',
            children: [{ id: 'a', type: 'rule', field: 'name', operator: 'contains', value: 'Alice' }],
          },
        }}
        onChange={jest.fn()}
        onApply={onApply}
        onClear={jest.fn()}
        pendingErrors={[]}
        userId="u1"
        presets={[]}
        open
        onOpenChange={jest.fn()}
        savedFilterStorageKey="customers.people.list"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save filter' }))
    const input = screen.getByLabelText('Filter name')
    fireEvent.change(input, { target: { value: 'Shortcut saved' } })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save filter' })).toBeNull())
    expect(await screen.findByRole('button', { name: 'Shortcut saved' })).toBeInTheDocument()
    expect(onApply).not.toHaveBeenCalled()
  })
})
