/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { InjectionFieldWidget } from '@open-mercato/shared/modules/widgets/injection'
import { registerCoreInjectionTables, registerCoreInjectionWidgets, registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import en from '../../../i18n/en.json'
import CompanyIdentifiersSection from '../CompanyIdentifiersSection'

jest.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
jest.mock('@open-mercato/ui/backend/fields/registry', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/fields/registry'),
  loadGeneratedFieldRegistrations: async () => {},
}))
jest.mock('@open-mercato/ui/backend/utils/api', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/api'),
  apiFetch: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const row = {
  id: '9610a642-a34c-487c-9059-fec205a3da0a', companyEntityId: 'c66596d2-1356-42f3-95fd-e00f81bc7e4f',
  category: 'tax', type: 'generic_tax', country: null, value: 'VAT 123', rawValue: 'VAT 123',
  isPrimary: true, verifiedAt: null, verificationSource: null, updatedAt: '2026-12-01T04:05:06.000Z',
}

afterEach(() => {
  registerCoreInjectionWidgets([])
  registerCoreInjectionTables([])
  registerEnabledModuleIds([])
  jest.mocked(apiFetch).mockReset()
})

async function openEditor(eventHandlers: InjectionFieldWidget['eventHandlers']) {
  const widget: InjectionFieldWidget = {
    metadata: { id: 'test.identifier-guard' },
    fields: [{ id: '_test.review', type: 'text', label: 'Review reference', group: 'details' }],
    eventHandlers,
  }
  const entries = [{ moduleId: 'test', key: widget.metadata.id, widgetId: widget.metadata.id, source: 'package' as const, loader: async () => widget }]
  registerCoreInjectionWidgets(entries)
  registerCoreInjectionTables([{ moduleId: 'test', table: { 'crud-form:customers.customer_company_identifier:fields': widget.metadata.id } }], entries)
  registerEnabledModuleIds(['test'])
  const writes: RequestInit[] = []
  const definitions = jest.fn(() => ({
    items: [{ entityId: 'customers:customer_company_identifier', key: 'note', kind: 'text', label: 'Tenant note', formEditable: true }],
  }))
  jest.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (String(url).startsWith('/api/entities/definitions?')) return new Response(JSON.stringify(definitions()))
    if (init?.method === 'PUT') {
      writes.push(init)
      return new Response('{"ok":true}')
    }
    return new Response(JSON.stringify({ items: [row], total: 1 }))
  })
  const onChange = jest.fn()
  renderWithProviders(<CompanyIdentifiersSection
    companyId={row.companyEntityId} canManage companyBusy={false} refreshKey={0} onChange={onChange} runGuardedMutation={jest.fn()}
  />, { dict: en })
  fireEvent.click(await screen.findByText(row.rawValue))
  await screen.findByRole('textbox', { name: 'Review reference' })
  expect(screen.queryByLabelText('Tenant note')).not.toBeInTheDocument()
  const value = screen.getByRole('textbox', { name: 'Value' })
  return { value, definitions, writes, onChange }
}

it('does not report a successful save if the dialog was dismissed while a guard was running', async () => {
  let finishGuard: () => void = () => {}
  const guard = new Promise<{ ok: boolean }>((resolve) => { finishGuard = () => resolve({ ok: true }) })
  const beforeSave = jest.fn(() => guard)
  const afterSave = jest.fn()
  const { value, writes, onChange } = await openEditor({ onBeforeSave: beforeSave, onAfterSave: afterSave })
  fireEvent.submit(value.closest('form')!)
  await waitFor(() => expect(beforeSave).toHaveBeenCalledTimes(1))
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  await act(async () => { finishGuard() })
  expect(writes).toHaveLength(0)
  expect(afterSave).not.toHaveBeenCalled()
  expect(onChange).not.toHaveBeenCalled()
})

it('keeps the fixed identifier schema and runs the identifier guard with the child version on retry', async () => {
  let finishGuard: () => void = () => {}
  const delayedGuard = new Promise((resolve) => { finishGuard = () => resolve({ ok: true }) })
  let finishAfterSave: () => void = () => {}
  const delayedAfterSave = new Promise<void>((resolve) => { finishAfterSave = resolve })
  const afterSave = jest.fn(() => delayedAfterSave)
  const beforeSave = jest.fn()
    .mockReturnValueOnce({ ok: false, message: 'Review the change' })
    .mockReturnValueOnce(delayedGuard)
    .mockReturnValueOnce({ ok: true, requestHeaders: { 'x-om-ext-test-resolution': 'accepted' } })
  const { value, definitions, writes, onChange } = await openEditor({
    onBeforeSave: beforeSave,
    onAfterSave: afterSave,
    transformFormData: async (data) => {
      const input = data.identifier as { value: string }
      return { ...data, identifier: { ...input, value: input.value.trim() } }
    },
  })
  fireEvent.change(value, { target: { value: 'VAT 456' } })
  fireEvent.submit(value.closest('form')!)
  await screen.findByText('Review the change')
  expect(writes).toHaveLength(0)
  fireEvent.submit(value.closest('form')!)
  await waitFor(() => expect(beforeSave).toHaveBeenCalledTimes(2))
  fireEvent.change(value, { target: { value: '  VAT 789  ' } })
  finishGuard()
  await screen.findByText(en['customers.identifiers.errors.draftChanged'])
  expect(writes).toHaveLength(0)
  expect(value).toHaveValue('  VAT 789  ')
  fireEvent.submit(value.closest('form')!)
  await waitFor(() => expect(afterSave).toHaveBeenCalledTimes(1))
  expect(value).toBeDisabled()
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(screen.getByRole('dialog')).toBeVisible()
  expect(onChange).not.toHaveBeenCalled()
  finishAfterSave()
  await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(definitions).not.toHaveBeenCalled()
  expect(beforeSave).toHaveBeenCalledTimes(3)
  expect(beforeSave.mock.calls[2][1]).toMatchObject({ resourceKind: 'customers.company.identifier', resourceId: row.id })
  expect(writes).toHaveLength(1)
  expect(writes[0].headers).toMatchObject({ [OPTIMISTIC_LOCK_HEADER_NAME]: row.updatedAt, 'x-om-ext-test-resolution': 'accepted' })
  expect(JSON.parse(String(writes[0].body))).toEqual({ id: row.id, type: row.type, category: row.category, value: 'VAT 789' })
})
