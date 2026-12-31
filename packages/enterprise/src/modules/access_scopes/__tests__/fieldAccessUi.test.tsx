/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import FieldPoliciesPage from '../backend/access-scopes/fields/page'
import { FieldRevealDialog, readProtectedFields } from '../components/FieldRevealDialog'
import { FieldLayerDetails } from '../components/FieldLayerView'
import DealFieldRevealWidget from '../widgets/injection/deal-field-reveal/widget.client'
import type { AccessScopeEffectiveAccessFieldsLayer, AccessScopeFieldPolicyItem } from '../data/validators'
import { buildFieldPolicySubmission, draftFromItem, validateFieldPolicyDraft } from '../lib/fieldPolicyForm'

let activeHeaders: Record<string, string> = {}

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    activeHeaders = headers
    try {
      return await run()
    } finally {
      activeHeaders = {}
    }
  }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
const runMutationMock = jest.fn(({ operation }: { operation: () => Promise<unknown> }) => operation())

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (input: { operation: () => Promise<unknown> }) => runMutationMock(input),
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('@open-mercato/ui/primitives/select', () => {
  const ReactModule = jest.requireActual<typeof import('react')>('react')
  type SelectProps = { value?: string; onValueChange?: (value: string) => void; disabled?: boolean; children?: React.ReactNode }
  const Select = ({ value, onValueChange, disabled, children }: SelectProps) => ReactModule.createElement(
    'select',
    { value, disabled, onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onValueChange?.(event.target.value) },
    children,
  )
  const SelectContent = ({ children }: { children?: React.ReactNode }) => ReactModule.createElement(ReactModule.Fragment, null, children)
  const SelectItem = ({ value, children }: { value: string; children?: React.ReactNode }) =>
    ReactModule.createElement('option', { value }, children)
  const Nothing = () => null
  return { Select, SelectContent, SelectItem, SelectTrigger: Nothing, SelectValue: Nothing }
})

const apiCallMock = apiCall as jest.Mock
const readMock = readApiResultOrThrow as jest.Mock
const chromeMock = useBackendChrome as jest.Mock
const flashMock = flash as jest.Mock

const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const DEAL = 'customers:customer_deal'
const RECORD = '30000000-0000-4000-8000-000000000001'
const UPDATED_AT = '2026-12-11T10:00:00.000Z'

function fieldItem(overrides: Partial<AccessScopeFieldPolicyItem> = {}): AccessScopeFieldPolicyItem {
  return {
    entityId: DEAL,
    moduleId: 'access_scope_fixtures',
    field: 'value_amount',
    derivedFrom: null,
    sensitivity: 'confidential',
    configured: false,
    id: null,
    defaultAccess: null,
    maskRule: null,
    revealFeatures: [],
    editFeatures: [],
    revealRequiresAction: false,
    unlockFeatures: {
      reveal: 'access_scopes.fields.customers:customer_deal.value_amount.reveal',
      edit: 'access_scopes.fields.customers:customer_deal.value_amount.edit',
    },
    updatedAt: null,
    ...overrides,
  }
}

function mockPageLoad(items: AccessScopeFieldPolicyItem[], warnings: unknown = { items: [], sources: { webhooks: true, notificationTemplates: false } }) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/warnings')) return { ok: true, result: warnings }
    return { ok: true, result: { items } }
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  activeHeaders = {}
  chromeMock.mockReturnValue({ payload: { grantedFeatures: ['access_scopes.fields.view', 'access_scopes.fields.manage'] } })
})

