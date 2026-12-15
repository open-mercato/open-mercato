/** @jest-environment jsdom */
import * as React from 'react'
import { z } from 'zod'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import { ComponentOverrideProvider } from '../../injection/ComponentOverrideProvider'
import {
  RECORD_ACCESS_MASKED_VALUE_HANDLE,
  RecordAccessMaskedValue,
  type RecordAccessMaskedValueProps,
} from '../RecordAccessMaskedValue'
import {
  FIELD_ACCESS_LOCK_HANDLE,
  FieldAccessLockIcon,
  type FieldAccessLockIconProps,
} from '../FieldAccessLockIcon'

const dict = {
  'ui.recordAccess.cell.masked': 'Value not available',
  'ui.recordAccess.field.masked': 'This value is masked and cannot be edited',
  'ui.recordAccess.field.readOnly': 'You can view this field but not edit it',
}

function renderWith(node: React.ReactNode, overrides?: ComponentOverride[]) {
  return render(
    <I18nProvider locale="en" dict={dict}>
      {overrides ? <ComponentOverrideProvider overrides={overrides}>{node}</ComponentOverrideProvider> : node}
    </I18nProvider>,
  )
}

describe('record access renderer handles', () => {
  it('exposes stable literal handles', () => {
    expect(RECORD_ACCESS_MASKED_VALUE_HANDLE).toBe('section:record-access.masked-value')
    expect(FIELD_ACCESS_LOCK_HANDLE).toBe('section:record-access.field-lock')
  })

  it('renders the default masked value unchanged with or without props', () => {
    const expected = '<span role="img" aria-label="Value not available" title="Value not available" data-record-access-masked="" class="text-muted-foreground"><span aria-hidden="true">•••</span></span>'
    const bare = renderWith(<RecordAccessMaskedValue />)
    expect(bare.container.innerHTML).toBe(expected)
    bare.unmount()
    const withProps = renderWith(
      <RecordAccessMaskedValue entityId="customers:person" recordId="rec-1" field="email" level="masked" value="a***@example.com" />,
    )
    expect(withProps.container.innerHTML).toBe(expected)
  })

  it('renders the default lock icon unchanged', () => {
    const { container } = renderWith(<FieldAccessLockIcon field="email" level="read_only" />)
    const lock = container.querySelector('[data-record-access-lock="read_only"]')
    expect(lock).toHaveAttribute('role', 'img')
    expect(lock).toHaveAttribute('tabindex', '0')
    expect(lock).toHaveAttribute('aria-label', 'You can view this field but not edit it')
    expect(lock).toHaveClass('inline-flex', 'items-center', 'text-muted-foreground')
    expect(lock?.querySelector('svg.size-3\\.5[aria-hidden="true"]')).not.toBeNull()
    const masked = renderWith(<FieldAccessLockIcon level="masked" />)
    expect(masked.container.querySelector('[data-record-access-lock="masked"]'))
      .toHaveAttribute('aria-label', 'This value is masked and cannot be edited')
  })

  it('uses a registered masked-value replacement with the host props', () => {
    const received: RecordAccessMaskedValueProps[] = []
    function Reveal(props: RecordAccessMaskedValueProps) {
      received.push(props)
      return <button type="button">Reveal {props.field}</button>
    }
    renderWith(
      <RecordAccessMaskedValue entityId="customers:person" recordId="rec-1" field="email" level="masked" value="a***" />,
      [{
        target: { componentId: RECORD_ACCESS_MASKED_VALUE_HANDLE },
        priority: 0,
        replacement: Reveal as React.ComponentType<unknown>,
        propsSchema: z.unknown(),
      }],
    )
    expect(screen.getByRole('button', { name: 'Reveal email' })).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'Value not available' })).toBeNull()
    expect(received[received.length - 1]).toEqual({ entityId: 'customers:person', recordId: 'rec-1', field: 'email', level: 'masked', value: 'a***' })
  })

  it('composes a registered field-lock wrapper around the default icon', () => {
    const received: FieldAccessLockIconProps[] = []
    renderWith(
      <FieldAccessLockIcon entityId="customers:person" recordId="rec-1" field="salary" level="masked" />,
      [{
        target: { componentId: FIELD_ACCESS_LOCK_HANDLE },
        priority: 0,
        wrapper: (Original: React.ComponentType<unknown>) => {
          function WithReveal(props: FieldAccessLockIconProps) {
            received.push(props)
            return (
              <span data-testid="wrapped-lock">
                <Original {...props} />
              </span>
            )
          }
          return WithReveal as React.ComponentType<unknown>
        },
      }],
    )
    expect(screen.getByTestId('wrapped-lock').querySelector('[data-record-access-lock="masked"]')).not.toBeNull()
    expect(received[received.length - 1]).toEqual({ entityId: 'customers:person', recordId: 'rec-1', field: 'salary', level: 'masked' })
  })
})
