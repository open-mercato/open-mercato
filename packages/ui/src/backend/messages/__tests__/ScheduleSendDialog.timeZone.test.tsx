/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale'
import { setClientDateLocaleSettings } from '../../../primitives/date-locale-store'
import { ScheduleSendDialog } from '../ScheduleSendDialog'

const picker: { onChange?: (value: Date | null) => void; value?: Date | null } = {}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, string>) =>
    (fallback ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => params?.[name] ?? ''),
}))

jest.mock('../../../primitives/date-picker', () => ({
  DatePicker: (props: { value: Date | null; onChange: (value: Date | null) => void }) => {
    picker.onChange = props.onChange
    picker.value = props.value
    return null
  },
}))

const tokyo: ResolvedDateLocaleSettings = {
  locale: null, dateFormat: null, dateTimeFormat: null, timeFormat: null, timeZone: 'Asia/Tokyo', firstDayOfWeek: null,
  sources: {} as ResolvedDateLocaleSettings['sources'],
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-06-09T00:00:00.000Z') })
  setClientDateLocaleSettings(tokyo)
})

afterEach(() => {
  setClientDateLocaleSettings(null)
  jest.useRealTimers()
})

test('schedules the picked wall time in the personal time zone, not the browser zone', () => {
  const onConfirm = jest.fn()
  render(<ScheduleSendDialog open onOpenChange={jest.fn()} maxDays={30} onConfirm={onConfirm} />)
  expect(screen.getByText('Time zone: Asia/Tokyo')).toBeTruthy()
  act(() => picker.onChange?.(new Date(2026, 5, 10, 9, 0)))
  fireEvent.click(screen.getByRole('button', { name: 'Schedule' }))
  expect(onConfirm).toHaveBeenCalledWith('2026-06-10T00:00:00.000Z')
})

test('opens an existing schedule at its wall time in the personal time zone', () => {
  render(<ScheduleSendDialog open onOpenChange={jest.fn()} maxDays={30} initialValue={new Date('2026-06-10T00:00:00.000Z')} onConfirm={jest.fn()} />)
  const value = picker.value!
  expect([value.getFullYear(), value.getMonth(), value.getDate(), value.getHours(), value.getMinutes()]).toEqual([2026, 5, 10, 9, 0])
})