describe('field policy form helpers', () => {
  test('mirror the server mask rule validation', () => {
    const draft = { ...draftFromItem(fieldItem()), access: 'masked' as const, maskKind: 'regex' as const }
    expect(validateFieldPolicyDraft({ ...draft, pattern: '(a+)+', replacement: '*' })).toBe('pattern_unsafe')
    expect(validateFieldPolicyDraft({ ...draft, pattern: '[', replacement: '*' })).toBe('pattern_invalid')
    expect(validateFieldPolicyDraft({ ...draft, pattern: '\\d', replacement: '*' })).toBeNull()
    expect(validateFieldPolicyDraft({ ...draft, maskKind: 'keep_last', keepLast: '9' })).toBe('invalid_count')
    expect(validateFieldPolicyDraft({ ...draft, maskKind: 'default', revealFeatures: 'Bad Feature' })).toBe('feature_invalid')
  })

  test('visible deletes a stored policy and does nothing for an unconfigured field', () => {
    const stored = fieldItem({ configured: true, defaultAccess: 'masked', updatedAt: UPDATED_AT })
    expect(buildFieldPolicySubmission(stored, { ...draftFromItem(stored), access: 'visible' })).toEqual({ kind: 'delete' })
    expect(buildFieldPolicySubmission(fieldItem(), draftFromItem(fieldItem()))).toEqual({ kind: 'none' })
  })
})

describe('field policies page', () => {
  test('lists bound fields with their level and shows webhook warnings', async () => {
    mockPageLoad([
      fieldItem({ configured: true, defaultAccess: 'masked', maskRule: { kind: 'keep_last', count: 2 }, revealRequiresAction: true, updatedAt: UPDATED_AT }),
      fieldItem({ field: 'weighted_value', derivedFrom: ['value_amount', 'probability'], sensitivity: null }),
    ], {
      items: [{ kind: 'webhook', id: 'wh-1', name: 'CRM sync', organizationId: null, entityId: DEAL, fields: ['value_amount'], events: ['customers.deal.updated'] }],
      sources: { webhooks: true, notificationTemplates: false },
    })
    renderWithProviders(<FieldPoliciesPage />)
    const row = await screen.findByTestId('field-policy-row-value_amount')
    expect((row).textContent).toContain('Masked')
    expect((row).textContent).toContain('Last 2 characters')
    expect((row).textContent).toContain('Reveal on demand')
    expect((row).textContent).toContain('Confidential')
    expect((screen.getByTestId('field-policy-row-weighted_value')).textContent).toContain('Computed from value_amount, probability')
    expect((screen.getByTestId('field-policy-warning-wh-1')).textContent).toContain('CRM sync')
  })

  test('saves a masked policy with a live preview, the optimistic lock header and client-side regex checks', async () => {
    mockPageLoad([fieldItem({ configured: true, defaultAccess: 'read_only', updatedAt: UPDATED_AT })])
    let sentHeaders: Record<string, string> = {}
    readMock.mockImplementation(async () => {
      sentHeaders = { ...activeHeaders }
      return { ok: true }
    })
    renderWithProviders(<FieldPoliciesPage />)
    fireEvent.click(await screen.findByTestId('field-policy-edit-value_amount'))
    const dialog = await screen.findByTestId('field-policy-dialog')
    const [accessSelect] = Array.from(dialog.querySelectorAll('select'))
    fireEvent.change(accessSelect, { target: { value: 'masked' } })
    const maskSelect = Array.from(dialog.querySelectorAll('select'))[1]
    fireEvent.change(maskSelect, { target: { value: 'regex' } })
    fireEvent.change(screen.getByTestId('field-policy-pattern'), { target: { value: '(a+)+' } })
    fireEvent.click(screen.getByTestId('field-policy-save'))
    expect((await screen.findByTestId('field-policy-error')).textContent).toContain('too long to evaluate')
    expect(readMock).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('field-policy-pattern'), { target: { value: '\\d(?=\\d{2})' } })
    fireEvent.change(screen.getByLabelText('Replacement'), { target: { value: '*' } })
    fireEvent.change(screen.getByLabelText('Sample value'), { target: { value: '12345' } })
    expect((screen.getByTestId('field-policy-preview')).textContent).toContain('***45')
    fireEvent.keyDown(screen.getByTestId('field-policy-pattern'), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    const [url, init] = readMock.mock.calls[0]
    expect(url).toBe('/api/access_scopes/field-policies')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toMatchObject({
      entityId: DEAL,
      field: 'value_amount',
      defaultAccess: 'masked',
      maskRule: { kind: 'regex', pattern: '\\d(?=\\d{2})', replacement: '*' },
    })
    expect(sentHeaders[LOCK_HEADER]).toBe(UPDATED_AT)
    expect(flashMock).toHaveBeenCalledWith('Field policy saved.', 'success')
  })

  test('hides the edit action without access_scopes.fields.manage', async () => {
    chromeMock.mockReturnValue({ payload: { grantedFeatures: ['access_scopes.fields.view'] } })
    mockPageLoad([fieldItem()])
    renderWithProviders(<FieldPoliciesPage />)
    await screen.findByTestId('field-policy-row-value_amount')
    expect(screen.queryByTestId('field-policy-edit-value_amount')).toBeNull()
  })
})

