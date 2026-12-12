/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ComponentOverrideProvider } from '@open-mercato/ui/backend/injection/ComponentOverrideProvider'
import {
  RECORD_ACCESS_MASKED_VALUE_HANDLE,
  RecordAccessMaskedValue,
  type RecordAccessMaskedValueProps,
} from '@open-mercato/ui/backend/access/RecordAccessMaskedValue'
import { FIELD_ACCESS_LOCK_HANDLE, FieldAccessLockIcon, type FieldAccessLockIconProps } from '@open-mercato/ui/backend/access/FieldAccessLockIcon'
import { componentOverrides } from '../widgets/components'
import { resolveRevealTarget } from '../components/MaskedValueReveal'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const apiCallMock = apiCall as jest.Mock

const DEAL = 'customers:customer_deal'
const RECORD = '30000000-0000-4000-8000-000000000001'

function renderMasked(props: RecordAccessMaskedValueProps) {
  return renderWithProviders(
    <ComponentOverrideProvider overrides={componentOverrides}>
      <RecordAccessMaskedValue {...props} />
    </ComponentOverrideProvider>,
  )
}

function renderLock(props: FieldAccessLockIconProps) {
  return renderWithProviders(
    <ComponentOverrideProvider overrides={componentOverrides}>
      <FieldAccessLockIcon {...props} />
    </ComponentOverrideProvider>,
  )
}

beforeEach(() => {
  apiCallMock.mockReset()
})

describe('masked value reveal wrapper', () => {
  test('targets the record-access handles with literal ids', () => {
    const targets = componentOverrides.map((override) => override.target.componentId)
    expect(targets).toEqual(expect.arrayContaining([RECORD_ACCESS_MASKED_VALUE_HANDLE, FIELD_ACCESS_LOCK_HANDLE]))
  })

  test.each(['masked', 'hidden'] as const)('renders the default %s value plus a reveal action without calling the server', (level) => {
    const { container } = renderMasked({ entityId: DEAL, recordId: RECORD, field: 'valueAmount', level, value: '***' })
    expect(container.querySelector('[data-record-access-masked]')).not.toBeNull()
    const action = screen.getByRole('button', { name: 'Reveal value' })
    expect(action.getAttribute('data-reveal-field')).toBe('valueAmount')
    expect(action.tagName).toBe('BUTTON')
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  test('wraps the masked form lock but not the read-only one', () => {
    const masked = renderLock({ entityId: DEAL, recordId: RECORD, field: 'probability', level: 'masked' })
    expect(masked.container.querySelector('[data-record-access-lock="masked"]')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reveal value' })).not.toBeNull()
    masked.unmount()
    const readOnly = renderLock({ entityId: DEAL, recordId: RECORD, field: 'probability', level: 'read_only' })
    expect(readOnly.container.querySelector('[data-record-access-lock="read_only"]')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reveal value' })).toBeNull()
  })

  test.each([
    ['editable level', { entityId: DEAL, recordId: RECORD, field: 'valueAmount', level: 'editable' as const }],
    ['read-only level', { entityId: DEAL, recordId: RECORD, field: 'valueAmount', level: 'read_only' as const }],
    ['missing entity id', { recordId: RECORD, field: 'valueAmount', level: 'masked' as const }],
    ['missing record id', { entityId: DEAL, field: 'valueAmount', level: 'masked' as const }],
    ['positional record id', { entityId: DEAL, recordId: '3', field: 'valueAmount', level: 'masked' as const }],
    ['missing field', { entityId: DEAL, recordId: RECORD, level: 'masked' as const }],
    ['no level', { entityId: DEAL, recordId: RECORD, field: 'valueAmount' }],
  ])('renders only the default for %s', (_label, props) => {
    const { container } = renderMasked(props)
    expect(container.querySelector('[data-record-access-masked]')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reveal value' })).toBeNull()
    expect(resolveRevealTarget(props)).toBeNull()
  })

  test('opens the reveal dialog for that one field and reveals it on demand', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { entityId: DEAL, recordId: RECORD, field: 'value_amount', value: '1250.00', revealRequiresAction: false } })
    const rowClick = jest.fn()
    renderWithProviders(
      <ComponentOverrideProvider overrides={componentOverrides}>
        <div onClick={rowClick} onKeyDown={rowClick}>
          <RecordAccessMaskedValue entityId={DEAL} recordId={RECORD} field="valueAmount" level="masked" />
        </div>
      </ComponentOverrideProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reveal value' }))
    expect(apiCallMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId('access-scopes-field-reveal-dialog')).not.toBeNull()
    fireEvent.click(screen.getByTestId('field-reveal-submit'))
    expect((await screen.findByTestId('field-reveal-value-valueAmount')).textContent).toContain('1250.00')
    expect(JSON.parse(apiCallMock.mock.calls[0][1].body)).toEqual({ entityId: DEAL, recordId: RECORD, field: 'valueAmount' })
    expect(rowClick).not.toHaveBeenCalled()
  })

  test('shows the server message on a 403', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 403, result: { error: 'You cannot reveal this field.', code: 'ACCESS_SCOPE_FIELD_REVEAL_DENIED' } })
    renderMasked({ entityId: DEAL, recordId: RECORD, field: 'description', level: 'hidden' })
    fireEvent.click(screen.getByRole('button', { name: 'Reveal value' }))
    fireEvent.keyDown(screen.getByTestId('access-scopes-field-reveal-dialog'), { key: 'Enter', ctrlKey: true })
    expect((await screen.findByTestId('field-reveal-error')).textContent).toContain('You cannot reveal this field.')
  })
})
