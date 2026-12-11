/** @jest-environment jsdom */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { z } from 'zod'
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import { DataTable } from '../DataTable'
import { RowActions } from '../RowActions'
import { ComponentOverrideProvider } from '../injection/ComponentOverrideProvider'
import { RECORD_ACCESS_MASKED_VALUE_HANDLE, type RecordAccessMaskedValueProps } from '../access/RecordAccessMaskedValue'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

type Row = {
  id: string
  name: string
  email: string
  salary: string
  _access?: { canEdit?: boolean; fields?: Record<string, 'editable' | 'read_only' | 'masked' | 'hidden'> }
}

const columns: ColumnDef<Row>[] = [
  { accessorKey: 'name', header: 'Name' },
  { accessorKey: 'email', header: 'Email' },
  { accessorKey: 'salary', header: 'Salary' },
]

const dict = { 'ui.recordAccess.cell.masked': 'Value not available' }

function renderTable(
  data: Row[],
  rowActions?: (row: Row) => React.ReactNode,
  options: { overrides?: ComponentOverride[]; entityId?: string } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const table = <DataTable<Row> columns={columns} data={data} rowActions={rowActions} entityId={options.entityId} />
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={dict}>
        {options.overrides ? <ComponentOverrideProvider overrides={options.overrides}>{table}</ComponentOverrideProvider> : table}
      </I18nProvider>
    </QueryClientProvider>,
  )
  return { ...result, queryClient }
}

function readHeaders(): string[] {
  return screen.queryAllByRole('columnheader').map((cell) => cell.textContent ?? '')
}

describe('DataTable record access rendering', () => {
  it('hides a column when every row on the page marks it hidden', () => {
    const { queryClient } = renderTable([
      { id: '1', name: 'Ada', email: 'ada@example.com', salary: '', _access: { fields: { salary: 'hidden' } } },
      { id: '2', name: 'Bob', email: 'bob@example.com', salary: '', _access: { fields: { salary: 'hidden' } } },
    ])
    try {
      const headers = readHeaders()
      expect(headers.some((header) => header.includes('Salary'))).toBe(false)
      expect(headers.some((header) => header.includes('Email'))).toBe(true)
    } finally {
      queryClient.clear()
    }
  })

  it('renders the mask for single hidden or masked cells and keeps the column', () => {
    const { queryClient } = renderTable([
      { id: '1', name: 'Ada', email: 'a***@example.com', salary: '100', _access: { fields: { email: 'masked', salary: 'hidden' } } },
      { id: '2', name: 'Bob', email: 'bob@example.com', salary: '200' },
    ])
    try {
      const headers = readHeaders()
      expect(headers.some((header) => header.includes('Salary'))).toBe(true)
      const masks = screen.getAllByRole('img', { name: 'Value not available' })
      expect(masks).toHaveLength(2)
      expect(screen.queryByText('a***@example.com')).toBeNull()
      expect(screen.queryByText('100')).toBeNull()
      expect(screen.getByText('bob@example.com')).toBeInTheDocument()
      expect(screen.getByText('200')).toBeInTheDocument()
    } finally {
      queryClient.clear()
    }
  })

  it('disables edit and delete row actions when canEdit is false', () => {
    const { queryClient } = renderTable(
      [{ id: '1', name: 'Ada', email: 'ada@example.com', salary: '1', _access: { canEdit: false } }],
      () => (
        <RowActions
          items={[
            { id: 'view', label: 'View', onSelect: () => {} },
            { id: 'edit', label: 'Edit', href: '/edit/1' },
            { id: 'delete', label: 'Delete', onSelect: () => {}, destructive: true },
          ]}
        />
      ),
    )
    try {
      const row = screen.getByText('Ada').closest('tr') as HTMLElement
      fireEvent.click(within(row).getByRole('button', { name: 'Open actions' }))
      const menu = screen.getByRole('menu')
      expect(within(menu).getByRole('menuitem', { name: 'View' })).not.toBeDisabled()
      expect(within(menu).getByRole('menuitem', { name: 'Edit' })).toBeDisabled()
      expect(within(menu).getByRole('menuitem', { name: 'Delete' })).toBeDisabled()
    } finally {
      queryClient.clear()
    }
  })

  it('renders identically without _access', () => {
    const { queryClient } = renderTable(
      [{ id: '1', name: 'Ada', email: 'ada@example.com', salary: '100' }],
      () => (
        <RowActions
          items={[
            { id: 'edit', label: 'Edit', href: '/edit/1' },
            { id: 'delete', label: 'Delete', onSelect: () => {} },
          ]}
        />
      ),
    )
    try {
      expect(readHeaders().filter((header) => /Name|Email|Salary/.test(header))).toHaveLength(3)
      expect(screen.queryAllByRole('img', { name: 'Value not available' })).toHaveLength(0)
      expect(screen.getByText('100')).toBeInTheDocument()
      const row = screen.getByText('Ada').closest('tr') as HTMLElement
      fireEvent.click(within(row).getByRole('button', { name: 'Open actions' }))
      const menu = screen.getByRole('menu')
      const edit = within(menu).getByRole('menuitem', { name: 'Edit' })
      expect(edit.tagName).toBe('A')
      expect(within(menu).getByRole('menuitem', { name: 'Delete' })).not.toBeDisabled()
    } finally {
      queryClient.clear()
    }
  })

  it('passes entity, record, field, level and value to a registered masked-value replacement', () => {
    const received: RecordAccessMaskedValueProps[] = []
    function RevealableMask(props: RecordAccessMaskedValueProps) {
      received.push(props)
      return <span data-testid={`reveal-${props.recordId}-${props.field}`}>{String(props.value ?? '')}</span>
    }
    const overrides: ComponentOverride[] = [{
      target: { componentId: RECORD_ACCESS_MASKED_VALUE_HANDLE },
      priority: 0,
      replacement: RevealableMask as React.ComponentType<unknown>,
      propsSchema: z.unknown(),
    }]
    const { queryClient } = renderTable(
      [
        { id: 'rec-1', name: 'Ada', email: 'a***@example.com', salary: '', _access: { fields: { email: 'masked', salary: 'hidden' } } },
        { id: 'rec-2', name: 'Bob', email: 'bob@example.com', salary: '200' },
      ],
      undefined,
      { overrides, entityId: 'customers:customer_person_profile' },
    )
    try {
      expect(screen.getByTestId('reveal-rec-1-email')).toHaveTextContent('a***@example.com')
      expect(screen.getByTestId('reveal-rec-1-salary')).toBeInTheDocument()
      expect(screen.queryAllByRole('img', { name: 'Value not available' })).toHaveLength(0)
      expect(received).toEqual(expect.arrayContaining([
        { entityId: 'customers:customer_person_profile', recordId: 'rec-1', field: 'email', level: 'masked', value: 'a***@example.com' },
        { entityId: 'customers:customer_person_profile', recordId: 'rec-1', field: 'salary', level: 'hidden', value: '' },
      ]))
      expect(received.every((props) => props.recordId === 'rec-1')).toBe(true)
    } finally {
      queryClient.clear()
    }
  })
})
