/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, within } from '@testing-library/react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import authPl from '../../../auth/i18n/pl.json'
import aiAssistantPl from '@open-mercato/ai-assistant/modules/ai_assistant/i18n/pl.json'
import { ChangedFieldsTable, formatAccessContextValue, formatActionLabel, formatResource, formatResourceKind } from '../display-helpers'

const dict: Record<string, string> = {
  'audit_logs.actions.details.changed_fields': 'Changed fields',
  'audit_logs.actions.details.field': 'Field',
  'audit_logs.actions.details.before': 'Before',
  'audit_logs.actions.details.after': 'After',
  'audit_logs.actions.details.no_changes': 'No tracked field changes',
}

const t = ((key: string) => dict[key] ?? key) as TranslateFn

// A value with no break opportunities is the case that regressed the layout:
// overflow-wrap: break-word does not reduce a cell's min-content contribution,
// so the table kept a floor far wider than its container. See PR #105.
const unbreakableToken = 'a'.repeat(60) + '9f3c1e2b9a7d4c118b521f9e0a6d3c47' + 'q'.repeat(88)

const changeRows = [
  { field: 'lifecycleStage', from: 'lead', to: 'customer' },
  { field: 'apiKeyHash', from: null, to: unbreakableToken },
  { field: 'cf_billing_address', from: null, to: { city: 'Bristol' } },
]

describe('ChangedFieldsTable', () => {
  const polish = createTranslator({ ...dict, ...authPl })

  it.each([
    ['auth.user', 'Użytkownik', 'name', 'Imię i nazwisko'],
    ['auth.user', 'Użytkownik', 'is_confirmed', 'Potwierdzony'],
    ['auth.user', 'Użytkownik', 'isConfirmed', 'Potwierdzony'],
    ['auth.user', 'Użytkownik', 'user.isConfirmed', 'Potwierdzony'],
    ['auth.role', 'Rola', 'name', 'Nazwa'],
    ['auth.role', 'Rola', 'cf_name', 'Name'],
    ['custom.record', 'custom.record', 'someField', 'Some Field'],
  ])('resolves %s fields through the module dictionary (%s, %s)', (kind, resource, field, label) => {
    expect(formatResourceKind(kind, polish)).toBe(resource)
    expect(formatResource({ resourceKind: kind, resourceId: '123' }, '—', polish)).toBe(`${resource} · 123`)
    render(<ChangedFieldsTable resourceKind={kind} changeRows={[{ field, from: 1, to: 2 }]} noneLabel="—" t={polish} />)
    expect(screen.getByRole('cell', { name: label })).toBeInTheDocument()
  })

  it('renders the table header from the shared i18n keys', () => {
    render(<ChangedFieldsTable changeRows={changeRows} noneLabel="None" t={t} />)
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent)
    expect(headers).toEqual(['Field', 'Before', 'After'])
  })

  it('renders each field and its values exactly once', () => {
    render(<ChangedFieldsTable changeRows={changeRows} noneLabel="None" t={t} />)
    expect(screen.getAllByText('Lifecycle Stage')).toHaveLength(1)
    expect(screen.getAllByText('lead')).toHaveLength(1)
    expect(screen.getAllByText('customer')).toHaveLength(1)
    expect(screen.getAllByText('Billing Address')).toHaveLength(1)
    expect(screen.getAllByText(unbreakableToken)).toHaveLength(1)
  })

  it('keeps every value able to break mid-token so no cell can set a min-content floor', () => {
    render(<ChangedFieldsTable changeRows={changeRows} noneLabel="None" t={t} />)
    expect(screen.getByText(unbreakableToken)).toHaveClass('wrap-anywhere')
  })

  it('drops out of table layout below the breakpoint and back into it above', () => {
    render(<ChangedFieldsTable changeRows={changeRows} noneLabel="None" t={t} />)
    // A block tbody inside a display:table parent gets wrapped in an anonymous
    // table cell, which reintroduces the min-content floor the stacking removes.
    const table = screen.getByRole('table')
    expect(table).toHaveClass('block')
    expect(table).toHaveClass('@lg/changes:table')
  })

  it('repeats the before/after labels inside every row so the stacked layout stays readable', () => {
    render(<ChangedFieldsTable changeRows={changeRows} noneLabel="None" t={t} />)
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows).toHaveLength(changeRows.length)
    for (const row of rows) {
      expect(within(row).getByText('Before')).toBeInTheDocument()
      expect(within(row).getByText('After')).toBeInTheDocument()
    }
  })

  it('uses the beforeLabel/afterLabel overrides for both the header and the per-row labels', () => {
    render(
      <ChangedFieldsTable
        changeRows={changeRows}
        noneLabel="None"
        t={t}
        beforeLabel="Incoming"
        afterLabel="Current"
      />,
    )
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent)
    expect(headers).toEqual(['Field', 'Incoming', 'Current'])
    expect(screen.getAllByText('Incoming')).toHaveLength(1 + changeRows.length)
    expect(screen.getAllByText('Current')).toHaveLength(1 + changeRows.length)
    expect(screen.queryByText('Before')).not.toBeInTheDocument()
  })

  it('can render three values for a nested record-lock change', () => {
    render(
      <ChangedFieldsTable
        changeRows={[{
          field: 'snapshot.profile.firstName',
          label: 'Profile / First Name',
          base: 'Original Name',
          from: 'Incoming Name',
          to: 'My Name',
        }]}
        noneLabel="None"
        t={t}
        baseLabel="Before"
        beforeLabel="Incoming"
        afterLabel="Your value"
      />,
    )

    expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
      'Field', 'Before', 'Incoming', 'Your value',
    ])
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('Profile / First NameBeforeOriginal NameIncomingIncoming NameYour valueMy Name')
    expect(screen.queryByText('snapshot.profile.firstName')).not.toBeInTheDocument()
  })

  it('falls back to noneLabel for empty values', () => {
    render(<ChangedFieldsTable changeRows={changeRows} noneLabel="None" t={t} />)
    // apiKeyHash and cf_billing_address both have an empty `from`.
    expect(screen.getAllByText('None')).toHaveLength(2)
  })

  it('renders the empty state instead of a table when there are no changes', () => {
    render(<ChangedFieldsTable changeRows={[]} noneLabel="None" t={t} />)
    expect(screen.getByText('No tracked field changes')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })
})