describe('reveal action', () => {
  const maskedDeal = { id: RECORD, title: 'Deal', valueAmount: '••••', _access: { fields: { valueAmount: 'masked', value_amount: 'masked', description: 'hidden', probability: 'read_only' } } }

  test('reads one entry per masked or hidden field from _access', () => {
    expect(readProtectedFields(maskedDeal)).toEqual([
      { key: 'description', level: 'hidden' },
      { key: 'value_amount', level: 'masked' },
    ])
    expect(readProtectedFields({ id: RECORD })).toEqual([])
  })

  test('the deal header widget renders only when the deal has protected fields', () => {
    const { rerender } = renderWithProviders(<DealFieldRevealWidget data={{ deal: { id: RECORD, title: 'Open deal' } }} />)
    expect(screen.queryByTestId('access-scopes-deal-field-reveal')).toBeNull()
    rerender(<DealFieldRevealWidget data={{ deal: maskedDeal }} />)
    expect((screen.getByTestId('access-scopes-deal-field-reveal')).textContent).toContain('Protected fields')
  })

  test('reveals the selected field on Cmd+Enter and shows a denial', async () => {
    apiCallMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body)
      if (body.field === 'value_amount') return { ok: true, result: { entityId: DEAL, recordId: RECORD, field: 'value_amount', value: '1250.00', revealRequiresAction: false } }
      return { ok: false, status: 403, result: { error: 'You cannot reveal this field.', code: 'ACCESS_SCOPE_FIELD_REVEAL_DENIED' } }
    })
    renderWithProviders(
      <FieldRevealDialog open onOpenChange={() => undefined} entityId={DEAL} recordId={RECORD} fields={readProtectedFields(maskedDeal)} />,
    )
    fireEvent.click(screen.getByTestId('field-reveal-option-value_amount'))
    fireEvent.keyDown(screen.getByTestId('access-scopes-field-reveal-dialog'), { key: 'Enter', metaKey: true })
    expect((await screen.findByTestId('field-reveal-value-value_amount')).textContent).toContain('1250.00')
    expect(apiCallMock).toHaveBeenCalledWith('/api/access_scopes/fields/reveal', expect.objectContaining({ method: 'POST' }))
    expect(JSON.parse(apiCallMock.mock.calls[0][1].body)).toEqual({ entityId: DEAL, recordId: RECORD, field: 'value_amount' })
    expect(runMutationMock).toHaveBeenCalledWith(expect.objectContaining({
      mutationPayload: { entityId: DEAL, recordId: RECORD, field: 'value_amount' },
    }))
    fireEvent.click(screen.getByTestId('field-reveal-option-description'))
    fireEvent.click(screen.getByTestId('field-reveal-submit'))
    expect((await screen.findByTestId('field-reveal-error')).textContent).toContain('You cannot reveal this field.')
  })

  test('lists the protected fields as a design-system radio group with the first field selected', () => {
    renderWithProviders(
      <FieldRevealDialog open onOpenChange={() => undefined} entityId={DEAL} recordId={RECORD} fields={readProtectedFields(maskedDeal)} />,
    )
    const group = screen.getByRole('radiogroup', { name: 'Protected fields' })
    const radios = within(group).getAllByRole('radio')
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    fireEvent.click(screen.getByTestId('field-reveal-option-value_amount'))
    expect(screen.getByTestId('field-reveal-option-value_amount').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('field-reveal-option-description').getAttribute('aria-checked')).toBe('false')
  })

  test('shows the server message when the API helper throws on a 403', async () => {
    apiCallMock.mockImplementation(async () => { throw new Error('You cannot reveal this field.') })
    renderWithProviders(
      <FieldRevealDialog open onOpenChange={() => undefined} entityId={DEAL} recordId={RECORD} fields={readProtectedFields(maskedDeal)} />,
    )
    fireEvent.click(screen.getByTestId('field-reveal-option-description'))
    fireEvent.click(screen.getByTestId('field-reveal-submit'))
    expect((await screen.findByTestId('field-reveal-error')).textContent).toContain('You cannot reveal this field.')
    expect(screen.queryByText('Revealing…')).toBeNull()
  })
})

