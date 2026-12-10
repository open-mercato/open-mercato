/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../../../i18n/en.json'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../../lib/dictionaries'
import { DealTypeField } from '../DealTypeField'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))

const read = jest.mocked(readApiResultOrThrow)
const scope = jest.mocked(useOrganizationScopeVersion)
const unspecified = en['customers.deals.dealType.unspecified']
const trigger = () => screen.getByRole('combobox', { name: en['customers.deals.fields.dealType'] })
const longToken = 'x'.repeat(150)
const vocabulary = {
  items: [
    { id: 'one', value: 'upsell', label: 'Expansion' },
    { id: 'two', value: 'none', label: 'Named none' },
    { id: 'three', value: longToken, label: 'Long type' },
  ],
}

function renderField(props: React.ComponentProps<typeof DealTypeField>) {
  return renderWithProviders(<form><DealTypeField {...props} /></form>, {
    dict: { ...en, 'ui.forms.select.retryOptions': 'Retry' },
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  })
}

async function openOptions() {
  await waitFor(() => expect(trigger()).toBeEnabled())
  fireEvent.keyDown(trigger(), { key: 'ArrowDown' })
}

beforeAll(() => { Element.prototype.scrollIntoView ??= jest.fn() })
beforeEach(() => {
  jest.resetAllMocks()
  scope.mockReturnValue(0)
  read.mockResolvedValue(vocabulary)
})

it('offers the retained case variant first, then Unspecified and the dictionary in its configured order', async () => {
  const onChange = jest.fn()
  renderField({ value: 'Upsell', organizationId: 'record-org', mode: 'edit', onChange })
  await openOptions()
  expect(read).toHaveBeenCalledWith(
    '/api/customers/dictionaries/deal_types?locale=en&organizationId=record-org', undefined, expect.anything(),
  )
  expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
    'Upsell (not in list)', unspecified, 'Expansion', 'Named none', 'Long type',
  ])
  expect(onChange).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('option', { name: 'Expansion' }))
  expect(onChange).toHaveBeenCalledWith('upsell')
})

it('keeps the not-in-list suffix beside a long retired token inside a viewport-bounded list', async () => {
  const retired = 'y'.repeat(150)
  renderField({ value: retired, onChange: jest.fn(), mode: 'edit' })
  await openOptions()
  const option = screen.getByRole('option', { name: `${retired} (not in list)` })
  expect(within(option).getByTitle(retired)).toHaveClass('min-w-0', 'truncate')
  expect(within(option).getByText('(not in list)')).toHaveClass('shrink-0')
  expect(screen.getByRole('listbox')).toHaveClass('max-w-[var(--radix-select-content-available-width)]')
})

it.each([
  ['Named none', 'none'],
  ['Long type', longToken],
  [unspecified, null],
])('decodes an explicit choice of %s from a missing projection', async (label, expected) => {
  const onChange = jest.fn()
  renderField({ value: undefined, onChange, mode: 'edit' })
  await openOptions()
  fireEvent.click(screen.getByRole('option', { name: String(label) }))
  expect(onChange).toHaveBeenCalledTimes(1)
  expect(onChange).toHaveBeenCalledWith(expected)
})

it('shows a stored token named none as a business option and clears it only when requested', async () => {
  const onChange = jest.fn()
  renderField({ value: 'none', onChange, mode: 'edit' })
  await waitFor(() => expect(trigger()).toHaveTextContent('Named none'))
  await openOptions()
  fireEvent.click(screen.getByRole('option', { name: unspecified }))
  expect(onChange).toHaveBeenCalledWith(null)
})

it('preserves the selection when the dictionary needs an organization', async () => {
  read.mockRejectedValue(Object.assign(new Error('[internal] Organization required'), { code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE }))
  const onChange = jest.fn()
  renderField({ value: 'retired', onChange, mode: 'edit' })
  expect(await screen.findByText(en['customers.deals.dealType.organizationRequired'])).toBeVisible()
  expect(trigger()).toBeDisabled()
  expect(trigger()).toHaveTextContent('retired')
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(onChange).not.toHaveBeenCalled()
  expect(mockReportError).not.toHaveBeenCalled()
})

it('reports a lookup failure, keeps the token, and retries the lookup', async () => {
  const error = new Error('[internal] Offline')
  read.mockRejectedValueOnce(error)
  const onChange = jest.fn()
  renderField({ value: 'upsell', onChange, mode: 'edit' })
  expect(await screen.findByRole('alert')).toHaveTextContent(en['customers.deals.dealType.loadError'])
  expect(mockReportError).toHaveBeenCalledWith(error, { module: 'customers', code: 'customers.deal_type_lookup_failed' })
  expect(trigger()).toHaveTextContent('upsell')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(trigger()).toHaveTextContent('Expansion'))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(onChange).not.toHaveBeenCalled()
})

it.each(['organization', 'scope version'])('resets the draft on a new %s and ignores a late dictionary response', async (change) => {
  const pending = Promise.withResolvers<typeof vocabulary>()
  read.mockReturnValueOnce(pending.promise)
  const props = { value: 'old', onChange: jest.fn(), mode: 'create' as const, organizationId: 'org-a' }
  const { rerender } = renderField(props)
  expect(trigger()).toBeDisabled()
  expect(screen.getByRole('status')).toBeVisible()
  expect(props.onChange).not.toHaveBeenCalled()
  if (change === 'scope version') scope.mockReturnValue(1)
  const organizationId = change === 'organization' ? 'org-b' : props.organizationId
  rerender(<form><DealTypeField {...props} organizationId={organizationId} /></form>)
  expect(props.onChange).toHaveBeenCalledTimes(1)
  expect(props.onChange).toHaveBeenCalledWith(null)
  rerender(<form><DealTypeField {...props} organizationId={organizationId} value={null} /></form>)
  await act(async () => pending.resolve({ items: [{ id: 'late', value: 'old', label: 'Stale suggestion' }] }))
  await openOptions()
  expect(screen.getByRole('option', { name: 'Expansion' })).toBeVisible()
  expect(screen.queryByRole('option', { name: 'Stale suggestion' })).toBeNull()
})