describe('formatAccessContextValue', () => {
  const polish = createTranslator(aiAssistantPl)
  const kind = 'ai_assistant.mcp_tool_call'

  it.each([
    ['channel', 'external-runtime', 'Zewnętrzne środowisko agenta'],
    ['channel', 'tools-api', 'API narzędzi'],
    ['principal', 'external_runtime', 'Zewnętrzne środowisko agenta'],
    ['principal', 'api_key', 'Klucz API'],
  ])('localizes %s=%s through the owning module dictionary', (key, value, label) => {
    expect(formatAccessContextValue(kind, key, value, polish)).toBe(label)
  })

  it('keeps raw values for unlabeled keys, unknown values and unsafe tokens', () => {
    expect(formatAccessContextValue(kind, 'correlationId', 'mcp', polish)).toBe('mcp')
    expect(formatAccessContextValue(kind, 'channel', 'future-channel', polish)).toBe('future-channel')
    expect(formatAccessContextValue(kind, 'channel', 'Bad Value.x', polish)).toBe('Bad Value.x')
    expect(formatAccessContextValue(null, 'channel', 'mcp', polish)).toBe('mcp')
    expect(formatAccessContextValue(kind, 'channel', 'mcp')).toBe('mcp')
  })
})

describe('formatActionLabel', () => {
  const polish = createTranslator({
    'workflows.tasks.complete': 'Zakończ zadanie',
    'catalog.audit.products.update': 'Zaktualizuj produkt',
    'catalog.audit.optionSchemas.create': 'Utwórz schemat opcji',
    'catalog.audit.optionSchemas---.create': 'Utwórz schemat z sufiksem',
    'currencies.audit.create': 'Utwórz walutę',
  })

  it('translates key-valued actionLabel and commandId-derived keys when label is absent or raw commandId', () => {
    expect(formatActionLabel({ commandId: 'workflows.tasks.complete', actionLabel: 'workflows.tasks.complete' }, polish))
      .toBe('Zakończ zadanie')
    expect(formatActionLabel({ commandId: 'catalog.products.update', actionLabel: null }, polish))
      .toBe('Zaktualizuj produkt')
    expect(formatActionLabel({ commandId: 'catalog.products.update', actionLabel: 'catalog.products.update' }, polish))
      .toBe('Zaktualizuj produkt')
    expect(formatActionLabel({ commandId: 'currencies.currencies.create', actionLabel: null }, polish))
      .toBe('Utwórz walutę')
  })

  it('normalizes hyphen/underscore segments and handles trailing separator runs linearly', () => {
    expect(formatActionLabel({ commandId: 'catalog.option-schemas.create', actionLabel: null }, polish))
      .toBe('Utwórz schemat opcji')
    expect(formatActionLabel({ commandId: 'catalog.option__--schemas.create', actionLabel: null }, polish))
      .toBe('Utwórz schemat opcji')
    expect(formatActionLabel({ commandId: 'catalog.option-schemas---.create', actionLabel: null }, polish))
      .toBe('Utwórz schemat z sufiksem')
    const longTrailing = `catalog.unknown${'_'.repeat(20_000)}.create`
    expect(formatActionLabel({ commandId: longTrailing, actionLabel: null }, polish))
      .toBe(longTrailing)
  })

  it('preserves already-localized labels and falls back cleanly without a translator', () => {
    expect(formatActionLabel({ commandId: 'catalog.products.update', actionLabel: 'Zaktualizuj produkt' }, polish))
      .toBe('Zaktualizuj produkt')
    expect(formatActionLabel({ commandId: 'custom.cmd', actionLabel: null }, polish))
      .toBe('custom.cmd')
    expect(formatActionLabel({ commandId: 'catalog.products.update', actionLabel: 'Update product' }))
      .toBe('Update product')
  })
})