describe('checker field layer view', () => {
  test('shows each field level with its reason and unlock reach', () => {
    const layer: AccessScopeEffectiveAccessFieldsLayer = {
      status: 'restricted',
      entityId: DEAL,
      organizationId: 'org-north',
      recordFound: true,
      items: [
        {
          field: 'value_amount',
          level: 'masked',
          reason: 'requires_action',
          defaultAccess: 'masked',
          derivedFrom: null,
          policyFields: ['value_amount'],
          revealRequiresAction: true,
          reveal: { organizationIds: ['org-north'] },
          edit: { organizationIds: [] },
        },
        {
          field: 'weighted_value',
          level: 'masked',
          reason: 'derived',
          defaultAccess: null,
          derivedFrom: ['value_amount'],
          policyFields: ['value_amount'],
          revealRequiresAction: true,
          reveal: { organizationIds: ['org-north'] },
          edit: { organizationIds: [] },
        },
      ],
    }
    renderWithProviders(<FieldLayerDetails layer={layer} organizationName={(id) => (id === 'org-north' ? 'North' : id)} />)
    expect(screen.getByText('Levels in North.')).toBeTruthy()
    const value = screen.getByTestId('effective-access-field-value_amount')
    expect((value).textContent).toContain('Masked')
    expect((value).textContent).toContain('until they choose Reveal')
    expect((value).textContent).toContain('Reveal: North — Edit: nowhere')
    expect((screen.getByTestId('effective-access-field-weighted_value')).textContent).toContain('Computed from value_amount')
  })
})

describe('derived field policy', () => {
  const derived = fieldItem({
    field: 'weighted_value',
    derivedFrom: ['value_amount', 'probability'],
    configured: true,
    defaultAccess: 'masked',
    revealFeatures: ['crm.reveal'],
    editFeatures: ['crm.edit'],
    revealRequiresAction: true,
    updatedAt: UPDATED_AT,
  })

  test('hides and clears the edit features and the reveal-on-demand switch', async () => {
    mockPageLoad([derived])
    readMock.mockResolvedValue({ ok: true })
    renderWithProviders(<FieldPoliciesPage />)
    fireEvent.click(await screen.findByTestId('field-policy-edit-weighted_value'))
    await screen.findByTestId('field-policy-dialog')
    expect(screen.getByLabelText('Additional reveal features')).toBeTruthy()
    expect(screen.queryByLabelText('Additional edit features')).toBeNull()
    expect(screen.queryByText('Keep masked until the user chooses Reveal')).toBeNull()
    fireEvent.click(screen.getByTestId('field-policy-save'))
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    expect(JSON.parse(readMock.mock.calls[0][1].body)).toMatchObject({
      field: 'weighted_value',
      revealFeatures: ['crm.reveal'],
      editFeatures: [],
      revealRequiresAction: false,
    })
  })

  test('keeps both settings on a stored field', async () => {
    mockPageLoad([fieldItem({ configured: true, defaultAccess: 'masked', updatedAt: UPDATED_AT })])
    renderWithProviders(<FieldPoliciesPage />)
    fireEvent.click(await screen.findByTestId('field-policy-edit-value_amount'))
    await screen.findByTestId('field-policy-dialog')
    expect(screen.getByLabelText('Additional edit features')).toBeTruthy()
    expect(screen.getByText('Keep masked until the user chooses Reveal')).toBeTruthy()
  })
})
