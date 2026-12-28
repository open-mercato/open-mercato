/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { InjectionFieldWidget } from '@open-mercato/shared/modules/widgets/injection'
import { registerCoreInjectionTables, registerCoreInjectionWidgets, registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'
import { TaskForm } from '../TaskForm'

const mockChrome = { grantedFeatures: [] }
jest.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))
jest.mock('../hooks/useCustomerDictionary', () => ({ useCustomerDictionary: () => ({}) }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: () => ({ payload: mockChrome, isReady: true }) }))
jest.mock('@open-mercato/ui/backend/fields/registry', () => ({ loadGeneratedFieldRegistrations: async () => {} }))
jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ definitions: [], metadata: {} }),
}))
jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldDefs'),
  fetchCustomFieldDefs: async () => [],
}))

beforeEach(() => {
  const widget: InjectionFieldWidget = {
    metadata: { id: 'test.reminder' },
    fields: [{ id: 'reminderOffset', type: 'text', label: 'Reminder offset', group: 'details' }],
  }
  const entries = [{ moduleId: 'test', key: widget.metadata.id, widgetId: widget.metadata.id, source: 'package' as const, loader: async () => widget }]
  registerCoreInjectionWidgets(entries)
  registerCoreInjectionTables([{ moduleId: 'test', table: { 'crud-form:customers.customer_interaction:fields': widget.metadata.id } }], entries)
  registerEnabledModuleIds(['test'])
})

afterEach(() => {
  registerCoreInjectionWidgets([])
  registerCoreInjectionTables([], [])
  registerEnabledModuleIds([])
})

it.each([
  ['create', true], ['edit', true], ['create', false], ['edit', false],
] as const)('submits the registered task widget on %s (canonical %s)', async (mode, canonical) => {
  const onSubmit = jest.fn()
  const { container, findByLabelText } = renderWithProviders(
    <TaskForm mode={mode} useCanonicalInteractions={canonical} onSubmit={onSubmit} onCancel={jest.fn()}
      initialValues={{ title: 'Follow up', ...(mode === 'edit' ? { id: 'task-1' } : {}) }} />,
  )
  fireEvent.change(await findByLabelText('Reminder offset'), { target: { value: '0' } })
  fireEvent.submit(container.querySelector('form')!)
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  expect(onSubmit.mock.calls[0][0]).toMatchObject({ base: { title: 'Follow up' }, extra: { reminderOffset: '0' } })
})
